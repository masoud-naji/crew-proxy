'use strict';
// Google Gemini API adapter (generativelanguage.googleapis.com/v1beta, key as ?key= or x-goog-api-key).
const { authRequest, streamPost, getJson } = require('./util');

const trim = (u) => String(u || '').trim().replace(/\/+$/, '');
const bare = (m) => String(m || '').replace(/^models\//, '');
const FINISH = { STOP: 'stop', MAX_TOKENS: 'length', SAFETY: 'content_filter', PROHIBITED_CONTENT: 'content_filter', BLOCKLIST: 'content_filter', RECITATION: 'content_filter' };
const auth = (conn) => conn.auth || { type: 'query', param: 'key' };

module.exports = {
  id: 'gemini',
  async listModels(conn, key) {
    const { url, headers } = authRequest(trim(conn.baseUrl) + '/models?pageSize=1000', auth(conn), key, conn.headers);
    const j = await getJson(url, headers);
    return (j.models || []).filter(m => !m.supportedGenerationMethods || m.supportedGenerationMethods.includes('generateContent'))
      .map(m => ({ value: bare(m.name), label: m.displayName ? `${m.displayName} (${bare(m.name)})` : bare(m.name) }));
  },
  async chat({ conn, key, model, system, prompt, signal, onDelta, maxMs, stallMs }) {
    const { url, headers } = authRequest(`${trim(conn.baseUrl)}/models/${encodeURIComponent(bare(model))}:streamGenerateContent?alt=sse`, auth(conn), key, conn.headers);
    let text = '', finish = '';
    await streamPost({ url, headers, signal, maxMs, stallMs, label: conn.name || 'Gemini API',
      body: { contents: [{ role: 'user', parts: [{ text: prompt }] }], ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}) },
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
    const { url, headers } = authRequest(`${trim(conn.baseUrl)}/models/${encodeURIComponent(bare(model))}`, auth(conn), key, conn.headers);
    await getJson(url, headers, 15000);
  },
};
