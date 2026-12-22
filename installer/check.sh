#!/bin/sh
# Installs, updates and removes a real copy on Mac or Linux, in a temporary home folder.
# GitHub runs it on both before a release. By hand: sh installer/check.sh (needs Node.js)
set -eu
cd "$(dirname "$0")/.."
repo=$(pwd)
tmp=$(mktemp -d)
tmp=$(cd "$tmp" && pwd -P)
export STAYEMBER_PORT="${STAYEMBER_PORT:-3299}" STAYEMBER_NO_BROWSER=1
dist=$tmp/dist
mkdir "$dist"
node -e '
  const http = require("http"), fs = require("fs"), path = require("path");
  const [dist, portFile] = process.argv.slice(1);
  const s = http.createServer((q, r) => {
    const f = path.join(dist, path.basename(q.url));
    if (!fs.existsSync(f)) return r.writeHead(404).end();
    fs.createReadStream(f).pipe(r);
  }).listen(0, "127.0.0.1", () => fs.writeFileSync(portFile, String(s.address().port)))' "$dist" "$tmp/port" &
server=$!
export HOME="$tmp/home folder é"
unset XDG_DATA_HOME XDG_CONFIG_HOME ZDOTDIR STAYEMBER_SOURCE STAYEMBER_INSTALL_DIR STAYEMBER_DATA_DIR
mkdir -p "$HOME"
root=$HOME/.local/share/stayember
data=$HOME/.stayember
passed=
now=start
finish() {
  if [ -z "$passed" ]; then
    printf 'FAIL %s\n' "$now"
    cat "$tmp/out" "$root/install.log" 2>/dev/null || true
    STAYEMBER_YES=1 sh "$root/app/installer/uninstall.sh" >/dev/null 2>&1 || true
  fi
  kill "$server" 2>/dev/null || true
  rm -rf "${tmp:?}"
}
trap finish EXIT
t() { now=$1; shift; "$@" >"$tmp/out" 2>&1; printf 'PASS %s\n' "$now"; }
said() { now=$1; grep -qF -- "$2" "$tmp/out"; printf 'PASS %s\n' "$now"; }

# A computer without Node.js, and the shell most people have there
if [ "$(uname -s)" = Darwin ]; then shell=/bin/zsh rc=$HOME/.zshrc; else shell=/bin/bash rc=$HOME/.bashrc; fi
printf 'export MINE=1' >"$rc"
proxy=$(env | grep -E '^(HTTPS_PROXY|https_proxy|NO_PROXY|no_proxy|NODE_EXTRA_CA_CERTS|CURL_CA_BUNDLE|SSL_CERT_FILE)=[^ ]*$' || true)
clean() { env -i $proxy HOME="$HOME" TERM=dumb SHELL="$shell" PATH=/usr/bin:/bin STAYEMBER_PORT="$STAYEMBER_PORT" STAYEMBER_NO_BROWSER=1 "$shell" "$@"; }
new_terminal() { clean -ic "$1"; }
install() { clean -c "curl -fsSL $address/install.sh | sh"; }
answers() { curl -fsS "http://127.0.0.1:$STAYEMBER_PORT/api/state"; }
processes() { # the server runs in its own process, so its file name is enough here
  ps -axww -o command= | grep -F "/.local/share/stayember/node/bin/node" | grep -v grep
}

for i in 1 2 3 4 5 6 7 8 9 10; do [ -s "$tmp/port" ] && break; sleep 1; done
address=http://127.0.0.1:$(cat "$tmp/port")
t "make the package" node "$repo/installer/build.mjs" --source "$address" --out "$dist"
if answers >/dev/null 2>&1; then echo "Something is already running on port $STAYEMBER_PORT"; exit 1; fi
t "install" install
said "says it is ready" "is ready"
t "app answers" answers
t "command works in a new terminal" new_terminal "stayember --version"
t "runs on its own Node.js" processes
t "terminal status" new_terminal "stayember status"

cat >"$tmp/read.mjs" <<'EOF'
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { pathToFileURL } from "node:url";
const [app, fixtures, dir] = process.argv.slice(2);
const { FileStore } = await import(pathToFileURL(path.join(app, "src/files/store.js")));
const { toPng } = await import(pathToFileURL(path.join(app, "src/files/media.js")));
const store = new FileStore(dir);
for (const [name, want] of [["text.pdf", /ORCHID-19[\s\S]*48213/], ["sales.xlsx", /sum 205937\.5/], ["scan.png", /\w{3,}/]]) {
  const { id } = await store.add(name, Readable.from([fs.readFileSync(path.join(fixtures, name))]));
  let f;
  do {
    await new Promise((r) => setTimeout(r, 100));
    f = store.brief(id);
  } while (f.status === "reading");
  if (!want.test(store.text(id))) throw new Error(`${name}: ${f.status}`);
}
if (!(await toPng(Buffer.from("P3 1 1 255 255 0 0\n"), ".ppm"))?.length) throw new Error("ffmpeg");
store.close();
process.exit(0);
EOF
t "reads a PDF, a spreadsheet and a scan, and fetches ffmpeg" "$root/node/bin/node" "$tmp/read.mjs" "$root/app" "$repo/test/fixtures" "$tmp/files"

echo keep >"$data/marker"
t "update while it runs" new_terminal "stayember update"
said "update says so" "Updating"
t "app is back after the update" answers
t "PATH line is there once" test "$(grep -c 'Added by' "$rc")" = 1

now="damaged download is refused"
archive=$(ls "$dist"/*.tar.gz)
cp "$archive" "$tmp/good"
printf x >>"$archive"
if new_terminal "stayember update" >"$tmp/out" 2>&1; then exit 1; fi
said "damaged download is refused" "is damaged"
cp "$tmp/good" "$archive"
t "still works after that" new_terminal "stayember --version"
mv "$root/app/src" "$tmp/taken-away"
t "installing again repairs it" install
t "repaired copy works" new_terminal "stayember status"

t "uninstall, answer n" new_terminal "echo n | stayember uninstall"
t "nothing was removed" test -d "$root/app"
t "uninstall, answer y" new_terminal "echo y | stayember uninstall"
said "says where the chats are" "$data"
t "program is gone" test ! -e "$root"
t "chats are kept" test -f "$data/marker"
t "shell settings are as before" test "$(cat "$rc")" = "export MINE=1"
now="nothing left running"
if processes >"$tmp/out"; then exit 1; fi
echo "PASS nothing left running"
passed=1
