// Connector registry: each employee "type" is one connector with the same interface.
// To add a new type later, add an object to CONNECTORS with:
//   type, label, defaultModel, staticModels(), listModels(ctx), run(ctx)
// run(ctx) receives { prompt, model, cwd, signal, onDelta(text), settings, bins }
// and resolves to { text, images? } or throws Error (err.code may be a known i18n key).
'use strict';
const { spawn, execFileSync } = require('child_process');
const { ENV, num } = require('./config');
const fs = require('fs');
const os = require('os');
const path = require('path');

const HOME = os.homedir();
const EXTRA_PATHS = [path.join(HOME, '.local/bin'), path.join(HOME, '.npm-global/bin'), path.dirname(process.execPath), '/usr/local/bin', '/usr/bin', '/bin'];

function childEnv() {
  const env = { ...process.env };
  const parts = (env.PATH || '').split(':').filter(Boolean);
  for (const p of EXTRA_PATHS) if (!parts.includes(p)) parts.push(p);
  env.PATH = parts.join(':');
  env.HOME = HOME;
  env.LANG = 'C.UTF-8';
  env.LC_ALL = 'C.UTF-8';
  env.NO_COLOR = '1';
  env.TERM = 'dumb';
  return env;
}

// Locate CLI binaries: `which` first, then well-known user dirs.
function detectBins() {
  const out = {};
  for (const name of ['claude', 'codex', 'gemini']) {
    let found = '';
    try { found = execFileSync('which', [name], { env: childEnv(), encoding: 'utf8' }).trim(); } catch {}
    if (!found) {
      for (const dir of [path.join(HOME, '.local/bin'), path.join(HOME, '.npm-global/bin')]) {
        const p = path.join(dir, name);
        if (fs.existsSync(p)) { found = p; break; }
      }
    }
    out[name] = found;
  }
  return out;
}

// CLI steps (Claude / Codex / Gemini): 30 min by default (long multi-image Codex runs); STEP_TIMEOUT_MIN in .env
const STEP_TIMEOUT_MS = num('STEP_TIMEOUT_MIN', 30) * 60 * 1000;
const OLLAMA_STALL_MS = 120 * 1000;      // no data for this long = stalled
const OLLAMA_MAX_MS = 45 * 60 * 1000;     // safety cap for one Ollama step

// Spawn a CLI, write the prompt to stdin (UTF-8), parse stdout as JSON lines.
function runCli({ bin, args, prompt, cwd, signal, onJson, timeoutMs = STEP_TIMEOUT_MS, env }) {
  return new Promise((resolve, reject) => {
    if (!bin) { const e = new Error('CLI binary not found'); e.code = 'bin_missing'; return reject(e); }
    // own process group (detached) so a timeout / stop kills the CLI AND every command it started — otherwise an
    // orphaned child keeps stdout open and the step hangs past its timeout. (systemd still owns the whole cgroup.)
    const child = spawn(bin, args, { cwd, env: { ...childEnv(), ...(env || {}) }, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    let buf = '', stderr = '', done = false, timedOut = false, aborted = false;
    const sig = (s) => { try { process.kill(-child.pid, s); } catch { try { child.kill(s); } catch {} } };
    const kill = () => { sig('SIGTERM'); setTimeout(() => sig('SIGKILL'), 3000); setTimeout(() => finish(null), 6000); };
    const timer = setTimeout(() => { timedOut = true; kill(); }, timeoutMs);
    const onAbort = () => { aborted = true; kill(); };
    if (signal) { if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true }); }
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!line.startsWith('{')) continue;
        try { onJson(JSON.parse(line)); } catch {}
      }
    });
    child.stderr.on('data', (d) => { stderr += d; if (stderr.length > 20000) stderr = stderr.slice(-20000); });
    child.on('error', (e) => { if (!done) { done = true; clearTimeout(timer); reject(e); } });
    child.on('close', (code) => finish(code));
    function finish(code) {
      if (done) return; done = true; clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      if (buf.trim().startsWith('{')) { try { onJson(JSON.parse(buf.trim())); } catch {} }
      if (aborted) { const e = new Error('Stopped'); e.code = 'stopped'; return reject(e); }
      if (timedOut) { const e = new Error(`Timeout (${Math.round(timeoutMs / 60000)} min)`); e.code = 'timeout'; return reject(e); }
      resolve({ code, stderr });
    }
    child.stdin.on('error', () => {});
    child.stdin.end(Buffer.from(prompt, 'utf8'));
  });
}

