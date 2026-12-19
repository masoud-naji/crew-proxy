'use strict';
// Model discovery: per-key lists, cache, visible vs verified access, key secrecy. Unit tests on lib/providers/discovery.js
// plus the real server.js against a mock provider (temp DATA_DIR, ephemeral ports, no real provider is contacted).
// Run: node --test test/*.test.js
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { createDiscovery, classify } = require('../lib/providers/discovery');

const ROOT = path.join(__dirname, '..');
const base = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-models-'));
const K1 = 'sk-first-key-000000001111', K2 = 'sk-second-key-00000002222', BAD = 'sk-broken-key-0000003333';
const httpErr = (status, message) => Object.assign(new Error(message || `HTTP ${status}`), { status });
let fileN = 0;

// ---------- unit ----------
function rig(lists, opts = {}) {
  const calls = { list: [], run: [] }; let clock = 1e12;
  const file = opts.file || path.join(base, `cache-${++fileN}.json`);
  const adapter = { id: 'fake',
    async listModels(conn, key) { calls.list.push(key); const l = lists[key]; if (l instanceof Error) throw l; return l.map(v => ({ value: v, label: v })); },
    async ping({ key, model, ms }) { calls.ms = ms; calls.run.push([key, model]); const e = opts.run && opts.run(key, model); if (e) throw e; } };
  const spec = { adapter, conn: { baseUrl: 'http://x/v1' }, keys: Object.keys(lists), ...(opts.spec || {}) };
  const make = () => createDiscovery({ file, secret: 's', ttlMs: 1000e3, now: () => clock });
  return { d: make(), make, spec, calls, file, tick: (ms) => { clock += ms; } };
}

test('each key is asked; models are merged with the slots that see them', async () => {
  const r = await (({ d, spec }) => d.discover(spec))(rig({ [K1]: ['a', 'b'], [K2]: ['b', 'c'] }));
  assert.deepStrictEqual(r.models.map(m => [m.value, m.visible]), [['a', [1]], ['b', [1, 2]], ['c', [2]]]);
  assert.deepStrictEqual(r.access, {}, 'a listed model is not reported as verified');
});

test('cache: no second request until it expires, refresh always asks, and it survives a restart', async () => {
  const x = rig({ [K1]: ['a'] });
  await x.d.discover(x.spec); await x.d.discover(x.spec); assert.strictEqual(x.calls.list.length, 1);
  await x.make().discover(x.spec); assert.strictEqual(x.calls.list.length, 1, 'read back from disk');
  await x.d.discover(x.spec, { refresh: true }); assert.strictEqual(x.calls.list.length, 2);
  x.tick(1001e3); await x.d.discover(x.spec); assert.strictEqual(x.calls.list.length, 3);
  await Promise.all([1, 2, 3].map(() => x.d.discover(x.spec, { refresh: true }))); assert.strictEqual(x.calls.list.length, 4, 'parallel refreshes share one request');
});

test('cache is separate per URL, and adding a key only asks the new key', async () => {
  const lists = { [K1]: ['a'], [K2]: ['b'] }, x = rig(lists);
  await x.d.discover({ ...x.spec, keys: [K1] }); await x.d.discover(x.spec); assert.deepStrictEqual(x.calls.list, [K1, K2]);
  await x.d.discover({ ...x.spec, conn: { baseUrl: 'http://y/v1' } }); assert.strictEqual(x.calls.list.length, 4);
});

test('a failing key keeps its old list (stale), does not hide the others, and is not retried at once', async () => {
  const lists = { [K1]: ['a'], [K2]: ['b'] }, x = rig(lists);
  await x.d.discover(x.spec); lists[K2] = httpErr(401, `HTTP 401: bad key ${K2}`);
  const r = await x.d.discover(x.spec, { refresh: true });
  assert.deepStrictEqual(r.models.map(m => m.value), ['a', 'b']); assert.strictEqual(r.error, undefined);
  assert.strictEqual(r.keys[1].ok, false); assert.strictEqual(r.keys[1].stale, true);
  assert.ok(!JSON.stringify(r).includes(K2), 'an echoed key is redacted');
  const n = x.calls.list.length; await x.d.discover(x.spec); assert.strictEqual(x.calls.list.length, n);
  lists[K1] = httpErr(500); assert.ok((await x.d.discover(x.spec, { refresh: true })).error, 'every key failing is an error');
});

