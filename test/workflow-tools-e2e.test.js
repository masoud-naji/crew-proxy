'use strict';
// End-to-end: the real server.js, a mock OpenAI-compatible / Ollama backend (stands in for any API model with native
// function calling) and this test acting as the editor (Continue) that executes the tool calls. Isolated: temp
// DATA_DIR / AGENT_WORKDIR, ephemeral ports, Notion pointed at the mock, no webhooks, auto-memory off; no paid CLI runs.
// Chain: step 1 + 2 text, step 3 and 4 client-tool steps (step 3 = an INTERMEDIATE tool step, multi-round),
// step 4 receives all earlier outputs. Run: node --test test/*.test.js
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const base = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-e2e-'));
const seen = { chat: [], tools: [], notion: [] };
let srv = null, mock = null, port = 0, log = '';
const KEY = 'e2e-key';

function mockBackend() {
  return http.createServer((req, res) => {
    let body = ''; req.on('data', d => (body += d)); req.on('end', () => {
      if (req.url.startsWith('/api/version')) return res.end('{"version":"mock"}');
      if (req.method === 'GET' && req.url.startsWith('/notion')) { seen.notion.push(req.url); res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ report: 'SHARED PROJECT DOC: scope is X' })); }
      if (req.method === 'GET') { res.writeHead(404); return res.end('{}'); }
      const j = JSON.parse(body || '{}');
      if (req.url === '/api/chat') { // text steps
        const prompt = j.messages.map(m => m.content).join('\n'); seen.chat.push(prompt);
        const step = (prompt.match(/STEP: (\d+) of/) || [])[1];
        const out = step === '1' ? 'STEP1-ANALYSIS: the bug is in app.js\nSTATUS: COMPLETE' : 'STEP2-PLAN: rename the variable [STAGE_2_DONE]';
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
        res.write(JSON.stringify({ message: { content: out } }) + '\n'); return res.end(JSON.stringify({ done: true, done_reason: 'stop' }) + '\n');
      }
      if (req.url === '/v1/chat/completions') { // client-tool steps: native function calling
        seen.tools.push(j);
        const sys = j.messages[0].content, step = (sys.match(/STEP: (\d+) of/) || [])[1];
        const results = j.messages.filter(m => m.role === 'tool').map(m => m.tool_call_id);
        const call = (id, cmd) => ({ role: 'assistant', content: '', tool_calls: [{ id, type: 'function', function: { name: 'run_terminal_command', arguments: JSON.stringify({ command: cmd }) } }] });
        let msg;
        if (step === '3') msg = !results.includes('s3a') ? call('s3a', 'git status') : !results.includes('s3b') ? call('s3b', 'sed -i s/a/b/ app.js')
          : { role: 'assistant', content: 'STEP3-DONE: edited app.js (s3b failed once, reported)' };
        else msg = !results.includes('s4') ? call('s4', 'git diff') : { role: 'assistant', content: 'STEP4-VERIFIED: diff checked\n[WORKFLOW_COMPLETE]' };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ choices: [{ message: msg, finish_reason: msg.tool_calls ? 'tool_calls' : 'stop' }] }));
      }
      res.writeHead(404); res.end('{}');
    });
  });
}
const api = async (method, p, b) => {
  const r = await fetch(`http://127.0.0.1:${port}${p}`, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${KEY}` }, body: b ? JSON.stringify(b) : undefined });
  const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t; }
  if (!r.ok) throw new Error(`${method} ${p} -> ${r.status} ${t.slice(0, 300)}`); return j;
};
const freePort = () => new Promise(r => { const s = http.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });

test.before(async () => {
  mock = mockBackend(); await new Promise(r => mock.listen(0, '127.0.0.1', r));
  const M = `http://127.0.0.1:${mock.address().port}`;
  port = await freePort();
  const env = { ...process.env, DATA_DIR: path.join(base, 'data'), AGENT_WORKDIR: path.join(base, 'work'), PORT: String(port), HOST: '127.0.0.1', LOCAL_API_KEY: KEY,
    OLLAMA_BASE_URL: M + '/v1', NOTION_PROJECT_URL: M + '/notion', N8N_AUTOMATION_TOKEN: 'mock', NOTION_PROJECTS: 'E2EProj,E2E Gallery', N8N_WEBHOOK_URL: '' };
  fs.mkdirSync(env.AGENT_WORKDIR, { recursive: true });
  srv = spawn(process.execPath, [path.join(ROOT, 'server.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  srv.stdout.on('data', d => (log += d)); srv.stderr.on('data', d => (log += d));
  for (let i = 0; i < 100; i++) { try { await fetch(`http://127.0.0.1:${port}/api/health`); break; } catch { await new Promise(r => setTimeout(r, 100)); } }
  await api('PUT', '/api/settings', { autoMemory: false, useMemory: false, ollamaUrl: M + '/v1', webhookUrl: '' });
});
test.after(() => { if (srv) srv.kill(); if (mock) mock.close(); fs.rmSync(base, { recursive: true, force: true }); });

test('intermediate API-model tool step: real multi-round tool execution, then the next steps, one consistent history', async () => {
  const M = `http://127.0.0.1:${mock.address().port}`;
  const emps = [];
  for (const n of ['A', 'B', 'C', 'D']) emps.push(await api('POST', '/api/employees', { type: 'ollama', name: `Emp${n}`, model: 'mock-model', baseUrl: M + '/v1' }));
  const chain = await api('POST', '/api/chains', { name: 'e2e4', steps: [
    { employeeId: emps[0].id, instruction: 'analyse' }, { employeeId: emps[1].id, instruction: 'plan' },
    { employeeId: emps[2].id, instruction: 'implement with the tools', useClientTools: true, requires: ['tools'] },
    { employeeId: emps[3].id, instruction: 'verify with the tools', useClientTools: true, requires: ['tools'], history: 'all' }] });
  assert.deepStrictEqual(chain.steps[2].requires, ['tools'], 'step options are saved with the chain');
  assert.strictEqual(chain.steps[3].history, 'all');

  const sys = { role: 'system', content: 'EDITOR RULES: be brief.' }, user = { role: 'user', content: 'Fix the bug in app.js' };
  const tools = [{ type: 'function', function: { name: 'run_terminal_command', description: 'run', parameters: { type: 'object', properties: { command: { type: 'string' } } } } }];
  const msgs = [sys, user];
  const turn = async () => (await api('POST', '/v1/chat/completions', { model: 'chain:e2e4', messages: msgs, tools })).choices[0].message;
  const execute = (m, result) => { msgs.push({ role: 'assistant', content: m.content || null, tool_calls: m.tool_calls }); for (const c of m.tool_calls) msgs.push({ role: 'tool', tool_call_id: c.id, content: result(c) }); };

  const r1 = await turn(); // steps 1 + 2 ran as text; step 3 (intermediate) asks the editor
  assert.deepStrictEqual((r1.tool_calls || []).map(c => c.id), ['s3a']);
  execute(r1, () => 'On branch main\n M app.js');
  const r2 = await turn(); // round 2 of step 3: the model got the real result and asks again
  assert.deepStrictEqual((r2.tool_calls || []).map(c => c.id), ['s3b']);
  execute(r2, () => 'Error: permission denied (API_KEY=supersecret123 was in the env)');
  const r3 = await turn(); // step 3 finishes; the workflow goes on to step 4, which asks the editor
  assert.deepStrictEqual((r3.tool_calls || []).map(c => c.id), ['s4']);
  assert.ok(String(r3.content).includes('STEP3-DONE'));
  execute(r3, () => 'diff --git a/app.js b/app.js');
  const r4 = await turn();
  assert.ok(!(r4.tool_calls || []).length && String(r4.content).includes('STEP4-VERIFIED'), r4.content);

  // what the API model actually received
  const s3 = seen.tools.filter(j => /STEP: 3 of 4/.test(j.messages[0].content)), s4 = seen.tools.filter(j => /STEP: 4 of 4/.test(j.messages[0].content));
  assert.strictEqual(s3.length, 3, 'step 3: three rounds'); assert.strictEqual(s4.length, 2, 'step 4: two rounds');
  assert.ok(s3[1].messages.some(m => m.role === 'tool' && m.tool_call_id === 's3a' && m.content.includes('On branch main')), 'the real tool result went back to the requesting model');
  assert.ok(!s4[0].messages.some(m => m.role === 'tool'), "step 4 does not re-receive step 3's tool exchanges");
  assert.ok(s4[1].messages.some(m => m.tool_call_id === 's4') && !s4[1].messages.some(m => m.tool_call_id === 's3a'));
  const s4sys = s4[0].messages[0].content;
  assert.ok(s4sys.includes('STEP1-ANALYSIS') && s4sys.includes('STEP2-PLAN') && s4sys.includes('STEP3-DONE'), "history: 'all' gave step 4 every earlier output");
  assert.ok(/ENGINE EVIDENCE: tool executions observed 2 \(ok 1, failed 1/.test(s4sys), 'step 4 sees what the engine observed for step 3');
  const ids = new Set([...s3, ...s4].map(j => (j.messages[0].content.match(/RUN_ID: (\S+)/) || [])[1]));
  assert.strictEqual(ids.size, 1, 'one run id across both tool steps and all rounds');
  assert.ok(!s3[0].messages[0].content.includes('FULL ORIGINAL INPUT'), 'tool steps get the conversation natively, not a second copy');
  assert.ok(seen.chat.some(p => /STEP: 2 of 4/.test(p) && p.includes('ANALYSIS step')), 'text steps are told not to touch files');

  // history: one consistent record of the whole workflow
  const hr = await api('GET', '/api/history'); const runs = Array.isArray(hr) ? hr : (hr.runs || []);
  const root = runs.find(r => r.report && r.report.runId && !r.continuationOf && r.title && r.title.includes('e2e4'));
  assert.ok(root, 'root run in history');
  const rep = root.report;
  assert.strictEqual(root.workflowStatus, 'complete'); assert.strictEqual(rep.status, 'complete');
  assert.ok(String(root.output).includes('STEP4-VERIFIED'), 'top-level output is the final answer, not the tool-step preamble');
  assert.strictEqual(root.finishedAt, rep.finishedAt, 'top-level finishedAt = the workflow end');
  assert.deepStrictEqual(rep.stages.map(s => [s.index, s.status]), [[0, 'done'], [1, 'done'], [2, 'done'], [3, 'done']]);
  assert.deepStrictEqual(rep.tools.map(t => [t.id, t.stage, t.status]), [['s3a', 3, 'ok'], ['s3b', 3, 'error'], ['s4', 4, 'ok']]);
  const s3b = rep.tools.find(t => t.id === 's3b');
  assert.ok(s3b.result.includes('permission denied') && !s3b.result.includes('supersecret123'), 'tool result kept, secret masked');
  assert.deepStrictEqual(rep.stages[2].evidence, { observed: 2, ok: 1, failed: 1, awaiting: 0, okInferred: 1, failedInferred: 1 }); // the mock editor sends no explicit error signal
  const conts = runs.filter(r => r.continuationOf === root.id);
  assert.ok(conts.length >= 1 && conts.every(c => c.report && c.report.runId === rep.runId));
  assert.deepStrictEqual(root.continuedIn.sort(), conts.map(c => c.id).sort());
  assert.strictEqual(root.projectId, 'default', 'VS Code runs stay in the default project');
  assert.deepStrictEqual(rep.git, { enabled: false, reason: "client workspace: the files are on the editor's machine, so no server-side git snapshot exists" });
});

test('a tool step that fails does not fall back to a paid CLI without a configured backup', async () => {
  const M = `http://127.0.0.1:${mock.address().port}`;
  // the API answers 500 -> no automatic backup among API employees here except the others from the first test, so
  // give this employee "no backups" explicitly and check nothing else (no Claude executor) takes over
  const e = await api('POST', '/api/employees', { type: 'ollama', name: 'Broken', model: 'mock-model', baseUrl: M + '/broken', fallback: 'none' });
  await api('POST', '/api/chains', { name: 'broken1', steps: [{ employeeId: e.id, instruction: 'do', useClientTools: true }] });
  const r = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${KEY}` },
    body: JSON.stringify({ model: 'chain:broken1', messages: [{ role: 'user', content: 'x' }], tools: [{ type: 'function', function: { name: 't', parameters: {} } }] }) });
  const j = await r.json();
  assert.strictEqual(r.status, 500, JSON.stringify(j).slice(0, 200));
  assert.ok(!/Claude executor/.test(log.split('broken1')[1] || ''), 'no Claude executor fallback');
  assert.ok(/no backup configured/.test(log), log.slice(-800));
});

test('the same external document under two project aliases is injected once, with both aliases kept', async () => {
  const M = `http://127.0.0.1:${mock.address().port}`;
  const e = await api('POST', '/api/employees', { type: 'ollama', name: 'Reader', model: 'mock-model', baseUrl: M + '/v1' });
  await api('POST', '/api/chains', { name: 'notion1', steps: [{ employeeId: e.id, instruction: 'summarise' }] });
  const before = seen.chat.length;
  await api('POST', '/v1/chat/completions', { model: 'chain:notion1', messages: [{ role: 'user', content: 'Status of E2EProj and E2E Gallery?' }] });
  assert.strictEqual(seen.notion.length, 2, 'both aliases were looked up (integration unchanged)');
  const p = seen.chat.slice(before).join('\n');
  assert.strictEqual((p.match(/SHARED PROJECT DOC/g) || []).length, 1, 'one copy of the document');
  assert.ok(/<live_notion_status [^>]*aliases="E2EProj, E2E Gallery"/.test(p), p.slice(0, 600));
});