function lastErrLine(stderr) {
  const lines = String(stderr || '').split('\n').map(s => s.trim()).filter(s => s && !/^at /.test(s) && !/Ripgrep/.test(s));
  return lines.slice(-3).join(' | ').slice(0, 500);
}

// ---------- Claude Code ----------
const claude = {
  type: 'claude', label: 'Claude Code', defaultModel: 'sonnet',
  staticModels: () => [
    { value: 'sonnet', label: 'sonnet' }, { value: 'opus', label: 'opus' }, { value: 'haiku', label: 'haiku' },
  ],
  async listModels() { return this.staticModels(); },
  async run({ prompt, model, cwd, signal, onDelta, bins }) {
    const args = ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--permission-mode', 'default'];
    if (model) args.push('--model', model);
    let text = '', partial = false, result = null, isError = false;
    const r = await runCli({ bin: bins.claude, args, prompt, cwd, signal, onJson: (ev) => {
      if (ev.type === 'stream_event' && ev.event && ev.event.type === 'content_block_delta' && ev.event.delta && ev.event.delta.type === 'text_delta') {
        partial = true; text += ev.event.delta.text; onDelta(ev.event.delta.text);
      } else if (ev.type === 'assistant' && !partial && ev.message && Array.isArray(ev.message.content)) {
        for (const c of ev.message.content) if (c.type === 'text' && c.text) { const t = (text ? '\n' : '') + c.text; text += t; onDelta(t); }
      } else if (ev.type === 'assistant' && partial) {
        // a full assistant message after partials: separate consecutive messages
        if (text && !text.endsWith('\n')) { text += '\n'; onDelta('\n'); }
      } else if (ev.type === 'result') { result = ev.result; isError = !!ev.is_error; }
    } });
    if (isError || (r.code !== 0 && !text)) throw new Error((typeof result === 'string' && result) || lastErrLine(r.stderr) || `claude exited ${r.code}`);
    return { text: text.trim() || (typeof result === 'string' ? result : '') };
  },
};