test('verify: ok / denied are stored per key; rate limits and outages prove nothing', async () => {
  let e2 = httpErr(403); const x = rig({ [K1]: ['a'], [K2]: ['a'] }, { run: (k) => (k === K2 ? e2 : null) });
  let v = await x.d.verify(x.spec, 'a');
  assert.deepStrictEqual(v.results.map(r => r.status), ['ok', 'denied']); assert.ok(x.calls.ms >= 120e3, 'slow, overloaded models get time to answer');
  assert.deepStrictEqual([v.access.a.ok, v.access.a.denied], [[1], [2]]);
  e2 = httpErr(429); v = await x.d.verify(x.spec, 'a'); assert.strictEqual(v.results[1].status, 'rate_limited'); assert.deepStrictEqual(v.access.a.denied, [2]);
  const again = await x.make().discover(x.spec); assert.deepStrictEqual(again.access.a.ok, [1], 'persisted');
  const swapped = await x.d.discover({ ...x.spec, keys: [K2, K1] }); assert.deepStrictEqual(swapped.access.a.ok, [2], 'access follows the key, not the slot');
  assert.deepStrictEqual([404, 400, 500].map(s => classify(httpErr(s))), ['denied', 'error', 'error']);
  assert.strictEqual(classify(httpErr(400, 'API key not valid')), 'denied');
});

test('the cache file holds no keys, tails or URLs; a damaged file is ignored', async () => {
  const x = rig({ [K1]: ['a'] }); await x.d.discover(x.spec); await x.d.verify(x.spec, 'a');
  const raw = fs.readFileSync(x.file, 'utf8');
  for (const s of [K1, K1.slice(-4), 'http://x']) assert.ok(!raw.includes(s), s);
  assert.strictEqual(fs.statSync(x.file).mode & 0o777, 0o600);
  fs.writeFileSync(x.file, '{broken'); assert.strictEqual((await x.make().discover(x.spec)).models.length, 1);
});

