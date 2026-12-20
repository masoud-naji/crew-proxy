'use strict';
// Shared helpers for every provider adapter: CLI process runner, PATH / binary detection,
// multi-key round-robin with instant 429 retry, a POST without client-side timeouts, and auth headers.
const { spawn, execFileSync } = require('child_process');
const { ENV, num } = require('../config');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { AsyncLocalStorage } = require('async_hooks');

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
  delete env.GEMINI_CLI_TRUST_WORKSPACE; // folder trust is per call (adapter trustCwd), never inherited from the server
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
    // own process group (detached) so a timeout / stop kills the CLI AND every command it started - otherwise an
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


const KEY_COOLDOWN_MS = num('KEY_COOLDOWN_SEC', 60) * 1000;
const keyRR = new Map();        // pool id -> next index
const keyCooling = new Map();   // key -> until (ms)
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
// Key visibility: the server runs each step inside keyCtx.run({ onKey }) and gets one report per upstream attempt.
// Reports carry only the slot number and a masked tail, never the key itself.
const keyCtx = new AsyncLocalStorage();
const maskTail = (k) => (k && k.length >= 12 ? '••••' + k.slice(-4) : '••••');
// error text without any of the keys in it (some APIs echo the key, query-auth URLs carry it)
const redactKeys = (msg, keys) => keys.reduce((m, k) => (k && k.length >= 6 ? m.split(k).join(maskTail(k)) : m), String(msg || ''));
// short outcome label: "429 rate limit", "HTTP 503", "timeout", "socket hang up", ...
function outcomeOf(e) {
  if (!e) return 'success';
  const msg = String(e.message || '');
  if (e.code === 'stopped') return 'stopped';
  if (e.code === 'timeout' || e.code === 'max_duration' || e.name === 'TimeoutError') return 'timeout';
  if (e.code === 'stalled') return 'stalled (no data)';
  if (e.code === 'incomplete') return 'incomplete answer';
  if (isRateLimit(e)) return '429 rate limit';
  const st = Number(e.status) || Number((msg.match(/\bHTTP (\d{3})\b/) || [])[1]);
  if (st) return `HTTP ${st}`;
  const net = msg.match(/socket hang up|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EAI_AGAIN/i) || msg.match(/fetch failed|not reachable/i);
  if (net) return net[0];
  if (e.code === 'ollama_off') return 'not reachable';
  return 'error';
}
function reportKey(ev) { const c = keyCtx.getStore(); if (c && c.onKey) { try { c.onKey(ev); } catch {} } }
// attempt(key, onDelta) - retried with the next key only if it failed with 429 before streaming any text.
async function withKeys(keys, onDelta, attempt, log = () => {}) {
  if (!keys.length) {
    const t0 = Date.now();
    try { const r = await attempt(undefined, onDelta); reportKey({ slot: 0, total: 0, tail: '', outcome: 'success', ms: Date.now() - t0 }); return r; }
    catch (e) { reportKey({ slot: 0, total: 0, tail: '', outcome: outcomeOf(e), ms: Date.now() - t0, detail: String(e.message || '').slice(0, 200) }); throw e; }
  }
  const order = orderedKeys(keys); let last;
  for (let n = 0; n < order.length; n++) {
    const key = order[n]; let streamed = false; const t0 = Date.now();
    const info = { slot: keys.indexOf(key) + 1, total: keys.length, tail: maskTail(key) };
    try {
      const r = await attempt(key, (d) => { streamed = true; onDelta(d); });
      reportKey({ ...info, outcome: 'success', ms: Date.now() - t0 }); return r;
    } catch (e) {
      const rotate = isRateLimit(e) && !streamed && e.code !== 'stopped' && n + 1 < order.length;
      const next = rotate ? order[n + 1] : '';
      reportKey({ ...info, outcome: outcomeOf(e), ms: Date.now() - t0, detail: redactKeys(e.message, keys).slice(0, 200),
        ...(next ? { next: { slot: keys.indexOf(next) + 1, total: keys.length, tail: maskTail(next) } } : {}) });
      if (e && e.message) e.message = redactKeys(e.message, keys);
      if (!isRateLimit(e) || streamed || e.code === 'stopped') throw e;
      keyCooling.set(key, Date.now() + KEY_COOLDOWN_MS); last = e;
      log(`key #${info.slot}/${keys.length} ${keyTail(key)} rate-limited (${String(e.message).slice(0, 120)})${next ? ` → retrying with key #${keys.indexOf(next) + 1} ${keyTail(next)}` : ''}`);
    }
  }
  const err = new Error(`All ${keys.length} API keys are rate-limited (429 / quota): ${String(last && last.message || '').slice(0, 300)}`);
  err.status = 429; throw err;
}

// response headers (headersTimeout) - Ollama on CPU can read a long prompt for longer than that before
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

// Auth styles used by the provider catalog: bearer (Authorization: Bearer), header (custom header, e.g. x-api-key),
// query (key in the URL, e.g. ?key=), none.
function authRequest(url, auth, key, extra = {}) {
  const headers = { ...extra };
  if (!key || !auth || auth.type === 'none') return { url, headers };
  if (auth.type === 'header') headers[auth.header || 'x-api-key'] = key;
  else if (auth.type === 'query') { const u = new URL(url); u.searchParams.set(auth.param || 'key', key); url = u.toString(); }
  else headers.Authorization = `Bearer ${key}`;
  return { url, headers };
}

// Stream a POST response line by line with a stall watchdog (no data for stallMs -> 'stalled') and a hard cap (maxMs).
// onLine(line) gets each non-empty line; throw from it to stop. Resolves when the stream ends.
async function streamPost({ url, body, headers = {}, signal, maxMs = OLLAMA_MAX_MS, stallMs = OLLAMA_STALL_MS, onLine, label = 'API' }) {
  const ctrl = new AbortController();
  let why = '', last = Date.now();
  const stop = (w) => { if (!why) { why = w; ctrl.abort(); } };
  const onUserAbort = () => stop('stopped');
  if (signal) { if (signal.aborted) stop('stopped'); else signal.addEventListener('abort', onUserAbort, { once: true }); }
  const maxTimer = setTimeout(() => stop('max'), maxMs);
  const watch = setInterval(() => { if (Date.now() - last > stallMs) stop('stalled'); }, Math.max(1000, Math.min(15000, Math.floor(stallMs / 4))));
  const failure = () => {
    const mk = (m, c) => Object.assign(new Error(m), { code: c });
    if (why === 'stopped') return mk('Stopped', 'stopped');
    if (why === 'stalled') return mk(`${label} stalled: no data for ${Math.round(stallMs / 1000)}s`, 'stalled');
    if (why === 'max') return mk(`${label} step exceeded the ${Math.round(maxMs / 60000)}-minute safety limit`, 'max_duration');
    return null;
  };
  try {
    let res;
    try { res = await postNoTimeout(url, typeof body === 'string' ? body : JSON.stringify(body), ctrl.signal, headers); }
    catch (e) { throw failure() || Object.assign(new Error(`${label} not reachable (${e.message})`), { code: 'conn' }); }
    if (!res.ok) throw Object.assign(new Error(`${label} HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`), { status: res.status });
    const dec = new TextDecoder('utf-8'); let buf = '';
    try {
      for await (const chunk of res.body) {
        last = Date.now(); buf += dec.decode(chunk, { stream: true });
        let i; while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (line) onLine(line); }
      }
      if (buf.trim()) onLine(buf.trim());
    } catch (e) { throw failure() || e; }
    if (failure()) throw failure();
  } finally { clearTimeout(maxTimer); clearInterval(watch); if (signal) signal.removeEventListener('abort', onUserAbort); }
}
// GET JSON with a timeout; HTTP errors carry .status
// base URL without trailing slashes
const trimUrl = (u) => String(u || '').trim().replace(/\/+$/, '');

