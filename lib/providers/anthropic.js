'use strict';
// Anthropic Messages API adapter (https://api.anthropic.com/v1, header x-api-key + anthropic-version).
const { authRequest, streamPost, getJson, trimUrl } = require('./util');
const { num } = require('../config');

const VERSION = '2023-06-01';
const MAX_TOKENS = num('ANTHROPIC_MAX_TOKENS', 8192);
const hdrs = (conn, key, extra = {}) => authRequest('http://x', conn.auth || { type: 'header', header: 'x-api-key' }, key, { 'anthropic-version': VERSION, ...conn.headers, ...extra }).headers;
const STOP = { max_tokens: 'length', refusal: 'content_filter', end_turn: 'stop', stop_sequence: 'stop' };

module.exports = {
  id: 'anthropic',
  async listModels(conn, key) {
    const j = await getJson(trimUrl(conn.baseUrl) + '/models?limit=1000', hdrs(conn, key));
    return (j.data || []).map(m => ({ value: m.id, label: m.display_name ? `${m.display_name} (${m.id})` : m.id }));
  },
  async chat({ conn, key, model, system, prompt, signal, onDelta, maxMs, stallMs, sampling = {} }) {
    let text = '', finish = '';
    await streamPost({ url: trimUrl(conn.baseUrl) + '/messages', headers: hdrs(conn, key), signal, maxMs, stallMs, label: conn.name || 'Anthropic',
      // Messages API: temperature 0..1 (higher values are capped), no frequency / presence penalties
      body: { model, max_tokens: MAX_TOKENS, stream: true, ...(system ? { system } : {}), ...(sampling.temperature !== undefined ? { temperature: Math.min(1, sampling.temperature) } : {}),
        messages: [{ role: 'user', content: prompt }] },
      onLine: (line) => {
        if (!line.startsWith('data:')) return;
        let j; try { j = JSON.parse(line.slice(5).trim()); } catch { return; }
        if (j.type === 'error') throw Object.assign(new Error(`Anthropic: ${(j.error && j.error.message) || 'error'}`), { status: j.error && j.error.type === 'rate_limit_error' ? 429 : undefined });
        if (j.type === 'content_block_delta' && j.delta && j.delta.type === 'text_delta') { text += j.delta.text; onDelta(j.delta.text); }
        if (j.type === 'message_delta' && j.delta && j.delta.stop_reason) finish = STOP[j.delta.stop_reason] || j.delta.stop_reason;
      } });
    return { text: text.trim(), finish };
  },
  async ping({ conn, key, model, ms = 25000 }) {
    const r = await fetch(trimUrl(conn.baseUrl) + '/messages', { method: 'POST', headers: hdrs(conn, key, { 'Content-Type': 'application/json' }), signal: AbortSignal.timeout(ms),
      body: JSON.stringify({ model, max_tokens: 1, messages: [{ role: 'user', content: 'ping' }] }) });
    const t = await r.text(); if (!r.ok) throw Object.assign(new Error(`HTTP ${r.status}: ${t.slice(0, 240)}`), { status: r.status });
  },
};
