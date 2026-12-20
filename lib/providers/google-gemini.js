'use strict';
// Google Gemini API adapter (generativelanguage.googleapis.com/v1beta, key as ?key= or x-goog-api-key).
const { authRequest, streamPost, getJson, trimUrl } = require('./util');
const { API_BASE } = require('../imagegen');

const bare = (m) => String(m || '').replace(/^models\//, '');
const FINISH = { STOP: 'stop', MAX_TOKENS: 'length', SAFETY: 'content_filter', PROHIBITED_CONTENT: 'content_filter', BLOCKLIST: 'content_filter', RECITATION: 'content_filter' };
const auth = (conn) => conn.auth || { type: 'query', param: 'key' };

module.exports = {
  id: 'gemini',
  // Gemini employees that hold their own keys (CLI, image generator) list models through the same API; key in a header
  keyConn: () => ({ name: 'Gemini API', baseUrl: API_BASE, auth: { type: 'header', header: 'x-goog-api-key' }, headers: {} }),
  async listModels(conn, key, { methods = ['generateContent'] } = {}) {
    const { url, headers } = authRequest(trimUrl(conn.baseUrl) + '/models?pageSize=1000', auth(conn), key, conn.headers);
    const j = await getJson(url, headers);
    return (j.models || []).filter(m => !m.supportedGenerationMethods || m.supportedGenerationMethods.some(x => methods.includes(x)))
      .map(m => ({ value: bare(m.name), label: m.displayName ? `${m.displayName} (${bare(m.name)})` : bare(m.name) }));
  },
  async chat({ conn, key, model, system, prompt, signal, onDelta, maxMs, stallMs, sampling = {} }) {
    const { url, headers } = authRequest(`${trimUrl(conn.baseUrl)}/models/${encodeURIComponent(bare(model))}:streamGenerateContent?alt=sse`, auth(conn), key, conn.headers);
    let text = '', finish = '';
    await streamPost({ url, headers, signal, maxMs, stallMs, label: conn.name || 'Gemini API',
      // temperature only: penalties are rejected by several Gemini models
      body: { contents: [{ role: 'user', parts: [{ text: prompt }] }], ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
        ...(sampling.temperature !== undefined ? { generationConfig: { temperature: sampling.temperature } } : {}) },
      onLine: (line) => {
        if (!line.startsWith('data:')) return;
        let j; try { j = JSON.parse(line.slice(5).trim()); } catch { return; }
        if (j.error) throw Object.assign(new Error(`Gemini API: ${j.error.message || j.error.status}`), { status: j.error.code });
        const c = (j.candidates || [])[0]; if (!c) { if (j.promptFeedback && j.promptFeedback.blockReason) finish = 'content_filter'; return; }
        for (const p of (c.content && c.content.parts) || []) if (p.text && !p.thought) { text += p.text; onDelta(p.text); }
        if (c.finishReason) finish = FINISH[c.finishReason] || String(c.finishReason).toLowerCase();
      } });
    return { text: text.trim(), finish };
  },
  async ping({ conn, key, model }) {
    const { url, headers } = authRequest(`${trimUrl(conn.baseUrl)}/models/${encodeURIComponent(bare(model))}`, auth(conn), key, conn.headers);
    await getJson(url, headers, 15000);
  },
  // ping only reads the model's metadata (visible to keys that may not run it); this really generates one token
  async verify({ conn, key, model, ms = 25000 }) {
    const { url, headers } = authRequest(`${trimUrl(conn.baseUrl)}/models/${encodeURIComponent(bare(model))}:generateContent`, auth(conn), key, { 'Content-Type': 'application/json', ...conn.headers });
    const r = await fetch(url, { method: 'POST', headers, signal: AbortSignal.timeout(ms),
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'ping' }] }], generationConfig: { maxOutputTokens: 1 } }) });
    const t = await r.text(); if (!r.ok) throw Object.assign(new Error(`HTTP ${r.status}: ${t.slice(0, 240)}`), { status: r.status });
  },
};
