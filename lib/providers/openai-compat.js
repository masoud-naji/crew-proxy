'use strict';
// OpenAI-compatible adapter: OpenAI, OpenRouter, Groq, NVIDIA NIM, Together, Mistral, DeepSeek, LM Studio, vLLM,
// llama.cpp server and any other /v1/chat/completions endpoint. Auth style comes from the provider (catalog preset).
const { authRequest, streamPost, getJson, postNoTimeout, trimUrl } = require('./util');


module.exports = {
  id: 'openai',
  async listModels(conn, key, { path = '/models', filter } = {}) {
    const { url, headers } = authRequest(trimUrl(conn.baseUrl) + path, conn.auth, key, conn.headers);
    const j = await getJson(url, headers);
    const list = Array.isArray(j) ? j : (j.data || j.models || []);
    const models = filter ? list.filter(filter) : list;
    return models.map(m => (typeof m === 'string' ? m : m.id || m.name)).filter(Boolean).sort().map(id => ({ value: id, label: id }));
  },
  // { text, finish } - finish: stop | length | content_filter | ...
  async chat({ conn, key, model, system, prompt, signal, onDelta, maxMs, stallMs, sampling = {} }) {
    const { url, headers } = authRequest(trimUrl(conn.baseUrl) + '/chat/completions', conn.auth, key, conn.headers);
    const messages = [...(system ? [{ role: 'system', content: system }] : []), { role: 'user', content: prompt }];
    let text = '', finish = '';
    await streamPost({ url, headers, signal, maxMs, stallMs, label: conn.name || 'API', body: { model, stream: true, messages, ...sampling },
      onLine: (line) => {
        if (!line.startsWith('data:')) return; // SSE comments / keep-alives
        const data = line.slice(5).trim(); if (data === '[DONE]') return;
        let j; try { j = JSON.parse(data); } catch { return; }
        if (j.error) throw Object.assign(new Error(`${conn.name || 'API'}: ${j.error.message || JSON.stringify(j.error)}`), { status: j.error.code });
        const c = j.choices && j.choices[0]; if (!c) return;
        const d = c.delta && c.delta.content; if (d) { text += d; onDelta(d); }
        if (c.finish_reason) finish = String(c.finish_reason);
      } });
    return { text: text.trim(), finish };
  },
  // 1-token request: checks URL, key, model and quota
  async ping({ conn, key, model, ms = 25000 }) {
    const { url, headers } = authRequest(trimUrl(conn.baseUrl) + '/chat/completions', conn.auth, key, { 'Content-Type': 'application/json', ...conn.headers });
    const post = async (limit) => { const r = await fetch(url, { method: 'POST', headers, signal: AbortSignal.timeout(ms),
      body: JSON.stringify({ model, messages: [{ role: 'user', content: 'ping' }], ...limit, stream: false }) }); return { r, t: await r.text() }; };
    let { r, t } = await post({ max_tokens: 1 });
    if (r.status === 400 && /max_completion_tokens/.test(t)) ({ r, t } = await post({ max_completion_tokens: 16 })); // models that refuse max_tokens
    if (!r.ok) throw Object.assign(new Error(`HTTP ${r.status}: ${t.slice(0, 240)}`), { status: r.status });
  },
  // native function calling (Continue tool step)
  async toolCall({ conn, key, body, signal }) {
    const { url, headers } = authRequest(trimUrl(conn.baseUrl) + '/chat/completions', conn.auth, key, conn.headers);
    const r = await postNoTimeout(url, JSON.stringify(body), signal, headers);
    const t = await r.text(); if (!r.ok) throw Object.assign(new Error(`HTTP ${r.status}: ${t.slice(0, 300)}`), { status: r.status });
    let j; try { j = JSON.parse(t); } catch { throw new Error('invalid JSON from ' + (conn.name || conn.baseUrl)); }
    const ch = (j.choices || [])[0] || {}; return { msg: ch.message || {}, finish: ch.finish_reason || '' };
  },
};
