'use strict';
// Real settings routes on loopback. Only the child's outbound model list is mocked.
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

test('gateway settings keep stored and environment keys on their own connections', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-gateways-'));
  const probe = http.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  await new Promise(resolve => probe.close(resolve));
  const env = { ...process.env, PORT: String(port), HOST: '127.0.0.1', DATA_DIR: dir,
    AGENT_WORKDIR: path.join(dir, 'work'), LOCAL_API_KEY: 'local-test', PROVIDER_KEY_SECRET: 'test',
    ADMIN_PASSWORD: 'fixture', FREEAI_API_KEY: 'free-2222', CHEAPER_INFERENCE_API_KEY: 'paid-3333' };
  const boot = `
    global.fetch = async (url, opts) => {
      if (url === 'https://www.freeai.com/api/v1/models' && opts.headers.Authorization === 'Bearer free-2222')
        return Response.json({ data: [{ id: 'auto/chat:free' }] });
      if (url === 'https://api.cheaperinference.com/v1/models?type=text&streaming=true&feature=tool-use' && opts.headers.Authorization === 'Bearer paid-3333')
        return Response.json({ data: [{ id: 'gpt-5.4-mini', supported_endpoints: ['/v1/chat/completions'] }] });
      return Response.json({}, { status: 403 });
    };
    require('./server');
  `;
  const server = spawn(process.execPath, ['-e', boot], { cwd: path.join(__dirname, '..'), env, stdio: 'ignore' });
  t.after(async () => {
    if (server.exitCode === null) { const done = once(server, 'exit'); server.kill(); await done; }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const root = 'http://127.0.0.1:' + port;
  for (let i = 0; ; i++) {
    try { await fetch(root + '/api/health'); break; }
    catch (err) { if (i >= 100 || server.exitCode !== null) throw err; await new Promise(r => setTimeout(r, 50)); }
  }
  const send = async (method, suffix, body, status = 200) => {
    const res = await fetch(root + '/api/providers' + suffix, { method,
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer local-test' }, body: JSON.stringify(body) });
    assert.equal(res.status, status);
    return res.json();
  };
  const other = 'https://example.invalid/v1', auth = { type: 'query' };
  const pv = await send('POST', '', { preset: 'custom', baseUrl: other, auth, apiKey: 'old-1111' });
  for (const preset of ['freeai', 'cheaper-inference']) {
    for (const override of [{ baseUrl: other }, { auth }]) {
      await send('POST', '/models', { preset, ...override }, 400);
      await send('PUT', '/' + pv.id, { preset, ...override }, 400);
    }
  }
  const draft = { id: pv.id, preset: 'freeai', apiKey: pv.apiKey };
  const list = await send('POST', '/models', draft);
  assert.deepEqual(list.models.map(m => m.value), ['auto/chat:free']);
  const free = await send('PUT', '/' + pv.id, { preset: 'freeai' });
  assert.equal(free.baseUrl, 'https://www.freeai.com/api/v1');
  assert.equal(free.auth, undefined);
  assert.equal(free.apiKeyCount, 0);
  assert.equal(free.keyFromEnv, 'FREEAI_API_KEY');
  const saved = await send('PUT', '/' + pv.id, { apiKey: 'typed-4444' });
  const retained = await send('PUT', '/' + pv.id, { preset: 'freeai', apiKey: saved.apiKey });
  assert.equal(retained.apiKey, '••••4444');
  const paid = await send('PUT', '/' + pv.id, { preset: 'cheaper-inference', apiKey: saved.apiKey });
  assert.equal(paid.apiKeyCount, 0);
  assert.equal(paid.keyFromEnv, 'CHEAPER_INFERENCE_API_KEY');
  const models = await send('GET', '/' + pv.id + '/models');
  assert.deepEqual(models.models.map(m => m.value), ['gpt-5.4-mini']);
  await send('PUT', '/' + pv.id, { apiKey: 'typed-5555' });
  const custom = await send('PUT', '/' + pv.id, { preset: 'custom', baseUrl: other, auth });
  assert.equal(custom.apiKeyCount, 0);
  assert.equal(custom.auth.type, 'query');
});