// ---------- Codex ----------
const CODEX_IMG_DIR = path.join(HOME, '.codex', 'generated_images');
function listFilesRec(dir) {
  const out = [];
  const walk = (d) => { let ents = []; try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (/\.(png|jpe?g|webp|gif)$/i.test(e.name)) out.push(p); } };
  walk(dir); return out;
}
const codex = {
  type: 'codex', label: 'Codex', defaultModel: '',
  staticModels: () => [{ value: '', label: '__codex_default__' }],
  async listModels() { return this.staticModels(); },
  // Sandbox: workspace-write — Codex may write inside the project folder only (-C <project>); the sandbox stays on
  // and nothing that disables approvals/sandbox (--full-auto / --dangerously-bypass-…) is used.
  // Images: every new/changed file in ~/.codex/generated_images during THIS step is copied to imageDir
  // (public/storyboards/runs/<runId>/<msgId>/image_01.png …) — live while Codex runs, and again at the end even when the
  // step fails or times out. onImage(absPath) is called for each copy; the paths are also on the result / error.
  async run({ prompt, model, cwd, signal, onDelta, bins, timeoutMs, imageDir, onImage, writableDirs = [] }) {
    const before = new Map(listFilesRec(CODEX_IMG_DIR).map(f => { try { return [f, fs.statSync(f).mtimeMs]; } catch { return [f, 0]; } }));
    const copied = new Map(), images = [];
    const scan = () => {
      if (!imageDir) return;
      for (const f of listFilesRec(CODEX_IMG_DIR)) {
        let st; try { st = fs.statSync(f); } catch { continue; }
        if ((before.has(f) && before.get(f) === st.mtimeMs) || copied.get(f) === st.mtimeMs || !st.size) continue;
        if (Date.now() - st.mtimeMs < 1500) continue; // still being written — next scan
        try {
          fs.mkdirSync(imageDir, { recursive: true });
          const dest = path.join(imageDir, `image_${String(images.length + 1).padStart(2, '0')}${path.extname(f).toLowerCase()}`);
          fs.copyFileSync(f, dest); copied.set(f, st.mtimeMs);
          if (onImage && onImage(dest) === false) continue; // duplicate content: the server dropped the copy
          images.push(dest);
        } catch {}
      }
    };
    const watcher = setInterval(scan, 4000);
    const args = ['exec', '--json', '--skip-git-repo-check', '-s', 'workspace-write', '-C', cwd];
    for (const d of writableDirs) args.push('--add-dir', d); // e.g. DATA_DIR/output when it is outside the working folder
    if (model) args.push('--model', model);
    args.push('-');
    let text = '', err = '', r;
    try {
      r = await runCli({ bin: bins.codex, args, prompt, cwd, signal, timeoutMs, onJson: (ev) => {
        if (ev.type === 'item.completed' && ev.item && ev.item.type === 'agent_message' && ev.item.text) {
          const t = (text ? '\n\n' : '') + ev.item.text; text += t; onDelta(t);
        } else if (ev.type === 'error' && ev.message) err = ev.message;
        else if (ev.type === 'turn.failed') err = (ev.error && ev.error.message) || err || 'turn failed';
      } });
    } catch (e) {
      clearInterval(watcher); await new Promise(res => setTimeout(res, 1600)); scan(); // keep what was made before the timeout / stop
      e.images = images; throw e;
    }
    clearInterval(watcher); await new Promise(res => setTimeout(res, 1600)); scan();
    if (!text && !images.length && (err || r.code !== 0)) throw Object.assign(new Error(err || lastErrLine(r.stderr) || `codex exited ${r.code}`), { images });
    return { text: text.trim(), imagesAbs: images };
  },
};

// ---------- Gemini CLI ----------
// ---------- Multi-key round-robin + 429 fallback ----------
// Keys: "k1, k2, k3" (comma/newline separated). Each request starts at the next key (round-robin);
// on 429 / quota / rate-limit the SAME request is retried at once with the next key — the user sees
// no error. A key that hit 429 is skipped for KEY_COOLDOWN_MS. Only when every key is limited does
// the error surface (then the panel's employee fallback takes over).
const KEY_COOLDOWN_MS = num('KEY_COOLDOWN_SEC', 60) * 1000;
const keyRR = new Map();        // pool id → next index
const keyCooling = new Map();   // key → until (ms)
const RATE_RE = /\b429\b|rate.?limit|quota|resource.?exhausted|too many requests/i;
function parseKeys(v) { return [...new Set(String(v || '').split(/[,\n]/).map(k => k.trim()).filter(Boolean))]; }
const keyTail = (k) => '…' + k.slice(-4);
function orderedKeys(keys) {
  if (keys.length < 2) return keys;
  const id = keys.join(','); const i = (keyRR.get(id) || 0) % keys.length; keyRR.set(id, i + 1);
  const rot = [...keys.slice(i), ...keys.slice(0, i)], now = Date.now();
  const ready = rot.filter(k => !(keyCooling.get(k) > now)), cooling = rot.filter(k => keyCooling.get(k) > now);
  return [...ready, ...cooling];
}
const isRateLimit = (e) => !!e && (e.status === 429 || RATE_RE.test(String(e.message || '')));
// attempt(key, onDelta) — retried with the next key only if it failed with 429 before streaming any text.
async function withKeys(keys, onDelta, attempt, log = () => {}) {
  if (!keys.length) return attempt(undefined, onDelta);
  const order = orderedKeys(keys); let last;
  for (let n = 0; n < order.length; n++) {
    const key = order[n]; let streamed = false;
    try { return await attempt(key, (d) => { streamed = true; onDelta(d); }); }
    catch (e) {
      if (!isRateLimit(e) || streamed || e.code === 'stopped') throw e;
      keyCooling.set(key, Date.now() + KEY_COOLDOWN_MS); last = e;
      log(`key ${keyTail(key)} rate-limited (${String(e.message).slice(0, 120)})${n + 1 < order.length ? ` → retrying with key ${keyTail(order[n + 1])}` : ''}`);
    }
  }
  const err = new Error(`All ${keys.length} API keys are rate-limited (429 / quota): ${String(last && last.message || '').slice(0, 300)}`);
  err.status = 429; throw err;
}

