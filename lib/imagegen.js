'use strict';
// Image Generator (Gemini): text -> image with the Gemini API (gemini-2.5-flash-image or Imagen),
// optional character reference images, 16:9 storyboard frames, prompt extraction and a store-only ZIP writer.
const zlib = require('zlib');

const { ENV, num } = require('./config');
const API_BASE = (ENV.GEMINI_API_BASE || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/+$/, '');
const IMAGE_TIMEOUT_MS = num('IMAGE_TIMEOUT_SEC', 180) * 1000;
const MODELS = [
  { value: 'gemini-2.5-flash-image', label: 'gemini-2.5-flash-image (reference images ✓)' },
  { value: 'imagen-3.0-generate-002', label: 'imagen-3.0-generate-002 (no reference images)' },
];

// ---- pull every "Image Prompt" section out of a previous step's text, in order ----
// Handles: "Image Prompt: ...", "**Image Prompt 3:** ...", "### 🎨 Image Prompt" + following paragraph / code block,
// "- Image prompt - ...", Persian "پرامپت تصویر: ...".
const LABEL_RE = /^\s*(?:[#>*\-•]+\s*|\d+[.)]\s*)*(?:\*\*|__)?\s*[\p{Extended_Pictographic}️]*\s*(?:image\s*prompt|پرامپت\s*(?:ی\s*)?تصویر|دستور\s*تصویر)(?![\p{L}])\s*(?:#?\s*\d+)?\s*(?:\([^)\n]*\))?\s*(?:\*\*|__)?\s*(?:[:：—–]|-(?=\s)|$)\s*(?:\*\*|__)?\s*(.*)$/iu;
const STOP_RE = /^\s*(?:[>*\-•]+\s*)?(?:#{1,6}\s|(\*\*|__)[^*_]{1,80}(\*\*|__)\s*:?\s*$|(?:\*\*|__)?(?:scene|صحنه|shot|panel|narration|dialogue|caption|روایت|دیالوگ|متن)(?![\p{L}])[^\n]{0,40}[:：])/iu;
function cleanPrompt(t) {
  return String(t).replace(/^```\w*\s*|```\s*$/g, '').replace(/^\s*[>"'“”«»]+|["'“”«»]+\s*$/g, '').replace(/\*\*|__/g, '').replace(/[ \t]+/g, ' ').trim();
}
function extractImagePrompts(text) {
  const lines = String(text || '').replace(/\r/g, '').split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(LABEL_RE); if (!m) continue;
    let body = (m[1] || '').trim(); const buf = body ? [body] : [];
    let j = i + 1, inFence = false;
    // the prompt continues on the next lines until a blank line (outside a code block), a new label or a heading
    for (; j < lines.length; j++) {
      const l = lines[j];
      if (/^\s*```/.test(l)) { inFence = !inFence; if (!inFence && buf.length) { j++; break; } continue; }
      if (inFence) { buf.push(l); continue; }
      if (!l.trim()) { if (buf.length) break; continue; }
      if (LABEL_RE.test(l) || (buf.length && STOP_RE.test(l))) break;
      buf.push(l.trim());
    }
    const p = cleanPrompt(buf.join(' '));
    if (p.length >= 8) out.push(p);
    i = j - 1;
  }
  return out;
}

// ---- one image ----
function apiError(status, bodyText, what) {
  let msg = bodyText;
  try { const j = JSON.parse(bodyText); msg = (j.error && (j.error.message || j.error.status)) || bodyText; } catch {}
  return Object.assign(new Error(`Gemini ${what} HTTP ${status}: ${String(msg).slice(0, 400)}`), { status });
}
async function generateImage({ key, model, prompt, refs = [], aspectRatio = '16:9', signal }) {
  if (!key) throw Object.assign(new Error('No Gemini API key: add one in this employee\'s "API Keys" field (or GEMINI_API_KEYS in .env)'), { code: 'no_key' });
  const sig = signal ? AbortSignal.any([signal, AbortSignal.timeout(IMAGE_TIMEOUT_MS)]) : AbortSignal.timeout(IMAGE_TIMEOUT_MS);
  const headers = { 'Content-Type': 'application/json', 'x-goog-api-key': key };
  if (/^imagen/i.test(model)) {
    const r = await fetch(`${API_BASE}/models/${encodeURIComponent(model)}:predict`, { method: 'POST', headers, signal: sig,
      body: JSON.stringify({ instances: [{ prompt }], parameters: { sampleCount: 1, aspectRatio } }) });
    const t = await r.text(); if (!r.ok) throw apiError(r.status, t, 'Imagen');
    const p = (JSON.parse(t).predictions || [])[0];
    if (!p || !p.bytesBase64Encoded) throw new Error('Imagen returned no image (the prompt may have been blocked by safety filters)');
    return { mime: p.mimeType || 'image/png', data: Buffer.from(p.bytesBase64Encoded, 'base64'), text: '' };
  }
  const parts = [...refs.map(f => ({ inlineData: { mimeType: f.mime, data: f.data } })), { text: prompt }];
  const r = await fetch(`${API_BASE}/models/${encodeURIComponent(model)}:generateContent`, { method: 'POST', headers, signal: sig,
    body: JSON.stringify({ contents: [{ role: 'user', parts }], generationConfig: { responseModalities: ['IMAGE', 'TEXT'], imageConfig: { aspectRatio } } }) });
  const t = await r.text(); if (!r.ok) throw apiError(r.status, t, 'image');
  const j = JSON.parse(t); const c = (j.candidates || [])[0] || {};
  const ps = (c.content && c.content.parts) || [];
  const img = ps.map(p => p.inlineData || p.inline_data).find(Boolean);
  const txt = ps.map(p => p.text).filter(Boolean).join(' ');
  if (!img) throw new Error(`Gemini returned no image (${c.finishReason || (j.promptFeedback && j.promptFeedback.blockReason) || 'no image part'})${txt ? ': ' + txt.slice(0, 200) : ''}`);
  return { mime: img.mimeType || img.mime_type || 'image/png', data: Buffer.from(img.data, 'base64'), text: txt };
}

// ---- ZIP (store, no compression - PNGs are already compressed) ----
function zipStore(files) { // files: [{ name, data: Buffer }]
  const local = [], central = []; let off = 0;
  const dosTime = () => { const d = new Date(); return { t: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1), d: ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate() }; };
  const { t, d } = dosTime();
  for (const f of files) {
    const name = Buffer.from(f.name, 'utf8'), crc = zlib.crc32(f.data) >>> 0, size = f.data.length;
    const h = Buffer.alloc(30); h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(0x0800, 6); h.writeUInt16LE(0, 8);
    h.writeUInt16LE(t, 10); h.writeUInt16LE(d, 12); h.writeUInt32LE(crc, 14); h.writeUInt32LE(size, 18); h.writeUInt32LE(size, 22); h.writeUInt16LE(name.length, 26); h.writeUInt16LE(0, 28);
    local.push(h, name, f.data);
    const c = Buffer.alloc(46); c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(0x0800, 8); c.writeUInt16LE(0, 10);
    c.writeUInt16LE(t, 12); c.writeUInt16LE(d, 14); c.writeUInt32LE(crc, 16); c.writeUInt32LE(size, 20); c.writeUInt32LE(size, 24); c.writeUInt16LE(name.length, 28);
    c.writeUInt32LE(off, 42); central.push(c, name);
    off += 30 + name.length + size;
  }
  const cd = Buffer.concat(central), e = Buffer.alloc(22);
  e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(files.length, 8); e.writeUInt16LE(files.length, 10); e.writeUInt32LE(cd.length, 12); e.writeUInt32LE(off, 16);
  return Buffer.concat([...local, cd, e]);
}

module.exports = { API_BASE, MODELS, extractImagePrompts, generateImage, zipStore };
