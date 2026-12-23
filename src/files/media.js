// Audio and video, handled on this computer: ffmpeg decodes, Whisper writes down the speech.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { Unreadable, result, tidy } from "./util.js";
import { unpackTo } from "./archive.js";
import { defaultDataDir } from "../store.js";

const require = createRequire(import.meta.url);
// ffmpeg (about 80 MB) isn't part of the install. Its npm package fetches it here, the first
// time an audio or video file needs it.
let fetching = null;
async function ffmpegPath() {
  const bin = process.env.STAYEMBER_FFMPEG || require("ffmpeg-static");
  if (!bin) throw new Unreadable("the audio and video reader (ffmpeg) doesn't support this kind of computer");
  if (process.env.STAYEMBER_FFMPEG || fs.existsSync(bin)) return bin;
  // Downloaded under a temporary name, so a cut-off download is never used, even when
  // two files are being read at the same time.
  const part = `${bin}.${process.pid}.part`;
  fetching ??= new Promise((resolve) => {
    const child = spawn(process.execPath, [require.resolve("ffmpeg-static/install.js")], { windowsHide: true, stdio: "ignore", env: { ...process.env, FFMPEG_BIN: part } });
    child.on("error", () => resolve(-1));
    child.on("close", resolve);
  }).finally(() => (fetching = null));
  const code = await fetching;
  try {
    if (code === 0 && !fs.existsSync(bin)) fs.renameSync(part, bin);
  } catch {} // the other one got there first
  for (const extra of ["", ".LICENSE", ".README"]) fs.rmSync(part + extra, { force: true });
  if (!fs.existsSync(bin)) throw new Unreadable("the audio and video reader (ffmpeg) couldn't be downloaded. Check your internet connection and attach the file again");
  return bin;
}
const MODELS = "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models";
const RATE = 16_000;
const MAX_FRAMES = 12;

