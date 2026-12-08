'use strict';
// Built-in provider presets. A "provider" (Settings → Providers) is a named connection made from a preset:
// base URL + key (+ optional auth override). Employees of type "provider" pick one provider and one of its models.
//   group:  free   = local servers or free tiers        paid = paid cloud APIs
//   local:  true   = runs on your own machine / LAN (used for Settings → "Allow fallback to local models")
//   adapter: openai | ollama | anthropic | gemini   (lib/providers/<adapter>.js)
//   auth:   { type: 'bearer' }  |  { type: 'header', header }  |  { type: 'query', param }  |  { type: 'none' }
//   envKey: .env variable used when the provider has no key of its own
//   caps:   tools (native function calling), vision, stream, modelsEndpoint (path used by listModels)
const BEARER = { type: 'bearer' }, NONE = { type: 'none' };
const OAI_CAPS = { tools: true, vision: false, stream: true, modelsEndpoint: '/models' };

const PRESETS = [
  // ---- Free / Local ----
  { id: 'ollama', label: 'Ollama', group: 'free', local: true, adapter: 'ollama', baseUrl: 'http://localhost:11434/v1', auth: NONE, needsKey: false,
    caps: { tools: true, vision: true, stream: true, modelsEndpoint: '/api/tags' }, keyUrl: 'https://ollama.com/download' },
  { id: 'lmstudio', label: 'LM Studio', group: 'free', local: true, adapter: 'openai', baseUrl: 'http://localhost:1234/v1', auth: NONE, needsKey: false, caps: OAI_CAPS, keyUrl: 'https://lmstudio.ai' },
  { id: 'vllm', label: 'vLLM', group: 'free', local: true, adapter: 'openai', baseUrl: 'http://localhost:8000/v1', auth: BEARER, needsKey: false, caps: OAI_CAPS, keyUrl: 'https://docs.vllm.ai' },
  { id: 'llamacpp', label: 'llama.cpp server', group: 'free', local: true, adapter: 'openai', baseUrl: 'http://localhost:8080/v1', auth: BEARER, needsKey: false,
    caps: { ...OAI_CAPS, tools: false }, keyUrl: 'https://github.com/ggml-org/llama.cpp' },
  { id: 'groq', label: 'Groq', group: 'free', adapter: 'openai', baseUrl: 'https://api.groq.com/openai/v1', auth: BEARER, needsKey: true, envKey: 'GROQ_API_KEY', caps: OAI_CAPS, keyUrl: 'https://console.groq.com/keys' },
  { id: 'google-gemini', label: 'Google Gemini API', group: 'free', adapter: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', auth: { type: 'query', param: 'key' },
    needsKey: true, envKey: 'GEMINI_API_KEYS', caps: { tools: false, vision: true, stream: true, modelsEndpoint: '/models' }, keyUrl: 'https://aistudio.google.com/apikey' },
  // ---- Cloud / Paid ----
  { id: 'openai', label: 'OpenAI', group: 'paid', adapter: 'openai', baseUrl: 'https://api.openai.com/v1', auth: BEARER, needsKey: true, envKey: 'OPENAI_PROVIDER_KEY',
    caps: { ...OAI_CAPS, vision: true }, keyUrl: 'https://platform.openai.com/api-keys' },
  { id: 'anthropic', label: 'Anthropic API', group: 'paid', adapter: 'anthropic', baseUrl: 'https://api.anthropic.com/v1', auth: { type: 'header', header: 'x-api-key' },
    needsKey: true, envKey: 'ANTHROPIC_PROVIDER_KEY', caps: { tools: false, vision: true, stream: true, modelsEndpoint: '/models' }, keyUrl: 'https://console.anthropic.com/settings/keys' },
  { id: 'openrouter', label: 'OpenRouter', group: 'paid', adapter: 'openai', baseUrl: 'https://openrouter.ai/api/v1', auth: BEARER, needsKey: true, envKey: 'OPENROUTER_API_KEY',
    caps: { ...OAI_CAPS, vision: true }, keyUrl: 'https://openrouter.ai/keys' },
  { id: 'nvidia', label: 'NVIDIA NIM', group: 'paid', adapter: 'openai', baseUrl: 'https://integrate.api.nvidia.com/v1', auth: BEARER, needsKey: true, envKey: 'NVIDIA_API_KEY',
    caps: OAI_CAPS, keyUrl: 'https://build.nvidia.com' },
  { id: 'together', label: 'Together AI', group: 'paid', adapter: 'openai', baseUrl: 'https://api.together.xyz/v1', auth: BEARER, needsKey: true, envKey: 'TOGETHER_API_KEY', caps: OAI_CAPS, keyUrl: 'https://api.together.ai/settings/api-keys' },
  { id: 'mistral', label: 'Mistral', group: 'paid', adapter: 'openai', baseUrl: 'https://api.mistral.ai/v1', auth: BEARER, needsKey: true, envKey: 'MISTRAL_API_KEY', caps: OAI_CAPS, keyUrl: 'https://console.mistral.ai/api-keys' },
  { id: 'deepseek', label: 'DeepSeek', group: 'paid', adapter: 'openai', baseUrl: 'https://api.deepseek.com/v1', auth: BEARER, needsKey: true, envKey: 'DEEPSEEK_API_KEY', caps: OAI_CAPS, keyUrl: 'https://platform.deepseek.com/api_keys' },
  { id: 'custom', label: 'Custom OpenAI-compatible', group: 'paid', adapter: 'openai', baseUrl: '', auth: BEARER, needsKey: false, caps: OAI_CAPS },
];
const byId = new Map(PRESETS.map(p => [p.id, p]));
const preset = (id) => byId.get(id) || byId.get('custom');

// preset.listModels(conn, key) → [{ value, label }] — the UI calls it (through /api/providers/…/models) once a URL / key is entered
for (const p of PRESETS) p.listModels = (conn, key) => require('./index').ADAPTERS[p.adapter].listModels({ ...conn, auth: conn.auth || p.auth }, key);

// catalog without functions, for the browser
const publicCatalog = () => PRESETS.map(({ listModels, ...p }) => p);

module.exports = { PRESETS, preset, publicCatalog };
