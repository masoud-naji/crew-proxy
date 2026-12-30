'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const https = require('node:https');
const { Readable } = require('node:stream');
const { CONNECTORS, catalog } = require('../lib/providers');

const keys = { CHEAPER_INFERENCE_API_KEY: 'test-one', FREEAI_API_KEY: 'test-two', OPENAI_PROVIDER_KEY: 'other' };
const cases = [
  { id: 'cheaper-inference', group: 'paid', base: 'https://api.cheaperinference.com/v1', key: 'test-one',
    list: '/models?type=text&streaming=true&feature=tool-use', model: 'gpt-5.4-mini',
    data: [{ id: 'gpt-5.4-mini', supported_endpoints: ['/v1/responses', '/v1/chat/completions'] },
      { id: 'other', supported_endpoints: ['/v1/responses'] }, { id: 'unknown' }], expected: ['gpt-5.4-mini'] },
  { id: 'freeai', group: 'free', base: 'https://www.freeai.com/api/v1', key: 'test-two',
    list: '/models', model: 'auto/coding:free',
    data: [{ id: 'auto/reasoning:free' }, { id: 'direct-model' }, { id: 'auto/coding:free' }, { id: 'auto/chat:free' }],
    expected: ['auto/chat:free', 'auto/coding:free', 'auto/reasoning:free'] },
];

for (const c of cases) test(c.id + ' discovers compatible models and streams the selected ID using its own key', async t => {
  const p = catalog.publicCatalog().find(x => x.id === c.id);
  assert.equal(p.group, c.group);
  assert.equal(p.needsKey, true);
  const provider = { ...p, apiKey: keys[p.envKey] };
  const spec = CONNECTORS.provider.discovery({ provider });
  assert.equal(spec.adapter.id, c.id);
  assert.deepEqual(spec.keys, [c.key]);
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    assert.equal(url, c.base + c.list);
    assert.equal(opts.headers.Authorization, 'Bearer ' + c.key);
    return Response.json({ data: c.data });
  });
  const models = await spec.adapter.listModels(spec.conn, spec.keys[0]);
  assert.deepEqual(models.map(m => m.value), c.expected);

  t.mock.method(https, 'request', (url, opts, respond) => {
    assert.equal(url.href, c.base + '/chat/completions');
    assert.equal(opts.method, 'POST');
    assert.equal(opts.headers.Authorization, 'Bearer ' + c.key);
    return { on() {}, end(body) {
      assert.deepEqual(JSON.parse(body), { model: c.model, stream: true, messages: [{ role: 'user', content: 'hi' }] });
      const stream = Readable.from([Buffer.from('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')]);
      respond(Object.assign(stream, { statusCode: 200 }));
    } };
  });
  const chunks = [];
  const result = await CONNECTORS.provider.run({ provider, model: c.model, prompt: 'hi', onDelta: d => chunks.push(d) });
  assert.deepEqual(chunks, ['ok']);
  assert.deepEqual(result, { text: 'ok', finish: 'stop' });
});

for (const c of cases) test(c.id + ' rejects missing credentials and connection overrides before any request', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => assert.fail('unexpected fetch'));
  const request = t.mock.method(https, 'request', () => assert.fail('unexpected HTTPS request'));
  const provider = catalog.preset(c.id);
  const { adapter, conn } = CONNECTORS.provider.discovery({ provider });
  for (const [key, target] of [[undefined, conn], ['  ', conn], [c.key, { ...conn, baseUrl: 'https://example.invalid/v1' }],
    [c.key, { ...conn, auth: { type: 'query' } }]]) {
    const error = key?.trim() ? /endpoint/ : /API key/;
    await assert.rejects(adapter.listModels(target, key), error);
    for (const method of ['chat', 'ping', 'toolCall']) {
      await assert.rejects(adapter[method]({ conn: target, key, model: c.model, prompt: 'hi', body: {} }), error);
    }
  }
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(request.mock.callCount(), 0);
});

test('custom connections keep unfiltered discovery and no default key', async t => {
  const p = catalog.preset('custom');
  assert.equal(p.envKey, undefined);
  assert.equal(catalog.PRESETS[0].id, 'ollama');
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    assert.equal(url, 'https://example.invalid/v1/models');
    assert.equal(opts.headers.Authorization, undefined);
    return Response.json({ data: ['any-model'] });
  });
  assert.deepEqual(await p.listModels({ baseUrl: 'https://example.invalid/v1' }), [{ value: 'any-model', label: 'any-model' }]);
});