async function ffmpeg(args, { onData, input } = {}) {
  const bin = await ffmpegPath();
  return new Promise((resolve, reject) => {
    // Only local files: a playlist inside an attachment must not make ffmpeg open web addresses.
    const child = spawn(bin, ["-hide_banner", "-nostdin", "-protocol_whitelist", "file,pipe,fd", ...args], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const chunks = [];
    let err = "";
    child.stderr.on("data", (d) => (err = (err + d).slice(-20_000)));
    child.stdout.on("data", (d) => (onData ? onData(d) : chunks.push(d)));
    child.on("error", () => reject(new Unreadable("the audio and video reader (ffmpeg) couldn't be started")));
    child.on("close", (code) => resolve({ code, err, out: Buffer.concat(chunks) }));
  });
}

async function withTemp(buf, ext, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stayember-media-"));
  try {
    const file = path.join(dir, `in${/^\.\w{1,6}$/.test(ext) ? ext : ""}`);
    fs.writeFileSync(file, buf);
    return await fn(file);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Less common picture formats (PSD, TGA, JPEG 2000…).
export async function toPng(buf, ext) {
  return withTemp(buf, ext, async (file) => {
    const r = await ffmpeg(["-i", file, "-frames:v", "1", "-f", "image2pipe", "-c:v", "png", "pipe:1"]);
    return r.code === 0 && r.out.length ? r.out : null;
  });
}

// ------------------------------------------------------------------ speech model
export function toolsDir() {
  return process.env.STAYEMBER_TOOLS_DIR || path.join(defaultDataDir(), "tools");
}

// A long download often drops partway, so it carries on from where it stopped, a few times.
// Two recordings attached together share one download.
const downloads = new Map();
export function download(url, file, onPct, { waits = [1000, 3000, 8000, 15_000] } = {}) {
  if (!downloads.has(file)) downloads.set(file, fetchFile(url, file, onPct, waits).finally(() => downloads.delete(file)));
  return downloads.get(file);
}
async function fetchFile(url, file, onPct, waits) {
  const part = `${file}.part`;
  let got = 0;
  let total = 0;
  let tag = "";
  let shown = -1;
  for (let tries = 0; ; tries++) {
    try {
      const res = await fetch(url, got ? { headers: { Range: `bytes=${got}-`, ...(tag ? { "If-Range": tag } : {}) } } : {});
      if (!res.ok) {
        res.body?.cancel().catch(() => {});
        throw Object.assign(new Unreadable(`the speech model couldn't be downloaded (error ${res.status}). Try again later`), { final: res.status < 500 && res.status !== 429 });
      }
      if (res.status !== 206) got = 0; // the whole file again
      total = got + (Number(res.headers.get("content-length")) || 0);
      tag = /^"/.test(res.headers.get("etag") || "") ? res.headers.get("etag") : "";
      const body = Readable.fromWeb(res.body);
      body.on("data", (d) => {
        got += d.length;
        const pct = total ? Math.floor((got / total) * 100) : 0;
        if (pct !== shown) onPct?.((shown = pct));
      });
      const start = got;
      await pipeline(body, fs.createWriteStream(part, start ? { flags: "r+", start } : {}));
      if (total && got !== total) throw new Error("cut off");
      return fs.renameSync(part, file);
    } catch (e) {
      if (e.code === "ENOSPC") throw new Unreadable("there isn't enough free space on this computer for the speech model, which needs about 1 GB while it's set up");
      if (e.final || tries >= waits.length) throw e instanceof Unreadable ? e : new Unreadable("the speech model download stopped partway. Check your internet connection and attach the file again");
      // What reached the disk counts, not what was received.
      got = fs.existsSync(part) && got ? fs.statSync(part).size : 0;
      await new Promise((resolve) => setTimeout(resolve, waits[tries]));
    }
  }
}

// "small" understands about 100 languages well and fits in 8 GB of memory; "base" is for smaller computers.
async function speechModel(progress) {
  const name = process.env.STAYEMBER_WHISPER || (os.totalmem() / 2 ** 30 >= 7 ? "small" : "base");
  const dir = path.join(toolsDir(), `whisper-${name}`);
  const files = { encoder: `${name}-encoder.int8.onnx`, decoder: `${name}-decoder.int8.onnx`, tokens: `${name}-tokens.txt` };
  const vad = path.join(toolsDir(), "silero_vad.onnx");
  fs.mkdirSync(dir, { recursive: true });
  try {
    if (!fs.existsSync(vad)) await download(`${MODELS}/silero_vad.onnx`, vad);
    if (!fs.existsSync(path.join(dir, files.tokens))) {
      const pack = path.join(toolsDir(), `whisper-${name}.tar.bz2`);
      if (!fs.existsSync(pack)) await download(`${MODELS}/sherpa-onnx-whisper-${name}.tar.bz2`, pack, (p) => progress?.(`Downloading the speech model, one time only (${p}%)`));
      progress?.("Unpacking the speech model");
      try {
        await unpackTo(pack, dir, Object.values(files)); // the tokens file is written last
      } finally {
        fs.rmSync(pack, { force: true }); // a damaged one is fetched again next time
      }
    }
  } catch (e) {
    if (e instanceof Unreadable) throw e;
    throw new Unreadable("the speech model couldn't be set up. Attach the file again to retry");
  }
  return { ...Object.fromEntries(Object.entries(files).map(([k, f]) => [k, path.join(dir, f)])), vad };
}

const clock = (s) => {
  const t = Math.floor(s);
  return `${t >= 3600 ? `${Math.floor(t / 3600)}:` : ""}${String(Math.floor(t / 60) % 60).padStart(2, "0")}:${String(t % 60).padStart(2, "0")}`;
};

async function transcribe(file, seconds, progress) {
  const model = await speechModel(progress);
  progress?.("Starting the speech reader");
  const sherpa = require("sherpa-onnx-node");
  const threads = Math.max(1, Math.min(4, Math.floor(os.cpus().length / 2)));
  const recognizer = new sherpa.OfflineRecognizer({
    featConfig: { sampleRate: RATE, featureDim: 80 },
    modelConfig: { whisper: { encoder: model.encoder, decoder: model.decoder, language: "", task: "transcribe", tailPaddings: -1 }, tokens: model.tokens, numThreads: threads, provider: "cpu" },
  });
  // Only the parts with speech go to Whisper: on silence or noise it makes up words.
  const vad = new sherpa.Vad({ sileroVad: { model: model.vad, threshold: 0.5, minSpeechDuration: 0.25, minSilenceDuration: 0.4, maxSpeechDuration: 25, windowSize: 512 }, sampleRate: RATE, numThreads: 1 }, 60);
  const lines = [];
  const drain = () => {
    while (!vad.isEmpty()) {
      const seg = vad.front(false);
      vad.pop();
      const stream = recognizer.createStream();
      stream.acceptWaveform({ sampleRate: RATE, samples: seg.samples });
      recognizer.decode(stream);
      const text = recognizer.getResult(stream).text.trim();
      if (text) lines.push(`[${clock(seg.start / RATE)}] ${text}`);
      if (seconds) progress?.(`Writing down the speech (${Math.min(99, Math.round((seg.start / RATE / seconds) * 100))}%)`);
    }
  };
  let rest = Buffer.alloc(0);
  const r = await ffmpeg(["-i", file, "-map", "0:a:0", "-ac", "1", "-ar", String(RATE), "-f", "f32le", "pipe:1"], {
    onData(d) {
      rest = rest.length ? Buffer.concat([rest, d]) : d;
      const whole = Math.floor(rest.length / 2048) * 2048;
      const bytes = new Uint8Array(rest.subarray(0, whole)); // a copy, so it is aligned
      for (let i = 0; i < whole; i += 2048) {
        vad.acceptWaveform(new Float32Array(bytes.buffer, i, 512));
        drain();
      }
      rest = rest.subarray(whole);
    },
  });
  vad.flush();
  drain();
  return { lines, ok: r.code === 0 };
}

// ------------------------------------------------------------------ audio and video files
export async function readMedia(file, { progress }) {
  progress?.("Opening the recording");
  const { err } = await ffmpeg(["-i", file]);
  const time = /Duration: (\d+):(\d+):([\d.]+)/.exec(err);
  const seconds = time ? Number(time[1]) * 3600 + Number(time[2]) * 60 + Number(time[3]) : 0;
  const streams = err.split("\n").filter((l) => /^\s*Stream #/.test(l));
  const audio = streams.some((l) => /: Audio:/.test(l));
  const video = streams.some((l) => /: Video:/.test(l) && !/attached pic/.test(l));
  const subs = streams.some((l) => /: Subtitle: (subrip|ass|ssa|mov_text|webvtt|text)/.test(l));
  if (!audio && !video) throw new Unreadable("it has no sound or picture that can be opened. It may be damaged");
  const out = result(video ? "Video" : "Audio recording", { detail: seconds ? clock(seconds) : "" });
  const parts = [];
  const tags = [...err.matchAll(/^\s{4}(title|artist|album|date|comment)\s*: (.+)$/gim)].map((m) => `${m[1]}: ${m[2].trim()}`);
  if (tags.length) parts.push([...new Set(tags)].join("\n"));
  if (subs) {
    const r = await ffmpeg(["-i", file, "-map", "0:s:0", "-f", "srt", "pipe:1"]);
    if (r.out.length) parts.push(`## Subtitles in the file\n${tidy(r.out.toString("utf8"))}`);
  }
  if (video) {
    const { loadImage } = await import("@napi-rs/canvas");
    const { viewJpeg } = await import("./image.js");
    const n = seconds ? Math.min(MAX_FRAMES, Math.max(1, Math.ceil(seconds / 5))) : 1;
    for (let i = 0; i < n; i++) {
      progress?.(`Looking at the video (${i + 1} of ${n})`);
      const at = seconds ? (seconds * (i + 0.5)) / n : 0;
      const r = await ffmpeg(["-ss", at.toFixed(2), "-i", file, "-frames:v", "1", "-f", "image2pipe", "-c:v", "png", "pipe:1"]);
      if (r.out.length) out.images.push({ label: `video at ${clock(at)}`, buf: viewJpeg(await loadImage(r.out)) });
    }
    out.notes.push(`The video is seen as ${out.images.length} still picture${out.images.length === 1 ? "" : "s"} spread over its length, so quick moments in between can be missed.`);
  }
  if (audio) {
    try {
      const { lines, ok } = await transcribe(file, seconds, progress);
      parts.push(lines.length ? `## Speech, with times (written down automatically, may contain mistakes, especially names and numbers)\n${lines.join("\n")}` : "No speech was found in the sound.");
      if (!ok) (out.status = "partial"), out.notes.push("The recording is damaged near the end, so part of the sound could not be read.");
    } catch (e) {
      if (!video) throw e;
      out.status = "partial";
      out.notes.push(`The sound could not be read: ${e.message}.`);
    }
  } else parts.push("The video has no sound.");
  out.text = parts.join("\n\n");
  return out;
}
