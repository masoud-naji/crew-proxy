'use strict';
// Ollama adapter (also any OpenAI-compatible server set as an employee "Base URL" - the legacy "ollama" employee type).
const { ENV } = require('../config');
const { parseKeys, withKeys, postNoTimeout, OLLAMA_NUM_CTX, OLLAMA_STALL_MS, OLLAMA_MAX_MS } = require('./util');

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
      if (key) throw Object.assign(new Error(`HTTP ${r.status}: ${(await r.text()).slice(0, 240)}`), { status: r.status }); // reachable, but this key was refused
    } catch (e) { if (e.status) throw e; throw ollamaOff(e, base); }
    throw ollamaOff(null, base);
  },
  // No hard 10-minute limit for Ollama. Instead:
  //  - stall timeout (default 120 s): after streaming starts, every chunk resets the timer;
  //    before the first token (Ollama is silent while it reads the prompt) the server is pinged
  //    every 15 s and counts as alive while it answers - only 120 s with no sign of life = stalled.
  //  - max duration (default 45 min): safety cap for the whole step.
  // Errors: code 'stalled' / 'max_duration' (both trigger the fallback to a backup employee).
  // apiKey "k1,k2,..." (e.g. NVIDIA https://integrate.api.nvidia.com/v1): OpenAI /chat/completions with
  // Authorization: Bearer, round-robin over keys, instant retry with the next key on 429.
  async run(o) {
    const keys = parseKeys(o.apiKey);
    return withKeys(keys, o.onDelta, (key, onD) => this.runOnce({ ...o, onDelta: onD, key }), o.log);
  },
  async runOnce({ prompt, model, signal, onDelta, settings, baseUrl, system, timeoutMs, stallMs = OLLAMA_STALL_MS, key, sampling = {} }) {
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
        // sampling (temperature / penalties, only the ones set): top level on /v1, inside "options" on native /api/chat
        if (key) res = await postNoTimeout(base + '/chat/completions', JSON.stringify({ model, stream: true, messages, ...sampling }), ctrl.signal, { Authorization: `Bearer ${key}` });
        else {
          res = await postNoTimeout(root + '/api/chat', JSON.stringify({ model, stream: true, options: { num_ctx: OLLAMA_NUM_CTX, ...sampling }, messages }), ctrl.signal);
          if (res.status === 404 && !/model/i.test(await res.text().catch(() => ''))) {
            res = await postNoTimeout(base + '/chat/completions', JSON.stringify({ model, stream: true, options: { num_ctx: OLLAMA_NUM_CTX }, messages, ...sampling }), ctrl.signal);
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
            // native NDJSON ({"message":{"content":...}}) or OpenAI SSE ("data: {...choices[0].delta.content...}")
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

module.exports = { ollama, ollamaBase, ollamaOff };