const gemini = {
  type: 'gemini', label: 'Gemini CLI', defaultModel: 'auto',
  staticModels: () => [
    { value: 'auto', label: 'auto' }, { value: 'gemini-2.5-pro', label: 'gemini-2.5-pro' },
    { value: 'gemini-2.5-flash', label: 'gemini-2.5-flash' }, { value: 'gemini-3.5-flash-lite', label: 'gemini-3.5-flash-lite' },
  ],
  async listModels() { return this.staticModels(); },
  // apiKey: optional "k1,k2,…" (employee field, else GEMINI_API_KEYS in .env) → GEMINI_API_KEY per attempt,
  // round-robin + retry on 429. Empty → the CLI's own login/key as before.
  async run({ prompt, model, cwd, signal, onDelta, bins, timeoutMs, apiKey, log }) {
    const keys = parseKeys(apiKey || ENV.GEMINI_API_KEYS || ENV.GEMINI_API_KEY);
    return withKeys(keys, onDelta, (key, onD) => this.runOnce({ prompt, model, cwd, signal, onDelta: onD, bins, timeoutMs, key }), log);
  },
  async runOnce({ prompt, model, cwd, signal, onDelta, bins, timeoutMs, key }) {
    // Installed version: "-p <string>  ... Appended to input on stdin". Prompt goes via stdin, -p gets a single space.
    const args = ['-p', ' ', '-o', 'stream-json'];
    if (model && model !== 'auto') args.push('-m', model);
    let text = '', err = '';
    const r = await runCli({ bin: bins.gemini, args, prompt, cwd, signal, timeoutMs, env: key ? { GEMINI_API_KEY: key, GOOGLE_API_KEY: '' } : undefined, onJson: (ev) => {
      if (ev.type === 'message' && ev.role === 'assistant' && typeof ev.content === 'string') { text += ev.content; onDelta(ev.content); }
      else if (ev.type === 'result' && ev.status === 'error') err = (ev.error && ev.error.message) || 'gemini error';
    } });
    if (err && !text) throw new Error(err.slice(0, 500));
    if (!text && r.code !== 0) throw new Error(lastErrLine(r.stderr) || `gemini exited ${r.code}`);
    return { text: text.trim() };
  },
};

