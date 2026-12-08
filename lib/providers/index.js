'use strict';
// ---------- Provider plugin registry ----------
// Employee types ("connectors") the panel can run — all share one interface:
//   { type, label, defaultModel, staticModels(), listModels(ctx), run(ctx) }
//   run(ctx) gets { prompt, model, cwd, signal, onDelta(text), settings, bins, system, timeoutMs, stallMs, … }
//   and resolves to { text, finish?, images? } or throws (err.code / err.status drive the fallback).
// Types:
//   claude · codex · gemini   installed agent CLIs                          (./cli.js)
//   ollama                    legacy: Ollama or an OpenAI-compatible Base URL (./ollama.js)
//   provider                  a named provider connection from Settings → Providers, made from a catalog preset
//                             (./catalog.js) and run by an API adapter below
// API adapters (one file each): { id, listModels(conn, key), chat({ conn, key, model, system, prompt, … }), ping(), toolCall()? }
//   openai (./openai-compat.js) · ollama (wraps ./ollama.js) · anthropic (./anthropic.js) · gemini (./google-gemini.js)
// To add a provider: add a preset to catalog.js (an existing adapter), or a new adapter file + ADAPTERS entry.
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
    system: o.system, timeoutMs: o.maxMs, stallMs: o.stallMs, key: o.key }),
  ping: async ({ conn, key, model }) => {
    const names = (await ollama.listModels({ settings: {}, baseUrl: conn.baseUrl, apiKey: key })).map(m => m.value);
    if (model && !names.some(n => n === model || n === model + ':latest')) throw new Error(`model "${model}" is not installed`);
  },
  toolCall: (o) => openai.toolCall({ ...o, conn: { ...o.conn, baseUrl: ollamaBase({}, o.conn.baseUrl) } }),
};
const ADAPTERS = { openai, ollama: ollamaAdapter, anthropic, gemini: googleGemini };

// A resolved provider (server → resolveProvider): { id, name, preset, adapter, baseUrl, auth, apiKey (plain, server only), local, caps }
const adapterOf = (P) => ADAPTERS[P.adapter] || openai;
const connOf = (P) => ({ name: P.name, baseUrl: P.baseUrl, auth: P.auth, headers: P.headers || {} });

const provider = {
  type: 'provider', label: 'Provider (API)', defaultModel: '',
  staticModels: () => [],
  async listModels({ provider: P }) {
    if (!P) throw new Error('Choose a provider first');
    return adapterOf(P).listModels(connOf(P), parseKeys(P.apiKey)[0]);
  },
  // keys "k1,k2,…": round-robin, instant retry with the next key on 429 (util.withKeys)
  async run(o) {
    const P = o.provider; if (!P) throw new Error('Provider connection not found — edit this employee and choose a provider');
    if (!o.model) throw new Error(`${P.name}: no model selected`);
    const ad = adapterOf(P);
    return withKeys(parseKeys(P.apiKey), o.onDelta, (key, onD) => ad.chat({ conn: connOf(P), key, model: o.model, system: o.system, prompt: o.prompt,
      signal: o.signal, onDelta: onD, maxMs: o.timeoutMs || OLLAMA_MAX_MS, stallMs: o.stallMs || OLLAMA_STALL_MS }), o.log);
  },
};

const CONNECTORS = { claude, codex, gemini, ollama, provider };

module.exports = { ...util, CONNECTORS, ADAPTERS, adapterOf, connOf, ollamaBase, ollamaOff, catalog };