async function getJson(url, headers = {}, ms = 10000) {
  const r = await fetch(url, { headers, signal: AbortSignal.timeout(ms) });
  const t = await r.text();
  if (!r.ok) { let m = t; try { const j = JSON.parse(t); m = (j.error && (j.error.message || j.error)) || j.message || t; } catch {} throw Object.assign(new Error(`HTTP ${r.status}: ${String(typeof m === 'string' ? m : JSON.stringify(m)).slice(0, 240)}`), { status: r.status }); }
  return JSON.parse(t);
}

// ---------- optional sampling settings (employee / workflow step) ----------
// stored camelCase on the employee; absent / empty = the provider's own default (nothing is sent)
const SAMPLING_RANGES = { temperature: [0, 2], frequencyPenalty: [-2, 2], presencePenalty: [-2, 2] };
const SAMPLING_WIRE = { temperature: 'temperature', frequencyPenalty: 'frequency_penalty', presencePenalty: 'presence_penalty' };
// a valid number in range, undefined for "not set", NaN for an invalid value
function samplingValue(key, v) {
  if (v === undefined || v === null || (typeof v === 'string' && !v.trim())) return undefined;
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v.trim()) : NaN;
  const [lo, hi] = SAMPLING_RANGES[key];
  return Number.isFinite(n) && n >= lo && n <= hi ? n : NaN;
}
// { temperature?, frequency_penalty?, presence_penalty? } in OpenAI wire names, only the valid values that are set
function samplingOf(o) {
  const out = {};
  for (const k of Object.keys(SAMPLING_RANGES)) { const v = samplingValue(k, o && o[k]); if (typeof v === 'number' && !Number.isNaN(v)) out[SAMPLING_WIRE[k]] = v; }
  return out;
}

module.exports = { SAMPLING_RANGES, samplingValue, samplingOf, HOME, childEnv, detectBins, runCli, lastErrLine, STEP_TIMEOUT_MS, OLLAMA_STALL_MS, OLLAMA_MAX_MS,
  parseKeys, keyTail, withKeys, isRateLimit, keyCtx, maskTail, redactKeys, outcomeOf, postNoTimeout, OLLAMA_NUM_CTX, authRequest, streamPost, getJson, trimUrl };
