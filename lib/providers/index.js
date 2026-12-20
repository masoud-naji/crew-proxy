'use strict';
// Provider registry. Every employee type implements { type, label, defaultModel, staticModels, listModels, run };
// "provider" employees use a catalog preset plus an API adapter (openai, ollama, anthropic, gemini).
const util = require('./util');
const { claude, codex, gemini } = require('./cli');
const { ollama, ollamaBase, ollamaOff } = require('./ollama');
const openai = require('./openai-compat');
const anthropic = require('./anthropic');
const googleGemini = require('./google-gemini');
const catalog = require('./catalog');

const { parseKeys, withKeys, OLLAMA_STALL_MS, OLLAMA_MAX_MS } = util;

// Ollama behind the adapter interface (native /api/chat with num_ctx, /api/tags model list)
const ollamaAdapter = {
  id: 'ollama',
  listModels: (conn, key) => ollama.listModels({ settings: {}, baseUrl: conn.baseUrl, apiKey: key }),
  chat: (o) => ollama.runOnce({ prompt: o.prompt, model: o.model, signal: o.signal, onDelta: o.onDelta, settings: {}, baseUrl: o.conn.baseUrl,
    system: o.system, timeoutMs: o.maxMs, stallMs: o.stallMs, key: o.key, sampling: o.sampling }),
  ping: async ({ conn, key, model }) => {
    const names = (await ollama.listModels({ settings: {}, baseUrl: conn.baseUrl, apiKey: key })).map(m => m.value);
    if (model && !names.some(n => n === model || n === model + ':latest')) throw new Error(`model "${model}" is not installed`);
  },
  toolCall: (o) => openai.toolCall({ ...o, conn: { ...o.conn, baseUrl: ollamaBase({}, o.conn.baseUrl) } }),
  verify: (o) => openai.ping({ ...o, conn: { ...o.conn, baseUrl: ollamaBase({}, o.conn.baseUrl) } }), // ping only checks that it is installed
};
const ADAPTERS = { openai, ollama: ollamaAdapter, anthropic, gemini: googleGemini };

// A resolved provider (server -> resolveProvider): { id, name, preset, adapter, baseUrl, auth, apiKey (plain, server only), local, caps }
const adapterOf = (P) => ADAPTERS[P.adapter] || openai;
// "Ollama / OpenAI-compatible" employees carry their own URL and keys
ollama.discovery = ({ settings, baseUrl, apiKey }) => { const keys = parseKeys(apiKey);
  return { adapter: ollamaAdapter, conn: { name: 'Ollama', baseUrl: ollamaBase(settings, baseUrl), auth: { type: 'bearer' }, headers: {} }, keys, local: !keys.length }; };
const connOf = (P) => ({ name: P.name, baseUrl: P.baseUrl, auth: P.auth, headers: P.headers || {} });

const provider = {
  type: 'provider', label: 'Provider (API)', defaultModel: '',
  staticModels: () => [],
  async listModels({ provider: P }) {
    if (!P) throw new Error('Choose a provider first');
    return adapterOf(P).listModels(connOf(P), parseKeys(P.apiKey)[0]);
  },
  discovery: ({ provider: P }) => ({ adapter: adapterOf(P), conn: connOf(P), keys: parseKeys(P.apiKey), local: P.local }),
  // keys "k1,k2,...": round-robin, instant retry with the next key on 429 (util.withKeys)
  async run(o) {
    const P = o.provider; if (!P) throw new Error('Provider connection not found — edit this employee and choose a provider');
    if (!o.model) throw new Error(`${P.name}: no model selected`);
    const ad = adapterOf(P);
    return withKeys(parseKeys(P.apiKey), o.onDelta, (key, onD) => ad.chat({ conn: connOf(P), key, model: o.model, system: o.system, prompt: o.prompt,
      signal: o.signal, onDelta: onD, maxMs: o.timeoutMs || OLLAMA_MAX_MS, stallMs: o.stallMs || OLLAMA_STALL_MS, sampling: o.sampling }), o.log);
  },
};

const CONNECTORS = { claude, codex, gemini, ollama, provider };

module.exports = { ...util, CONNECTORS, ADAPTERS, adapterOf, connOf, ollamaBase, ollamaOff, catalog };