// ---------- the real server ----------
const API = 'models-key', hits = { list: [], run: [] };
let srv, mock, port, M, log = '', extra = [];
const G1 = 'AIza-gemini-key-00004444';
const mockProvider = () => http.createServer((req, res) => {
  let body = ''; req.on('data', d => (body += d)); req.on('end', () => {
    const json = (c, o) => { res.writeHead(c, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
    const u = new URL(req.url, 'http://x'), key = req.headers['x-goog-api-key'] || u.searchParams.get('key') || String(req.headers.authorization || '').replace('Bearer ', '');
    if (req.method === 'GET' && u.pathname.endsWith('/models')) {
      hits.list.push({ key, url: req.url });
      if (key === BAD) return json(401, { error: { message: `Incorrect API key provided: ${BAD}` } });
      if (u.pathname.startsWith('/gem')) return json(200, { models: [
        { name: 'models/mock-text-9', displayName: 'Mock Text 9', supportedGenerationMethods: ['generateContent'] }, { name: 'models/mock-image-9', supportedGenerationMethods: ['generateContent'] },
        { name: 'models/mock-embed', supportedGenerationMethods: ['embedContent'] }] });
      return json(200, { data: [{ id: 'shared' }, { id: key === K2 ? 'only-two' : 'only-one' }, ...extra.map(id => ({ id }))] });
    }
    if (req.method === 'POST') {
      const j = JSON.parse(body); hits.run.push({ key, model: j.model, url: req.url, body: j });
      if (key === K2) return json(403, { error: { message: `no access for ${K2}` } });
      if (j.model === 'new-style' && j.max_tokens) return json(400, { error: { message: "Use 'max_completion_tokens' instead" } });
      if (j.stream) { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); return res.end('data: {"choices":[{"delta":{"content":"hi"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'); }
      return json(200, { choices: [{ message: { content: 'x' } }], candidates: [] });
    }
    json(404, {});
  });
});
const raw = async (method, p, b, headers = {}) => { const r = await fetch(`http://127.0.0.1:${port}${p}`, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${API}`, ...headers }, body: b ? JSON.stringify(b) : undefined });
  const t = await r.text(); for (const k of [K1, K2, BAD, G1]) assert.ok(!t.includes(k), `${method} ${p} leaked a key`); return { status: r.status, j: JSON.parse(t) }; };
const api = async (...a) => { const r = await raw(...a); assert.strictEqual(r.status, 200, JSON.stringify(r.j)); return r.j; };
const freePort = () => new Promise(r => { const s = http.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });

test.before(async () => {
  mock = mockProvider(); await new Promise(r => mock.listen(0, '127.0.0.1', r)); M = `http://127.0.0.1:${mock.address().port}`; port = await freePort();
  const env = { ...process.env, DATA_DIR: path.join(base, 'data'), AGENT_WORKDIR: path.join(base, 'work'), PORT: String(port), HOST: '127.0.0.1', LOCAL_API_KEY: API, PROVIDER_KEY_SECRET: 'test-secret',
    OLLAMA_BASE_URL: M + '/v1', GEMINI_API_BASE: M + '/gem', GEMINI_API_KEYS: '', GEMINI_API_KEY: '', NOTION_PROJECT_URL: M + '/no-notion', N8N_WEBHOOK_URL: '', REQUEST_LOG_FILE: path.join(base, 'requests.log') };
  srv = spawn(process.execPath, [path.join(ROOT, 'server.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  srv.stdout.on('data', d => (log += d)); srv.stderr.on('data', d => (log += d));
  for (let i = 0; ; i++) { try { await fetch(`http://127.0.0.1:${port}/api/health`); break; } catch { if (i > 100) throw new Error('server did not start ' + log); await new Promise(r => setTimeout(r, 100)); } }
});
test.after(async () => { if (srv) await new Promise(r => { srv.once('exit', r); srv.kill(); }); if (mock) mock.close(); fs.rmSync(base, { recursive: true, force: true }); });

let pv, emp;
test('provider employee: cached list over all stored keys, refresh finds new models, saved selection untouched', async () => {
  pv = await api('POST', '/api/providers', { preset: 'custom', name: 'mock', baseUrl: M + '/v1', apiKey: [K1, K2, BAD].join(',') });
  emp = await api('POST', '/api/employees', { type: 'provider', name: 'P', providerId: pv.id, model: 'my-own-model' });
  const q = `/api/models?type=provider&provider=${pv.id}`;
  const a = await api('GET', q);
  assert.deepStrictEqual(a.models.map(m => [m.value, m.visible]), [['only-one', [1]], ['shared', [1, 2]], ['only-two', [2]]]);
  assert.strictEqual(a.keys[2].ok, false); assert.deepStrictEqual(a.access, {});
  const n = hits.list.length; extra = ['brand-new'];
  assert.ok(!(await api('GET', q)).models.some(m => m.value === 'brand-new')); assert.strictEqual(hits.list.length, n, 'served from the cache');
  assert.ok((await api('GET', q + '&refresh=1')).models.some(m => m.value === 'brand-new')); assert.strictEqual(hits.list.length, n + 3);
  assert.strictEqual((await api('GET', '/api/state')).employees.find(e => e.id === emp.id).model, 'my-own-model');
});

test('verify access: one real request per key, refused keys are told apart from listed ones', async () => {
  const v = await api('POST', '/api/models/verify', { type: 'provider', provider: pv.id, model: 'shared' });
  assert.deepStrictEqual(v.results.map(r => r.status), ['ok', 'denied', 'ok']);
  const a = await api('GET', `/api/models?type=provider&provider=${pv.id}`);
  assert.deepStrictEqual([a.access.shared.ok, a.access.shared.denied], [[1, 3], [2]]);
  const w = await api('POST', '/api/models/verify', { type: 'provider', provider: pv.id, model: 'new-style' }); assert.strictEqual(w.results[0].status, 'ok');
});

test('a normal run records access without an extra request', async () => {
  const one = await api('POST', '/api/providers', { preset: 'custom', name: 'one', baseUrl: M + '/v1', apiKey: K1 });
  const e = await api('POST', '/api/employees', { type: 'provider', name: 'Runner', providerId: one.id, model: 'only-one' });
  const n = hits.run.length;
  await api('POST', '/api/run', { mode: 'single', employee: e.id, input: 'hello', projectId: (await api('GET', '/api/state')).projects.active });
  const url = `/api/models?type=provider&provider=${one.id}`;
  for (let i = 0; i < 100 && !(await api('GET', url)).access['only-one']; i++) await new Promise(r => setTimeout(r, 50));
  assert.strictEqual(hits.run.filter((h, i) => i >= n && h.model === 'only-one').length, 1);
  assert.deepStrictEqual((await api('GET', url)).access['only-one'].ok, [1]);
});

test('Gemini employees: discovered models join the built-in ones, filtered per type, key never in the URL', async () => {
  const g = await api('POST', '/api/employees', { type: 'gemini', name: 'G', model: 'auto', apiKey: G1 });
  const a = await api('GET', `/api/models?type=gemini&emp=${g.id}`), vals = a.models.map(m => m.value);
  assert.strictEqual(vals[0], 'auto'); assert.ok(a.models[0].alias); assert.ok(vals.includes('mock-text-9')); assert.ok(!vals.includes('mock-embed'));
  const img = await api('GET', '/api/models?type=gemini-image', null, { 'X-Provider-Key': encodeURIComponent(G1) });
  assert.ok(img.models.some(m => m.value === 'mock-image-9')); assert.ok(!img.models.some(m => m.value === 'mock-text-9')); assert.strictEqual(img.discovery.canVerify, false);
  assert.ok(hits.list.filter(h => h.url.startsWith('/gem')).every(h => !h.url.includes(G1)));
  const n = hits.run.length;
  assert.strictEqual((await raw('POST', '/api/models/verify', { type: 'gemini-image', model: 'mock-image-9' }, { 'X-Provider-Key': G1 })).status, 400);
  assert.strictEqual((await raw('POST', '/api/models/verify', { type: 'gemini', emp: g.id, model: 'auto' })).status, 400); assert.strictEqual(hits.run.length, n);
  const v = await api('POST', '/api/models/verify', { type: 'gemini', emp: g.id, model: 'mock-text-9' });
  assert.strictEqual(v.results[0].status, 'ok'); assert.match(hits.run.at(-1).url, /:generateContent$/, 'a real generation, not a metadata read');
});

test('types without a model list keep their built-in entries and offer no refresh', async () => {
  const n = hits.list.length;
  for (const ty of ['claude', 'codex', 'gemini', 'gemini-image']) {
    const r = await api('GET', `/api/models?type=${ty}&refresh=1`); assert.ok(r.models.length, ty); assert.strictEqual(r.discovery.supported, false, ty);
  }
  assert.strictEqual(hits.list.length, n);
});

test('nothing on disk or in the logs carries a plain key; the routes need a login', async () => {
  const files = [path.join(base, 'requests.log'), path.join(base, 'data', 'model-cache.json')];
  for (const t of [log, ...files.map(f => fs.readFileSync(f, 'utf8'))]) for (const k of [K1, K2, BAD, G1]) assert.ok(!t.includes(k));
  assert.strictEqual((await fetch(`http://127.0.0.1:${port}/api/models?type=claude`)).status, 401);
  assert.strictEqual((await fetch(`http://127.0.0.1:${port}/api/models/verify`, { method: 'POST' })).status, 401);
});
