// What each service's keys look like, so Stayember only ever takes a key from the
// clipboard and never a password or anything else that was copied.
const SHAPES = {
  gemini: /^(AIza[\w-]{30,60}|AQ\.[\w.-]{20,300})$/, // older keys, and the kind Google makes since May 2026
  zai: /^[0-9a-f]{32}\.[A-Za-z0-9]{8,64}$/i,
  groq: /^gsk_[A-Za-z0-9]{30,100}$/,
};

export function copiedKey(provider, text) {
  const t = String(text ?? "").trim();
  return SHAPES[provider]?.test(t) ? t : null;
}
