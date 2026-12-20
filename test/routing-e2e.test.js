'use strict';
// End-to-end regression tests for user-controlled routing (audit findings #1-13, #17, #21-24): the real server.js
// against a mock backend that stands in for any API model (Ollama-style /api/chat text, OpenAI-compatible
// /v1/chat/completions with native function calling, a second "provider" endpoint), this test acting as the editor
// (Continue) and a webhook receiver. Isolated: temp DATA_DIR / AGENT_WORKDIR / request log, ephemeral ports. The
// seeded starter employees are deleted first, so no agent CLI (paid subscription) can ever be reached.
// Run: node --test test/*.test.js
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const base = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-route-'));
const KEY = 'route-key';
const seen = { calls: [], hooks: [] };
let srv = null, mock = null, port = 0, log = '', env = null, M = '';
let callN = 0;
const E = {}; // employees by short name

const textOut = (model) => `OUTPUT FROM ${model}: the step is finished`;
function mockBackend() {
  return http.createServer((req, res) => {
    let body = ''; req.on('data', d => (body += d)); req.on('end', () => {
      const json = (code, o) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
      if (req.method === 'POST' && req.url === '/hook') { seen.hooks.push(JSON.parse(body)); return json(200, {}); }
      if (req.method === 'GET') return json(404, {});
      const j = JSON.parse(body || '{}'), model = j.model;
      if (req.url === '/api/chat') { // Ollama-style text (also the JSON tool answer of an employee without native tool calling)
        const prompt = j.messages.map(m => m.content).join('\n');
        seen.calls.push({ kind: 'text', model, prompt, options: j.options, temperature: j.temperature });
        if (model === 'quota') return json(429, { error: 'rate limit reached' });
        let out = textOut(model);
        if (model === 'mgr') out = '{"action":"finish","final":"MGR-FINAL: the plan is ready"}';
        if (model === 'json-tools') out = prompt.includes('[tool result for') ? '{"content":"JSON-DONE: applied","tool_calls":[]}'
          : '{"content":"","tool_calls":[{"name":"run_terminal_command","arguments":{"command":"ls"}}]}';
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
        res.write(JSON.stringify({ message: { content: out } }) + '\n'); return res.end(JSON.stringify({ done: true, done_reason: 'stop' }) + '\n');
      }
      if (/\/(v1|pv1)\/chat\/completions$/.test(req.url)) {
        if (j.stream) { // provider text step (SSE)
          const prompt = j.messages.map(m => m.content).join('\n');
          seen.calls.push({ kind: 'text', model, prompt, url: req.url, temperature: j.temperature, frequency_penalty: j.frequency_penalty, presence_penalty: j.presence_penalty });
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: textOut(model) } }] })}\n\n`);
          res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`); return res.end('data: [DONE]\n\n');
        }
        const sys = (j.messages[0] || {}).content || '', toolMsgs = j.messages.filter(m => m.role === 'tool');
        seen.calls.push({ kind: 'tool', model, sys, url: req.url, toolMsgs: toolMsgs.length });
        if (model === 'quota') return json(429, { error: { message: 'rate limit reached' } });
        const call = () => ({ role: 'assistant', content: '', tool_calls: [{ id: `c${++callN}`, type: 'function', function: { name: 'run_terminal_command', arguments: '{"command":"ls"}' } }] });
        const need = model === 'tools-loop' ? Infinity : model === 'exec' ? 1 : 2;
        const msg = toolMsgs.length < need ? call() : { role: 'assistant', content: model === 'exec' ? 'EXEC-DONE: applied' : `TOOLS-DONE by ${model}` };
        return json(200, { choices: [{ message: msg, finish_reason: msg.tool_calls ? 'tool_calls' : 'stop' }] });
      }
      json(404, {});
    });
  });
}
const api = async (method, p, b) => {
  const r = await fetch(`http://127.0.0.1:${port}${p}`, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${KEY}` }, body: b ? JSON.stringify(b) : undefined });
  const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t; }
  if (!r.ok) throw new Error(`${method} ${p} -> ${r.status} ${t.slice(0, 300)}`); return j;
};
const chat = async (b) => {
  const r = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${KEY}` }, body: JSON.stringify(b) });
  const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t; } return { status: r.status, j };
};
const TOOLS = [{ type: 'function', function: { name: 'run_terminal_command', description: 'run', parameters: { type: 'object', properties: { command: { type: 'string' } } } } }];
const msgOf = (r) => (r.j && r.j.choices ? r.j.choices[0].message : null);
// the editor: sends the request, executes every tool call ("ok: done" unless result() says otherwise), until a final answer
async function editor(model, text, { turns = 12, result = () => ({ content: 'ok: done' }) } = {}) {
  const messages = [{ role: 'user', content: text }], responses = [];
  for (let n = 0; n < turns; n++) {
    const r = await chat({ model, messages, tools: TOOLS }); responses.push(r);
    const m = msgOf(r); if (r.status !== 200 || !m || !m.tool_calls) break;
    messages.push({ role: 'assistant', content: m.content, tool_calls: m.tool_calls });
    for (const tc of m.tool_calls) messages.push({ role: 'tool', tool_call_id: tc.id, ...result(tc, n) });
  }
  return { messages, responses, last: responses[responses.length - 1] };
}
const freePort = () => new Promise(r => { const s = http.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
async function startServer() {
  srv = spawn(process.execPath, [path.join(ROOT, 'server.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  srv.stdout.on('data', d => (log += d)); srv.stderr.on('data', d => (log += d));
  for (let i = 0; i < 100; i++) { try { await fetch(`http://127.0.0.1:${port}/api/health`); return; } catch { await new Promise(r => setTimeout(r, 100)); } }
  throw new Error('server did not start');
}
const stopServer = () => new Promise(r => { srv.once('exit', r); srv.kill(); });
const settings = (b) => api('PUT', '/api/settings', b);
const emp = async (k, b) => (E[k] = await api('POST', '/api/employees', { type: 'ollama', baseUrl: M + '/v1', ...b, name: k }));
const chain = async (name, steps) => (await api('POST', '/api/chains', { name, steps: steps.map(s => ({ instruction: 'do your step', ...s })) }));
const history = async () => { const h = await api('GET', '/api/history'); return Array.isArray(h) ? h : (h.runs || []); };
const rootOf = async (title) => (await history()).find(r => String(r.title).includes(title) && !r.continuationOf);
const callsSince = (n) => seen.calls.slice(n);
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

test.before(async () => {
  mock = mockBackend(); await new Promise(r => mock.listen(0, '127.0.0.1', r));
  M = `http://127.0.0.1:${mock.address().port}`;
  port = await freePort();
  env = { ...process.env, DATA_DIR: path.join(base, 'data'), AGENT_WORKDIR: path.join(base, 'work'), PORT: String(port), HOST: '127.0.0.1', LOCAL_API_KEY: KEY,
    OLLAMA_BASE_URL: M + '/v1', NOTION_PROJECT_URL: M + '/no-notion', N8N_AUTOMATION_TOKEN: 'mock', N8N_WEBHOOK_URL: '', CONTINUE_MANAGER: '', AGENT_TOOL_MODEL: '',
    REQUEST_LOG_FILE: path.join(base, 'requests.log') };
  fs.mkdirSync(env.AGENT_WORKDIR, { recursive: true });
  await startServer();
  // no seeded starter employees (they include agent CLIs): only the mock employees below exist
  const st = await api('GET', '/api/state');
  for (const e of st.employees) await api('DELETE', '/api/employees/' + e.id);
  await settings({ autoMemory: false, useMemory: false, ollamaUrl: M + '/v1', webhookUrl: M + '/hook' });
  await emp('A', { model: 'text-a' }); await emp('B', { model: 'text-b' }); await emp('Q', { model: 'quota' });
  await emp('T2', { model: 'tools-two' }); await emp('L', { model: 'tools-loop' });
  await emp('J', { model: 'json-tools', caps: { native_tool_calling: false } });
  await emp('MG', { model: 'mgr' }); await emp('EX', { model: 'exec' });
  await emp('AG', { model: 'text-ag', caps: { agent_tools: true } });
  E.IMG = await api('POST', '/api/employees', { type: 'gemini-image', name: 'IMG', model: 'img-model' });
  const pv = await api('POST', '/api/providers', { preset: 'vllm', name: 'MockProvider', baseUrl: M + '/pv1' });
  E.PV = await api('POST', '/api/employees', { type: 'provider', providerId: pv.id, model: 'pv-model', name: 'PV' });
});
test.after(async () => { if (srv) await stopServer().catch(() => {}); if (mock) mock.close(); fs.rmSync(base, { recursive: true, force: true }); });

test('capability overrides are saved per employee and validated', async () => {
  const st = await api('GET', '/api/state');
  const J = st.employees.find(e => e.id === E.J.id), A = st.employees.find(e => e.id === E.A.id);
  assert.deepStrictEqual(J.caps, { native_tool_calling: false });
  assert.strictEqual(A.caps, undefined, 'no override = detected');
  const x = await api('PUT', '/api/employees/' + E.AG.id, { caps: { agent_tools: true, bogus: true, native_tool_calling: 'yes' } });
  assert.deepStrictEqual(x.caps, { agent_tools: true }, 'only known keys with boolean values survive');
});

test('sampling: temperature / penalties are optional, validated, sent only when set; a step can override; CLIs ignore them', async () => {
  // not set = nothing sent (the provider's default)
  await chain('samp0', [{ employeeId: E.A.id }]);
  let n = seen.calls.length;
  await chat({ model: 'chain:samp0', messages: [{ role: 'user', content: 'samp0 request' }] });
  let c = callsSince(n)[0];
  assert.deepStrictEqual(c.options, { num_ctx: c.options.num_ctx }, 'no sampling keys in Ollama options');
  // employee setting (Ollama native: inside options; strings from the form are accepted)
  const S = await api('POST', '/api/employees', { type: 'ollama', baseUrl: M + '/v1', model: 'samp-o', name: 'SO', temperature: '0.3', frequencyPenalty: '' });
  assert.strictEqual(S.temperature, 0.3); assert.strictEqual('frequencyPenalty' in S, false, 'empty = not stored');
  await chain('samp1', [{ employeeId: S.id }, { employeeId: S.id, temperature: 1.4 }]);
  n = seen.calls.length;
  await chat({ model: 'chain:samp1', messages: [{ role: 'user', content: 'samp1 request' }] });
  c = callsSince(n);
  assert.deepStrictEqual(c.map(x => x.options.temperature), [0.3, 1.4], 'step 2 overrides the employee temperature');
  // provider (OpenAI-compatible): top-level wire names
  await api('PUT', '/api/employees/' + E.PV.id, { temperature: 0.7, presencePenalty: -0.5 });
  await chain('samp2', [{ employeeId: E.PV.id }]);
  n = seen.calls.length;
  await chat({ model: 'chain:samp2', messages: [{ role: 'user', content: 'samp2 request' }] });
  c = callsSince(n)[0];
  assert.deepStrictEqual([c.temperature, c.presence_penalty, c.frequency_penalty], [0.7, -0.5, undefined]);
  // clearing returns to the provider default; invalid values are refused
  const cleared = await api('PUT', '/api/employees/' + E.PV.id, { temperature: '', presencePenalty: null });
  assert.strictEqual('temperature' in cleared, false); assert.strictEqual('presencePenalty' in cleared, false);
  await assert.rejects(api('PUT', '/api/employees/' + S.id, { temperature: 2.5 }), /400/);
  await assert.rejects(api('PUT', '/api/employees/' + S.id, { temperature: 'hot' }), /400/);
  // an agent CLI employee: accepted without error, not stored
  const C = await api('POST', '/api/employees', { type: 'claude', name: 'CLI', temperature: 0.5 });
  assert.strictEqual('temperature' in C, false);
  await api('DELETE', '/api/employees/' + C.id); await api('DELETE', '/api/employees/' + S.id);
});
test('different providers and tool steps at arbitrary positions: provider tool step first, text step, API tool step last', async () => {
  await chain('mixed', [{ employeeId: E.PV.id, useClientTools: true }, { employeeId: E.A.id }, { employeeId: E.T2.id, useClientTools: true }]);
  const n = seen.calls.length;
  const r = await editor('chain:mixed', 'mixed request');
  const m = msgOf(r.last);
  assert.ok(m && !m.tool_calls && /TOOLS-DONE by tools-two/.test(m.content), JSON.stringify(r.last.j).slice(0, 300));
  const c = callsSince(n);
  assert.deepStrictEqual(c.map(x => [x.kind, x.model]), [['tool', 'pv-model'], ['tool', 'pv-model'], ['tool', 'pv-model'], ['text', 'text-a'], ['tool', 'tools-two'], ['tool', 'tools-two'], ['tool', 'tools-two']]);
  assert.ok(c.filter(x => x.model === 'pv-model').every(x => x.url === '/pv1/chat/completions'), 'the provider employee used its own provider endpoint');
  const root = await rootOf('mixed request');
  assert.strictEqual(root.workflowStatus, 'complete');
  assert.deepStrictEqual(root.report.stages.map(s => [s.index, s.status]), [[0, 'done'], [1, 'done'], [2, 'done']]);
});

test('capability override: an API employee marked "no native tool calling" takes its tool turns as a JSON answer', async () => {
  await chain('jsonchain', [{ employeeId: E.J.id, useClientTools: true }]);
  const n = seen.calls.length;
  const r = await editor('chain:jsonchain', 'json request');
  assert.strictEqual(r.responses.length, 2);
  assert.strictEqual(msgOf(r.responses[0]).tool_calls[0].function.name, 'run_terminal_command');
  assert.match(msgOf(r.last).content, /JSON-DONE/);
  const c = callsSince(n).filter(x => x.model === 'json-tools');
  assert.ok(c.length === 2 && c.every(x => x.kind === 'text' && /TOOL-CALLING EXECUTOR/.test(x.prompt)), 'no function-calling request was sent for it');
});

test('missing capability: a >_ step whose employee cannot call tools is never substituted; its policy applies', async () => {
  await chain('imgblock', [{ employeeId: E.IMG.id, useClientTools: true, requires: ['client_tools'] }]);
  let n = seen.calls.length;
  const r = await chat({ model: 'chain:imgblock', messages: [{ role: 'user', content: 'img request' }], tools: TOOLS });
  assert.strictEqual(r.status, 200);
  assert.match(msgOf(r).content, /Workflow stopped after step 1 of 1 \(blocked\)/);
  assert.strictEqual(seen.calls.length, n, 'no other employee or model was called in its place');
  let root = await rootOf('img request');
  assert.strictEqual(root.report.stages[0].status, 'blocked'); assert.strictEqual(root.report.stages[0].invoked, false);
  // policy "skip": the step is skipped, the next configured step runs
  await chain('imgskip', [{ employeeId: E.IMG.id, useClientTools: true, requires: ['client_tools'], onMissing: 'skip' }, { employeeId: E.A.id }]);
  n = seen.calls.length;
  const r2 = await chat({ model: 'chain:imgskip', messages: [{ role: 'user', content: 'img skip request' }], tools: TOOLS });
  assert.strictEqual(r2.status, 200);
  assert.deepStrictEqual(callsSince(n).map(x => x.model), ['text-a']);
  root = await rootOf('img skip request');
  assert.deepStrictEqual(root.report.stages.map(s => s.status), ['skipped', 'done']);
});

test('fallback: automatic fallback is off by default; explicit employee and global configuration always win', async () => {
  const plan = () => api('GET', `/api/employees/${E.Q.id}/fallback`);
  await chain('qchain', [{ employeeId: E.Q.id }]);
  assert.deepStrictEqual(await plan(), { mode: 'off', order: [] });
  let n = seen.calls.length;
  let r = await chat({ model: 'chain:qchain', messages: [{ role: 'user', content: 'q1' }] });
  assert.strictEqual(r.status, 500);
  assert.deepStrictEqual(callsSince(n).map(x => x.model), ['quota'], 'no other model was selected');
  // automatic fallback ON: the same kind (API models), panel order; local providers only with localFallback
  await settings({ autoFallback: true });
  let p = await plan();
  assert.strictEqual(p.mode, 'auto');
  assert.deepStrictEqual(p.order.map(x => x.name), ['A', 'B', 'T2', 'L', 'J', 'MG', 'EX', 'AG']);
  n = seen.calls.length;
  r = await chat({ model: 'chain:qchain', messages: [{ role: 'user', content: 'q2' }] });
  assert.strictEqual(r.status, 200); assert.deepStrictEqual(callsSince(n).map(x => x.model), ['quota', 'text-a']);
  // the employee says "no backups": nothing, even with automatic fallback ON
  await api('PUT', '/api/employees/' + E.Q.id, { fallback: 'none' });
  assert.deepStrictEqual(await plan(), { mode: 'none', order: [] });
  n = seen.calls.length;
  r = await chat({ model: 'chain:qchain', messages: [{ role: 'user', content: 'q3' }] });
  assert.strictEqual(r.status, 500); assert.deepStrictEqual(callsSince(n).map(x => x.model), ['quota']);
  // the employee's own order: exactly that employee
  await api('PUT', '/api/employees/' + E.Q.id, { fallback: [E.B.id] });
  assert.deepStrictEqual((await plan()).order.map(x => x.name), ['B']);
  n = seen.calls.length;
  r = await chat({ model: 'chain:qchain', messages: [{ role: 'user', content: 'q4' }] });
  assert.strictEqual(r.status, 200); assert.deepStrictEqual(callsSince(n).map(x => x.model), ['quota', 'text-b']);
  // global order beats the automatic order
  await api('PUT', '/api/employees/' + E.Q.id, { fallback: 'auto' });
  await settings({ fallbackOrder: [E.EX.id] });
  assert.deepStrictEqual(await plan(), { mode: 'global', order: [{ id: E.EX.id, name: 'EX', type: 'ollama' }] });
  await settings({ autoFallback: false, fallbackOrder: [] });
  assert.deepStrictEqual(await plan(), { mode: 'off', order: [] });
});

test('a failing tool step uses only its configured backups (any position, any type); none configured -> the error', async () => {
  await chain('qtools', [{ employeeId: E.A.id }, { employeeId: E.Q.id, useClientTools: true }]);
  let n = seen.calls.length;
  let r = await chat({ model: 'chain:qtools', messages: [{ role: 'user', content: 'qt1' }], tools: TOOLS });
  assert.strictEqual(r.status, 500);
  assert.deepStrictEqual(callsSince(n).map(x => x.model), ['text-a', 'quota']);
  assert.match(log, /tool step failed \(.*\) -> no backup configured/);
  await api('PUT', '/api/employees/' + E.Q.id, { fallback: [E.T2.id] });
  n = seen.calls.length;
  const e = await editor('chain:qtools', 'qt2');
  assert.match(msgOf(e.last).content, /TOOLS-DONE by tools-two/);
  assert.deepStrictEqual([...new Set(callsSince(n).map(x => x.model))], ['text-a', 'quota', 'tools-two']);
  await api('PUT', '/api/employees/' + E.Q.id, { fallback: 'auto' });
});

test('Continue workflow: an explicit setting is not changed by the panel selection; deleted chain -> clear error', async () => {
  const c1 = await chain('cont-one', [{ employeeId: E.A.id }]), c2 = await chain('cont-two', [{ employeeId: E.B.id }]);
  await api('PUT', '/api/projects/default/ui', { mode: 'workflow', chainSel: c2.id });
  const ask = async (headers = {}) => { const n = seen.calls.length; const r = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${KEY}`, ...headers }, body: JSON.stringify({ model: 'crew-proxy-manager', messages: [{ role: 'user', content: 'cont request' }] }) });
    return { status: r.status, models: callsSince(n).map(x => x.model), body: await r.text() }; };
  assert.deepStrictEqual((await ask()).models, ['text-b'], 'not configured: the project\'s panel selection (as before)');
  assert.deepStrictEqual((await ask({ 'X-Crew-Project': 'default' })).models, ['text-b'], 'PROJECT_ID=default');
  await settings({ continueChain: c1.id });
  assert.deepStrictEqual((await ask()).models, ['text-a']);
  await api('PUT', '/api/projects/default/ui', { mode: 'workflow', chainSel: c2.id });
  await api('PUT', '/api/projects/default/ui', { mode: 'single', chainSel: '' });
  assert.deepStrictEqual((await ask()).models, ['text-a'], 'panel changes do not change the configured Continue workflow');
  await api('DELETE', '/api/chains/' + c1.id);
  const r = await ask();
  assert.strictEqual(r.status, 409); assert.deepStrictEqual(r.models, []); assert.match(r.body, /no longer exists/);
  await assert.rejects(settings({ continueChain: 'chain_missing' }), /400/);
  await settings({ continueChain: '' });
});

test('Continue manager mode: explicit manager, editable rules and step limit; the tool executor is explicit', async () => {
  await settings({ continueChain: 'manager', continueManager: '' });
  let n = seen.calls.length;
  let r = await chat({ model: 'crew-proxy-manager', messages: [{ role: 'user', content: 'mgr request' }] });
  assert.strictEqual(r.status, 409); assert.match(JSON.stringify(r.j), /No Continue manager configured/); assert.strictEqual(seen.calls.length, n);
  await settings({ continueManager: E.MG.id, managerRules: '- RULE-XYZ: ask B first', managerMaxSteps: 3 });
  r = await chat({ model: 'crew-proxy-manager', messages: [{ role: 'user', content: 'mgr request 2' }] });
  assert.strictEqual(r.status, 200); assert.match(msgOf(r).content, /MGR-FINAL/);
  const mp = seen.calls.filter(x => x.model === 'mgr').pop().prompt;
  assert.ok(mp.includes('RULE-XYZ') && mp.includes('Step 1 of max 3'), mp.slice(0, 400));
  // with tools: no executor configured -> refused before the team runs
  n = seen.calls.length;
  r = await chat({ model: 'crew-proxy-manager', messages: [{ role: 'user', content: 'mgr tools' }], tools: TOOLS });
  assert.strictEqual(r.status, 409); assert.match(JSON.stringify(r.j), /No tool executor configured/); assert.strictEqual(seen.calls.length, n);
  await settings({ toolExecutor: E.EX.id });
  n = seen.calls.length;
  const e = await editor('crew-proxy-manager', 'mgr tools 2');
  assert.strictEqual(e.responses.length, 2); assert.match(msgOf(e.last).content, /EXEC-DONE/);
  assert.deepStrictEqual(callsSince(n).map(x => [x.kind, x.model]), [['text', 'mgr'], ['tool', 'exec'], ['tool', 'exec']], 'only the configured executor applied it');
  await assert.rejects(settings({ toolExecutor: E.IMG.id }), /400/, 'an employee that cannot call tools is refused as executor');
  await settings({ continueChain: '', toolExecutor: '', continueManager: '', managerRules: '', managerMaxSteps: 6 });
});

test('tool round limit: global setting and per-step override stop the workflow safely', async () => {
  await settings({ maxToolRounds: 2 });
  await chain('loop', [{ employeeId: E.L.id, useClientTools: true }, { employeeId: E.A.id }]);
  let n = seen.calls.length;
  let r = await editor('chain:loop', 'loop request');
  assert.strictEqual(r.responses.length, 3);
  assert.ok(msgOf(r.responses[1]).tool_calls, 'round 2 still allowed');
  const m = msgOf(r.last);
  assert.ok(!m.tool_calls && /tool round limit \(2\)/.test(m.content), m.content);
  assert.deepStrictEqual(callsSince(n).map(x => x.model), ['tools-loop', 'tools-loop', 'tools-loop'], 'the next step did not run');
  const root = await rootOf('loop request');
  assert.strictEqual(root.workflowStatus, 'blocked');
  assert.strictEqual(root.report.stages[0].status, 'tool_limit');
  assert.ok(root.report.errors.some(x => x.kind === 'tool_limit'));
  assert.match(root.output, /tool round limit/);
  await api('POST', '/api/chains/import', { name: 'loop1', steps: [{ employeeId: E.L.id, instruction: 'loop', useClientTools: true, maxToolRounds: 1 }] });
  r = await editor('chain:loop1', 'loop1 request');
  assert.strictEqual(r.responses.length, 2); assert.match(msgOf(r.last).content, /tool round limit \(1\)/);
  await settings({ maxToolRounds: 20 });
  await assert.rejects(settings({ maxToolRounds: 0 }), /400/);
});

test('project memory goes to the configured stages only (default: the first step)', async () => {
  await settings({ useMemory: true });
  await api('PUT', '/api/memory', { content: 'MEMMARK-77 project facts', project: 'default' });
  await chain('mem', [{ employeeId: E.A.id, memory: false }, { employeeId: E.B.id }, { employeeId: E.A.id, memory: true }]);
  await chain('memdef', [{ employeeId: E.A.id }, { employeeId: E.B.id }]);
  let n = seen.calls.length;
  await chat({ model: 'chain:mem', messages: [{ role: 'user', content: 'mem request' }] });
  assert.deepStrictEqual(callsSince(n).map(x => x.prompt.includes('MEMMARK-77')), [false, false, true]);
  n = seen.calls.length;
  await chat({ model: 'chain:memdef', messages: [{ role: 'user', content: 'memdef request' }] });
  assert.deepStrictEqual(callsSince(n).map(x => x.prompt.includes('MEMMARK-77')), [true, false], 'default unchanged: first step only');
  await settings({ useMemory: false });
});

test('workspace instructions follow capabilities, not employee types', async () => {
  await chain('ws', [{ employeeId: E.AG.id }, { employeeId: E.A.id }]);
  const n = seen.calls.length;
  await chat({ model: 'chain:ws', messages: [{ role: 'user', content: 'ws request' }] });
  const [ag, a] = callsSince(n);
  assert.match(ag.prompt, /code files live on the user's own machine/, 'an employee with agent tools is told where the files are');
  assert.ok(!/code files live on the user's own machine/.test(a.prompt), 'an employee without file tools is not');
});

test('completion events: none while awaiting tools, exactly one run.completed + memory for the whole workflow', async () => {
  await settings({ autoMemory: true });
  await chain('done2', [{ employeeId: E.T2.id, useClientTools: true }, { employeeId: E.A.id }]);
  const h0 = seen.hooks.length;
  const messages = [{ role: 'user', content: 'events request' }];
  let r = await chat({ model: 'chain:done2', messages, tools: TOOLS });
  await sleep(400);
  const root = await rootOf('events request');
  assert.strictEqual(root.workflowStatus, 'awaiting_tools');
  assert.strictEqual(seen.hooks.slice(h0).filter(h => h.runId === root.id).length, 0, 'no event while awaiting tools');
  for (let i = 0; i < 5 && msgOf(r).tool_calls; i++) {
    messages.push({ role: 'assistant', content: '', tool_calls: msgOf(r).tool_calls });
    for (const tc of msgOf(r).tool_calls) messages.push({ role: 'tool', tool_call_id: tc.id, content: 'ok' });
    r = await chat({ model: 'chain:done2', messages, tools: TOOLS });
  }
  for (let i = 0; i < 30 && !seen.hooks.slice(h0).some(h => h.event === 'memory.updated' && h.runId === root.id); i++) await sleep(100);
  const after = await rootOf('events request');
  const hooks = seen.hooks.slice(h0);
  const done = hooks.filter(h => h.event === 'run.completed' && h.runId === root.id);
  assert.strictEqual(done.length, 1, JSON.stringify(hooks.map(h => [h.event, h.runId])));
  assert.strictEqual(done[0].workflowStatus, 'complete'); assert.match(done[0].output, /OUTPUT FROM text-a/);
  assert.strictEqual(done[0].finishedAt, after.finishedAt);
  assert.strictEqual(hooks.filter(h => h.event === 'memory.updated' && h.runId === root.id).length, 1);
  assert.ok(after.continuedIn.every(id => !hooks.some(h => h.runId === id)), 'continuation runs emit nothing of their own');
  // a run without tool steps still emits once (unchanged)
  const h1 = seen.hooks.length;
  await chat({ model: 'chain:memdef', messages: [{ role: 'user', content: 'plain events' }] });
  for (let i = 0; i < 30 && !seen.hooks.slice(h1).some(h => h.event === 'memory.updated'); i++) await sleep(100);
  const plain = await rootOf('plain events');
  assert.strictEqual(seen.hooks.slice(h1).filter(h => h.event === 'run.completed' && h.runId === plain.id).length, 1);
  await settings({ autoMemory: false });
});

test('tool results: an explicit error signal is used and marked confirmed; otherwise the status is marked inferred', async () => {
  await chain('sig', [{ employeeId: E.T2.id, useClientTools: true }]);
  const r = await editor('chain:sig', 'signal request', { result: (tc, n) => (n === 0 ? { content: 'all fine here', is_error: true } : { content: 'error: boom' }) });
  assert.match(msgOf(r.last).content, /TOOLS-DONE/);
  const root = await rootOf('signal request');
  assert.deepStrictEqual(root.report.tools.map(t => [t.status, t.statusSource]), [['error', 'explicit'], ['error', 'inferred']]);
  assert.deepStrictEqual(root.report.stages[0].evidence, { observed: 2, ok: 0, failed: 2, awaiting: 0, okInferred: 0, failedInferred: 1 });
});

test('after a restart, tool results of a lost session return "session expired" and nothing is re-run', async () => {
  await chain('restart', [{ employeeId: E.A.id }, { employeeId: E.L.id, useClientTools: true }]);
  const messages = [{ role: 'user', content: 'restart request' }];
  const r = await chat({ model: 'chain:restart', messages, tools: TOOLS });
  const tc = msgOf(r).tool_calls; assert.ok(tc);
  await stopServer(); await startServer();
  const n = seen.calls.length;
  messages.push({ role: 'assistant', content: '', tool_calls: tc }, { role: 'tool', tool_call_id: tc[0].id, content: 'ok' });
  const r2 = await chat({ model: 'chain:restart', messages, tools: TOOLS });
  assert.strictEqual(r2.status, 500); assert.match(JSON.stringify(r2.j), /tool session expired/);
  assert.strictEqual(seen.calls.length, n, 'no step was resumed or re-run');
});