// ---------- Ollama (OpenAI-compatible) ----------
// Per-employee baseUrl (e.g. http://<other-machine>:11434) overrides the panel default (settings.ollamaUrl, first-run default OLLAMA_BASE_URL).
// Accepts with or without /v1; returns the OpenAI-compatible base ending in /v1.
function ollamaBase(settings, baseUrl) {
  let b = String((baseUrl && String(baseUrl).trim()) || settings.ollamaUrl || ENV.OLLAMA_BASE_URL || 'http://localhost:11434/v1').trim().replace(/\/+$/, '');
  if (!/\/v1$/.test(b)) b += '/v1';
  return b;
}
function ollamaOff(e, base) {
  const err = new Error('Ollama server is not reachable' + (base ? ` at ${base}` : '') + (e && e.message ? ` (${e.message})` : ''));
  err.code = 'ollama_off'; return err;
}
// POST without any client-side header/body timeout. fetch() (undici) aborts after 300 s without
// response headers (headersTimeout) — Ollama on CPU can read a long prompt for longer than that before
// it sends anything. node:http has no such timeout; our own stall watcher + max timer cover hangs.
// Returns a fetch-like { ok, status, text(), body } (body = async-iterable of Buffers).
// Ollama context window sent with every request (Ollama's default is much smaller and silently truncates long prompts).
// Override with OLLAMA_NUM_CTX in .env.
const OLLAMA_NUM_CTX = num('OLLAMA_NUM_CTX', 16384);
function postNoTimeout(url, body, signal, extraHeaders = {}) {
  const u = new URL(url); const mod = u.protocol === 'https:' ? require('https') : require('http');
  return new Promise((resolve, reject) => {
    const req = mod.request(u, { method: 'POST', signal, timeout: 0,
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body), ...extraHeaders } }, (r) => {
      resolve({ ok: r.statusCode >= 200 && r.statusCode < 300, status: r.statusCode, body: r,
        text: async () => { let t = ''; for await (const c of r) t += c; return t; } });
    });
    req.on('socket', (s) => { s.setKeepAlive(true, 30000); s.setTimeout(0); }); // TCP keep-alive for long silent waits
    req.on('error', reject);
    req.end(body);
  });
}
const ollama = {
  type: 'ollama', label: 'Ollama / OpenAI-compatible', defaultModel: '',
  staticModels: () => [],
  async listModels({ settings, baseUrl, apiKey }) {
    const base = ollamaBase(settings, baseUrl);
    const root = base.replace(/\/v1$/, '');
    const key = parseKeys(apiKey)[0];
    if (!key) try {
      const r = await fetch(root + '/api/tags', { signal: AbortSignal.timeout(5000) });
      if (r.ok) { const j = await r.json(); return (j.models || []).map(m => ({ value: m.name, label: m.name })); }
    } catch {}
    try {
      const r = await fetch(base + '/models', { signal: AbortSignal.timeout(8000), headers: key ? { Authorization: `Bearer ${key}` } : {} });
      if (r.ok) { const j = await r.json(); return (j.data || []).map(m => ({ value: m.id, label: m.id })); }
    } catch (e) { throw ollamaOff(e, base); }
    throw ollamaOff(null, base);
  },
  // No hard 10-minute limit for Ollama. Instead:
  //  • stall timeout (default 120 s): after streaming starts, every chunk resets the timer;
  //    before the first token (Ollama is silent while it reads the prompt) the server is pinged
  //    every 15 s and counts as alive while it answers — only 120 s with no sign of life = stalled.
  //  • max duration (default 45 min): safety cap for the whole step.
  // Errors: code 'stalled' / 'max_duration' (both trigger the fallback to a backup employee).
  // apiKey "k1,k2,…" (e.g. NVIDIA https://integrate.api.nvidia.com/v1): OpenAI /chat/completions with
  // Authorization: Bearer, round-robin over keys, instant retry with the next key on 429.
  async run(o) {
    const keys = parseKeys(o.apiKey);
    return withKeys(keys, o.onDelta, (key, onD) => this.runOnce({ ...o, onDelta: onD, key }), o.log);
  },
  async runOnce({ prompt, model, signal, onDelta, settings, baseUrl, system, timeoutMs, stallMs = OLLAMA_STALL_MS, key }) {
    const base = ollamaBase(settings, baseUrl);
    const root = base.replace(/\/v1$/, '');
    const maxMs = timeoutMs || OLLAMA_MAX_MS;
    const ctrl = new AbortController();
    let why = '', gotData = false, lastSign = Date.now(), pinging = false;
    const stop = (w) => { if (!why) { why = w; ctrl.abort(); } };
    const onUserAbort = () => stop('stopped');
    if (signal) { if (signal.aborted) stop('stopped'); else signal.addEventListener('abort', onUserAbort, { once: true }); }
    const maxTimer = setTimeout(() => stop('max'), maxMs);
    const watch = setInterval(async () => {
      if (!gotData && !pinging) {
        pinging = true;
        try { const r = await fetch(key ? base + '/models' : root + '/api/version', { signal: AbortSignal.timeout(5000), headers: key ? { Authorization: `Bearer ${key}` } : {} }); if (r.status < 500) lastSign = Date.now(); } catch {}
        pinging = false;
      }
      if (Date.now() - lastSign > stallMs) stop('stalled');
    }, Math.max(1000, Math.min(15000, Math.floor(stallMs / 4))));
    const failure = () => {
      const mk = (m, c) => Object.assign(new Error(m), { code: c });
      if (why === 'stopped') return mk('Stopped', 'stopped');
      if (why === 'stalled') return mk(`Ollama stalled: no data for ${Math.round(stallMs / 1000)}s ${gotData ? '(stream stopped mid-answer)' : '(server stopped responding before the first token)'} at ${base}`, 'stalled');
      if (why === 'max') return mk(`Ollama step exceeded the ${maxMs >= 60000 ? Math.round(maxMs / 60000) + '-minute' : Math.round(maxMs / 1000) + '-second'} safety limit`, 'max_duration');
      return null;
    };
    try {
      let res;
      try {
        // Native /api/chat: the OpenAI-compatible /v1 endpoint silently ignores options.num_ctx (tested: stays 4096).
        // Non-Ollama OpenAI-compatible servers (404 on /api/chat) fall back to /v1/chat/completions.
        const messages = [...(system ? [{ role: 'system', content: system }] : []), { role: 'user', content: prompt }];
        if (key) res = await postNoTimeout(base + '/chat/completions', JSON.stringify({ model, stream: true, messages }), ctrl.signal, { Authorization: `Bearer ${key}` });
        else {
          res = await postNoTimeout(root + '/api/chat', JSON.stringify({ model, stream: true, options: { num_ctx: OLLAMA_NUM_CTX }, messages }), ctrl.signal);
          if (res.status === 404 && !/model/i.test(await res.text().catch(() => ''))) {
            res = await postNoTimeout(base + '/chat/completions', JSON.stringify({ model, stream: true, options: { num_ctx: OLLAMA_NUM_CTX }, messages }), ctrl.signal);
          }
        }
      } catch (e) { throw failure() || ollamaOff(e, base); }
      if (!res.ok) throw Object.assign(new Error(`${key ? 'API' : 'Ollama'} HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`), { status: res.status });
      let text = '', buf = '', finish = '';
      const dec = new TextDecoder('utf-8');
      try {
        for await (const chunk of res.body) {
          gotData = true; lastSign = Date.now(); // any data (incl. reasoning/keep-alive chunks) = progress
          buf += dec.decode(chunk, { stream: true });
          let i;
          while ((i = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
            if (!line) continue;
            // native NDJSON ({"message":{"content":…}}) or OpenAI SSE ("data: {…choices[0].delta.content…}")
            const data = line.startsWith('data:') ? line.slice(5).trim() : line;
            if (data === '[DONE]') continue;
            let j; try { j = JSON.parse(data); } catch { continue; }
            if (j.error) throw new Error(`Ollama: ${typeof j.error === 'string' ? j.error : JSON.stringify(j.error)}`);
            const d = (j.message && j.message.content) || (j.choices && j.choices[0] && j.choices[0].delta && j.choices[0].delta.content);
            if (d) { text += d; onDelta(d); }
            const fr = (j.choices && j.choices[0] && j.choices[0].finish_reason) || j.done_reason; if (fr) finish = String(fr); // stop | length | content_filter
          }
        }
      } catch (e) { throw failure() || e; }
      if (failure()) throw failure();
      return { text: text.trim(), finish };
    } finally {
      clearTimeout(maxTimer); clearInterval(watch);
      if (signal) signal.removeEventListener('abort', onUserAbort);
    }
  },
};

const CONNECTORS = { claude, codex, gemini, ollama };

module.exports = { parseKeys, keyTail, withKeys, ollamaBase, postNoTimeout, CONNECTORS, detectBins, childEnv, runCli, STEP_TIMEOUT_MS, OLLAMA_STALL_MS, OLLAMA_MAX_MS };
