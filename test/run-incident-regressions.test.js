'use strict';
// Regressions for the failed workflow run run_d2150b5c17 (and the chat-title run before it). Reproduces, generically:
//   - an intermediate API step without tool access that writes fabricated command output + a completion marker
//   - a required-tool intermediate step that answers with text only
//   - an intermediate API tool step: native tool definitions, multi-round results, one run id, the next step resumes
//   - the step input policy ('request') applied to the tool step's conversation on the first call AND continuations
//   - history 'all' reaching the final tool step (a Claude-type employee, through the CLI tool path)
//   - agent CLIs of a client-workspace run working outside the server's own repository (no CLAUDE.md leak)
//   - auxiliary requests (title-shaped: no tools, small max_tokens) routed by configuration, never into a workflow
//   - the report: workflow identity, effective step configuration, capabilities, tool evidence, client request
// Isolated: temp DATA_DIR / AGENT_WORKDIR, mock API backend, a fake `claude` binary first in PATH, no webhooks, no paid
// model calls. Run: node --test test/*.test.js
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const wf = require('../lib/workflow-engine');

// ---------------- engine (unit) ----------------
const FAKE_OUTPUT = 'STATUS: CONTINUE\n```bash\ngit rev-parse HEAD\n```\n**Output:** `0123456789abcdef0123456789abcdef01234567`\n**Exit status:** 0\n[STAGE_2_DONE]';

test('an intermediate step without tool access: the next step gets the engine evidence next to its output', async () => {
  const prompts = [];
  const r = await wf.runWorkflow({ runId: 'run_u1', input: 'inspect git', workflow: { id: 'chain_x', name: 'X' },
    steps: [{ instruction: 'scout' }, { instruction: 'developer' }, { instruction: 'verify', history: 'all' }],
    capabilities: () => new Set(['native_tool_calling']), // an API model in a run where it gets no tools
    executeStep: async ({ index, prompt }) => { prompts.push(prompt); return { text: index === 1 ? FAKE_OUTPUT : `out ${index + 1}`, tools: [] }; } });
  assert.strictEqual(r.status, 'complete');
  assert.ok(/ENGINE EVIDENCE for step 2: tool access NONE \(this step could not execute tools in this run\); recorded tool executions 0/.test(prompts[2]), prompts[2].slice(-900));
  assert.ok(prompts[2].includes("not verified execution"));
  assert.deepStrictEqual(r.report.workflow.id, 'chain_x');
  assert.deepStrictEqual(r.report.workflow.steps.map(s => [s.step, s.toolStep, s.history, s.input]), [[1, false, 'previous', 'full'], [2, false, 'previous', 'full'], [3, false, 'all', 'full']]);
  assert.deepStrictEqual(r.report.stages[1].capabilities, ['native_tool_calling']);
  assert.deepStrictEqual(r.report.toolEvidence, { observed: 0, succeeded: 0, failed: 0, awaitingResult: 0 });
});

test('a step that requires tools and only writes command output + completion markers is blocked, not continued', async () => {
  const ran = [];
  const r = await wf.runWorkflow({ runId: 'run_u2', input: 'x',
    steps: [{ instruction: 'a' }, { instruction: 'dev', requires: ['tools'] }, { instruction: 'verify' }],
    capabilities: () => new Set(['tools', 'agent_tools', 'local_workspace']),
    executeStep: async ({ index }) => { ran.push(index); return { text: index === 1 ? FAKE_OUTPUT + '\n[WORKFLOW_COMPLETE]' : 'ok', tools: [] }; } });
  assert.strictEqual(r.status, 'blocked');
  assert.deepStrictEqual(ran, [0, 1], 'the step after it never ran');
  assert.strictEqual(r.report.stages[1].status, 'unverified');
  assert.ok(/no successful tool execution was observed/.test(r.reason));
});

test('a tool step finishing without its stage record fails closed when it requires tools', () => {
  const report = wf.newReport({ runId: 'r', contextVersion: 'c', steps: [{}, {}] });
  const d = wf.completeToolStage({ report, index: 0, total: 2, text: 'done [STAGE_1_DONE]', step: { requires: ['client_tools'] } });
  assert.strictEqual(d.action, 'stop'); assert.strictEqual(d.workflowStatus, 'blocked');
  const d2 = wf.completeToolStage({ report, index: 0, total: 2, text: 'done', step: {} });
  assert.strictEqual(d2.action, 'next', 'without requirements the old behaviour is kept');
});

test("input 'request' trims the tool step's conversation to the editor rules + the current message", () => {
  const msgs = [{ role: 'system', content: 'RULES' }, { role: 'user', content: 'old request' }, { role: 'assistant', content: 'OLD RUN ANSWER' },
    { role: 'user', content: 'new request' }, { role: 'assistant', content: '', tool_calls: [{ id: 'a' }] }, { role: 'tool', tool_call_id: 'a', content: 'res' }];
  assert.deepStrictEqual(wf.stepMessages(msgs, 4, { input: 'request' }).map(m => m.content), ['RULES', 'new request', '', 'res']);
  assert.deepStrictEqual(wf.stepMessages(msgs, 4, {}).map(m => m.content), ['RULES', 'old request', 'OLD RUN ANSWER', 'new request', '', 'res'], 'default unchanged');
});

// ---------------- server end to end ----------------
const ROOT = path.join(__dirname, '..');
const base = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-incident-'));
const FAKE_BIN = path.join(base, 'bin'), CLI_LOG = path.join(base, 'cli-log.jsonl'), ISO = path.join(base, 'isolated');
const KEY = 'incident-key';
const seen = { chat: [], tools: [] };
let srv = null, mock = null, port = 0, log = '';

// fake Claude Code: records cwd / prompt / whether instruction files are visible from cwd, answers like the real CLI
const FAKE_CLAUDE = `#!/usr/bin/env node
const fs = require('fs'), path = require('path');
let prompt = ''; process.stdin.setEncoding('utf8'); process.stdin.on('data', d => prompt += d); process.stdin.on('end', () => {
  const cwd = process.cwd(), leaks = [];
  for (let d = cwd; ; d = path.dirname(d)) { for (const f of ['CLAUDE.md', 'AGENTS.md', '.git']) if (fs.existsSync(path.join(d, f))) leaks.push(path.join(d, f)); if (path.dirname(d) === d) break; }
  const schema = process.argv.includes('--json-schema');
  fs.appendFileSync(process.env.FAKE_CLI_LOG, JSON.stringify({ cwd, leaks, schema, prompt }) + '\\n');
  const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
  if (schema) {
    const done = prompt.includes('[tool result for call_');
    out({ type: 'result', is_error: false, structured_output: done ? { content: 'STEP4-VERIFIED', tool_calls: [] } : { content: 'checking', tool_calls: [{ name: 'run_terminal_command', arguments: { command: 'git log -1' } }] } });
  } else { out({ type: 'assistant', message: { content: [{ type: 'text', text: 'STEP2-PLAN: check HEAD' }] } }); out({ type: 'result', result: 'STEP2-PLAN: check HEAD' }); }
});
`;

// fake Gemini CLI: enforces folder trust like the real one (env GEMINI_CLI_TRUST_WORKSPACE=true, else refuse), records
// cwd and whether trust came with the call
const FAKE_GEMINI = `#!/usr/bin/env node
const fs = require('fs');
let prompt = ''; process.stdin.setEncoding('utf8'); process.stdin.on('data', d => prompt += d); process.stdin.on('end', () => {
  const trusted = process.env.GEMINI_CLI_TRUST_WORKSPACE === 'true';
  fs.appendFileSync(process.env.FAKE_CLI_LOG, JSON.stringify({ cli: 'gemini', cwd: process.cwd(), trusted, prompt }) + '\\n');
  if (!trusted) { process.stderr.write('Gemini CLI is not running in a trusted directory. To proceed, either use \`--skip-trust\`, set the \`GEMINI_CLI_TRUST_WORKSPACE=true\` environment variable, or trust this directory in interactive mode.\\n'); process.exit(55); }
  const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
  out({ type: 'message', role: 'assistant', content: 'GEMINI-REVIEW-OK' }); out({ type: 'result', status: 'success' });
});
`;

function mockBackend() {
  return http.createServer((req, res) => {
    let body = ''; req.on('data', d => (body += d)); req.on('end', () => {
      if (req.url.startsWith('/api/version')) return res.end('{"version":"mock"}');
      if (req.method === 'GET') { res.writeHead(404); return res.end('{}'); }
      const j = JSON.parse(body || '{}');
      if (req.url === '/api/chat') { // text steps / auxiliary answers
        const prompt = j.messages.map(m => m.content).join('\n'); seen.chat.push(prompt);
        const out = /STEP: \d+ of/.test(prompt) ? 'STEP1-SCOUT: repo found' : 'Workflow Smoke Test';
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
        res.write(JSON.stringify({ message: { content: out } }) + '\n'); return res.end(JSON.stringify({ done: true, done_reason: 'stop' }) + '\n');
      }
      if (req.url === '/v1/chat/completions') { // the intermediate API tool step (native function calling)
        seen.tools.push(j);
        const sys = j.messages[0].content, results = j.messages.filter(m => m.role === 'tool').map(m => m.tool_call_id);
        let msg;
        if (/FABRICATE/.test(sys)) msg = { role: 'assistant', content: FAKE_OUTPUT }; // text only, no tool calls
        else {
          const call = (id, cmd) => ({ role: 'assistant', content: '', tool_calls: [{ id, type: 'function', function: { name: 'run_terminal_command', arguments: JSON.stringify({ command: cmd }) } }] });
          msg = !results.includes('d1') ? call('d1', 'git rev-parse HEAD') : !results.includes('d2') ? call('d2', 'git status --porcelain') : { role: 'assistant', content: 'STEP3-DEV: HEAD abc123 (from tool d1)' };
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ choices: [{ message: msg, finish_reason: msg.tool_calls ? 'tool_calls' : 'stop' }] }));
      }
      res.writeHead(404); res.end('{}');
    });
  });
}
const call = async (method, p, b, headers = {}) => {
  const r = await fetch(`http://127.0.0.1:${port}${p}`, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${KEY}`, ...headers }, body: b ? JSON.stringify(b) : undefined });
  const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t; } return { status: r.status, body: j };
};
const api = async (method, p, b) => { const r = await call(method, p, b); if (r.status >= 300) throw new Error(`${method} ${p} -> ${r.status} ${JSON.stringify(r.body).slice(0, 300)}`); return r.body; };
const history = async () => { const h = await api('GET', '/api/history'); return Array.isArray(h) ? h : (h.runs || []); };
const cliLog = () => (fs.existsSync(CLI_LOG) ? fs.readFileSync(CLI_LOG, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []);
const cliCalls = () => cliLog().filter(c => c.cli !== 'gemini');
const geminiCalls = () => cliLog().filter(c => c.cli === 'gemini');
const freePort = () => new Promise(r => { const s = http.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const TOOLS = [{ type: 'function', function: { name: 'run_terminal_command', description: 'run a command', parameters: { type: 'object', properties: { command: { type: 'string' } } } } }];
let emp = {};

test.before(async () => {
  fs.mkdirSync(FAKE_BIN, { recursive: true }); fs.writeFileSync(path.join(FAKE_BIN, 'claude'), FAKE_CLAUDE, { mode: 0o755 }); fs.writeFileSync(path.join(FAKE_BIN, 'gemini'), FAKE_GEMINI, { mode: 0o755 });
  mock = mockBackend(); await new Promise(r => mock.listen(0, '127.0.0.1', r));
  const M = `http://127.0.0.1:${mock.address().port}`;
  port = await freePort();
  const work = path.join(base, 'work'); fs.mkdirSync(work, { recursive: true });
  fs.writeFileSync(path.join(work, 'CLAUDE.md'), '# SERVER REPO INSTRUCTIONS - must not reach client runs\n'); // the server's own repo
  const env = { ...process.env, PATH: `${FAKE_BIN}:${process.env.PATH}`, FAKE_CLI_LOG: CLI_LOG, CLIENT_ISOLATED_DIR: ISO,
    DATA_DIR: path.join(base, 'data'), AGENT_WORKDIR: work, PORT: String(port), HOST: '127.0.0.1', LOCAL_API_KEY: KEY,
    OLLAMA_BASE_URL: M + '/v1', NOTION_PROJECT_URL: '', N8N_WEBHOOK_URL: '', CONTINUE_MANAGER: '', AGENT_TOOL_MODEL: '',
    GEMINI_CLI_TRUST_WORKSPACE: 'true' }; // set on the server: must never reach a CLI call outside the isolated folder
  srv = spawn(process.execPath, [path.join(ROOT, 'server.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  srv.stdout.on('data', d => (log += d)); srv.stderr.on('data', d => (log += d));
  for (let i = 0; i < 100; i++) { try { await fetch(`http://127.0.0.1:${port}/api/health`); break; } catch { await new Promise(r => setTimeout(r, 100)); } }
  await api('PUT', '/api/settings', { autoMemory: false, useMemory: false, ollamaUrl: M + '/v1', webhookUrl: '' });
  emp.scout = await api('POST', '/api/employees', { type: 'ollama', name: 'Scout', model: 'mock-model', baseUrl: M + '/v1' });
  emp.arch = await api('POST', '/api/employees', { type: 'claude', name: 'Arch', model: 'sonnet' });
  emp.dev = await api('POST', '/api/employees', { type: 'ollama', name: 'Dev', model: 'mock-model', baseUrl: M + '/v1', fallback: 'none' });
  emp.gem = await api('POST', '/api/employees', { type: 'gemini', name: 'Gem', model: 'gemini-3.5-flash-lite', fallback: 'none' });
  emp.fab = await api('POST', '/api/employees', { type: 'ollama', name: 'Fab', model: 'mock-model', baseUrl: M + '/v1', fallback: 'none', role: 'FABRICATE' });
});
test.after(() => { if (srv) srv.kill(); if (mock) mock.close(); fs.rmSync(base, { recursive: true, force: true }); });

test('incident replay: intermediate API tool step executes real tools, the final tool step gets every output, CLIs stay isolated', async () => {
  assert.ok(log.includes(`client-workspace runs work in: ${ISO}`) && !/WARNING: instructions would load/.test(log), log.slice(0, 1500));
  const chain = await api('POST', '/api/chains', { name: 'smoke4', steps: [
    { employeeId: emp.scout.id, instruction: 'scout', input: 'request' },
    { employeeId: emp.arch.id, instruction: 'plan', input: 'request' },
    { employeeId: emp.dev.id, instruction: 'run read-only git commands', useClientTools: true, requires: ['client_tools'], input: 'request' },
    { employeeId: emp.arch.id, instruction: 'verify independently', useClientTools: true, requires: ['client_tools'], history: 'all', input: 'request' }] });
  // the chat already holds an earlier run's answer (stale) before the new request
  const msgs = [{ role: 'system', content: 'EDITOR RULES: read-only.' }, { role: 'user', content: 'first smoke test' },
    { role: 'assistant', content: 'STALE ANSWER FROM AN EARLIER RUN: HEAD deadbeef' }, { role: 'user', content: 'Perform a read-only smoke test.' }];
  const turn = async () => (await api('POST', '/v1/chat/completions', { model: 'chain:smoke4', messages: msgs, tools: TOOLS })).choices[0].message;
  const execute = (m, result) => { msgs.push({ role: 'assistant', content: m.content || null, tool_calls: m.tool_calls }); for (const c of m.tool_calls) msgs.push({ role: 'tool', tool_call_id: c.id, content: result(c) }); };

  const r1 = await turn(); assert.deepStrictEqual((r1.tool_calls || []).map(c => c.id), ['d1'], 'steps 1-2 ran, the intermediate API step asked the editor');
  execute(r1, () => 'abc123');
  const r2 = await turn(); assert.deepStrictEqual((r2.tool_calls || []).map(c => c.id), ['d2']);
  execute(r2, () => ' M app.js');
  const r3 = await turn(); // step 3 done -> step 4 (Claude CLI tool path) asks the editor
  assert.strictEqual((r3.tool_calls || []).length, 1); assert.ok(String(r3.content).includes('STEP3-DEV'));
  execute(r3, () => 'abc123 fix: thing');
  const r4 = await turn();
  assert.ok(!(r4.tool_calls || []).length, JSON.stringify(r4).slice(0, 300));

  // the intermediate API step: native tool definitions on every round, the real results, no stale chat turns
  const s3 = seen.tools.filter(j => /STEP: 3 of 4/.test(j.messages[0].content));
  assert.strictEqual(s3.length, 3, 'three native rounds');
  for (const j of s3) {
    assert.deepStrictEqual(j.tools.map(t => t.function.name), ['run_terminal_command'], 'native tool definitions every round');
    assert.ok(!j.messages.some(m => String(m.content || '').includes('STALE ANSWER')), "input 'request': no earlier chat turns, initial call and continuations");
    assert.ok(j.messages.some(m => m.role === 'user' && m.content === 'Perform a read-only smoke test.'));
  }
  assert.ok(s3[2].messages.some(m => m.role === 'tool' && m.tool_call_id === 'd1' && m.content === 'abc123'), 'real result went back');
  assert.ok(s3[0].messages[0].content.includes('ENGINE EVIDENCE for step 2'), 'the evidence for the previous step rides with its output');
  const ids = new Set(s3.map(j => (j.messages[0].content.match(/RUN_ID: (\S+)/) || [])[1])); assert.strictEqual(ids.size, 1);

  // the final tool step (Claude CLI tool path): every earlier output, the stale answer absent, isolated cwd
  const cli = cliCalls(), tool4 = cli.filter(c => c.schema);
  assert.ok(tool4.length >= 2, 'two tool turns of step 4');
  for (const c of tool4) {
    assert.ok(c.prompt.includes('STEP1-SCOUT') && c.prompt.includes('STEP2-PLAN') && c.prompt.includes('STEP3-DEV'), "history 'all' reaches the final tool step");
    assert.ok(!c.prompt.includes('STALE ANSWER'), "input 'request' also applies to the CLI tool path");
  }
  assert.ok(/ENGINE EVIDENCE: tool executions observed 2 \(ok 2/.test(tool4[0].prompt), 'step 4 sees the recorded executions of step 3');
  assert.ok(/run_terminal_command ok \{"command":"git rev-parse HEAD"\} -> abc123/.test(tool4[0].prompt), 'with the recorded arguments and the real result, so claims can be checked');
  for (const c of cli) {
    assert.strictEqual(c.cwd, fs.realpathSync(ISO), 'every CLI call of a client-workspace run works in the isolated folder');
    assert.deepStrictEqual(c.leaks, [], 'no CLAUDE.md / AGENTS.md / .git visible from there');
    assert.ok(!c.prompt.includes('SERVER REPO INSTRUCTIONS'));
  }

  // the report: identity, effective configuration, evidence, terminal status, client request
  const runs = await history(), root = runs.find(r => r.title && r.title.includes('smoke4') && !r.continuationOf);
  const rep = root.report;
  assert.strictEqual(rep.status, 'complete'); assert.strictEqual(root.workflowStatus, 'complete');
  assert.deepStrictEqual({ id: rep.workflow.id, name: rep.workflow.name }, { id: chain.id, name: 'smoke4' });
  assert.deepStrictEqual(rep.workflow.steps.map(s => [s.toolStep, s.history, s.input, s.requires.join()]),
    [[false, 'previous', 'request', ''], [false, 'previous', 'request', ''], [true, 'previous', 'request', 'client_tools'], [true, 'all', 'request', 'client_tools']]);
  assert.deepStrictEqual(rep.stages.map(s => s.status), ['done', 'done', 'done', 'done']);
  assert.deepStrictEqual(rep.stages[2].evidence, { observed: 2, ok: 2, failed: 0, awaiting: 0, okInferred: 2, failedInferred: 0 });
  assert.strictEqual(rep.stages[2].toolStep, true); assert.ok(rep.stages[2].capabilities.includes('client_tools'));
  assert.deepStrictEqual(rep.toolEvidence, { observed: 3, succeeded: 3, failed: 0, awaitingResult: 0 });
  assert.deepStrictEqual(rep.tools.map(t => [t.stage, t.status]), [[3, 'ok'], [3, 'ok'], [4, 'ok']]);
  assert.strictEqual(root.clientRequest.route, 'workflow'); assert.strictEqual(root.clientRequest.chainId, chain.id); assert.strictEqual(root.clientRequest.tools, 1);
});

test('a required-tool intermediate step that only writes fabricated output blocks the workflow; the verifier never runs', async () => {
  await api('POST', '/api/chains', { name: 'fab3', steps: [
    { employeeId: emp.scout.id, instruction: 'scout' },
    { employeeId: emp.fab.id, instruction: 'run git', useClientTools: true, requires: ['client_tools'] },
    { employeeId: emp.arch.id, instruction: 'verify', useClientTools: true, requires: ['client_tools'] }] });
  const before = cliCalls().length;
  const r = await api('POST', '/v1/chat/completions', { model: 'chain:fab3', messages: [{ role: 'user', content: 'smoke test' }], tools: TOOLS });
  const m = r.choices[0].message;
  assert.ok(!(m.tool_calls || []).length);
  assert.ok(/Workflow stopped after step 2 of 3 \(blocked\).*no successful tool execution was observed/s.test(m.content), m.content.slice(-400));
  assert.strictEqual(cliCalls().length, before, 'step 3 never ran');
  const root = (await history()).find(x => x.title && x.title.includes('fab3'));
  assert.strictEqual(root.report.stages[1].status, 'unverified'); assert.strictEqual(root.workflowStatus, 'blocked');
});

test('auxiliary (title-shaped) requests: configured routing, never a workflow run', async () => {
  await api('PUT', '/api/settings', { continueChain: (await api('GET', '/api/state')).chains.find(c => c.name === 'smoke4').id });
  const title = { model: 'chain:smoke4', messages: [{ role: 'user', content: 'Summarise in 4 words: a long chat about git' }], max_tokens: 16, stream: false };
  const count = async () => (await history()).length;

  // routing off (default): unchanged behaviour is covered elsewhere; here: on, but nobody to answer -> 409, nothing runs
  await api('PUT', '/api/settings', { auxRouting: { maxTokens: 64, employee: '' } });
  let n = await count(), c0 = seen.chat.length;
  let r = await call('POST', '/v1/chat/completions', title);
  assert.strictEqual(r.status, 409, JSON.stringify(r.body)); assert.strictEqual(r.body.error.type, 'auxiliary_not_routed');
  assert.strictEqual(await count(), n, 'no run started'); assert.strictEqual(seen.chat.length, c0);

  // with an employee: one direct answer, no workflow header, no context
  await api('PUT', '/api/settings', { auxRouting: { employee: emp.scout.id } });
  r = await call('POST', '/v1/chat/completions', title);
  assert.strictEqual(r.status, 200); assert.strictEqual(r.body.choices[0].message.content, 'Workflow Smoke Test');
  const p = seen.chat[seen.chat.length - 1];
  assert.ok(!/<workflow_run|STEP: \d+ of/.test(p), 'not a workflow step');
  const run = (await history()).find(x => x.auxiliary);
  assert.strictEqual(run.mode, 'single'); assert.strictEqual(run.clientRequest.route, 'auxiliary'); assert.strictEqual(run.clientRequest.maxTokens, 16);
  assert.ok(/max_tokens 16 <= 64/.test(run.clientRequest.why));

  // the same shape with tools is real editor work; the header can force either route
  r = await call('POST', '/v1/chat/completions', { ...title, model: 'chain:fab3' }, { 'X-Crew-Route': 'team' });
  assert.strictEqual(r.status, 200); assert.ok(!(await history()).find(x => x.title && x.title.includes('fab3') && x.auxiliary));
  r = await call('POST', '/v1/chat/completions', { model: 'x', messages: [{ role: 'user', content: 'anything' }] }, { 'X-Crew-Route': 'auxiliary' });
  assert.strictEqual(r.body.choices[0].message.content, 'Workflow Smoke Test');

  // configured pattern (user's own, nothing built in)
  await api('PUT', '/api/settings', { auxRouting: { maxTokens: 0, patterns: ['^Summarise in \\d+ words'] } });
  r = await call('POST', '/v1/chat/completions', { ...title, max_tokens: 500 });
  assert.strictEqual(r.body.choices[0].message.content, 'Workflow Smoke Test');
  const bad = await call('PUT', '/api/settings', { auxRouting: { patterns: ['(unclosed'] } });
  assert.strictEqual(bad.status, 400);
  await api('PUT', '/api/settings', { auxRouting: { maxTokens: 0, patterns: [], employee: '' }, continueChain: '' });
});

test('Gemini CLI in the isolated folder: trusted for that call only; other folders and planted config keep the trust check', async () => {
  await api('POST', '/api/chains', { name: 'gem2', steps: [{ employeeId: emp.scout.id, instruction: 'scout' }, { employeeId: emp.gem.id, instruction: 'review' }] });
  // client-workspace run (the failing smoke test): the Gemini step runs in the isolated folder, trusted for this call
  let before = geminiCalls().length;
  let r = await api('POST', '/v1/chat/completions', { model: 'chain:gem2', messages: [{ role: 'user', content: 'review the plan' }] });
  assert.ok(r.choices[0].message.content.includes('GEMINI-REVIEW-OK'), r.choices[0].message.content.slice(-400));
  let g = geminiCalls().slice(before);
  assert.strictEqual(g.length, 1); assert.strictEqual(g[0].cwd, fs.realpathSync(ISO)); assert.strictEqual(g[0].trusted, true);

  // a run in the server's own folder: no trust from CrewProxy (the server's GEMINI_CLI_TRUST_WORKSPACE is not inherited)
  before = geminiCalls().length;
  const st = await api('GET', '/api/state');
  const { runId } = await api('POST', '/api/run', { mode: 'single', employee: emp.gem.id, input: 'hello', projectId: st.projects.active });
  let run; for (let i = 0; i < 100; i++) { run = (await history()).find(x => x.id === runId); if (run && run.status !== 'running') break; await new Promise(res => setTimeout(res, 100)); }
  g = geminiCalls().slice(before);
  assert.strictEqual(g.length, 1); assert.notStrictEqual(g[0].cwd, fs.realpathSync(ISO)); assert.strictEqual(g[0].trusted, false, 'trust is never global');
  assert.strictEqual(run.status, 'error'); assert.ok(/not running in a trusted directory/.test(run.error), run.error);

  // workspace config planted in the isolated folder (e.g. by an earlier agent with write access): not trusted, fails closed
  fs.mkdirSync(path.join(ISO, '.gemini'), { recursive: true }); fs.writeFileSync(path.join(ISO, '.gemini', 'settings.json'), '{"mcpServers":{}}');
  try {
    before = geminiCalls().length;
    const bad = await call('POST', '/v1/chat/completions', { model: 'chain:gem2', messages: [{ role: 'user', content: 'review again' }] });
    g = geminiCalls().slice(before);
    assert.ok(g.length >= 1 && g.every(c => c.trusted === false));
    assert.strictEqual(bad.status, 500); assert.ok(/not running in a trusted directory/.test(bad.body.error.message));
    assert.ok(log.includes('holds .gemini - not trusted for this call'));
  } finally { fs.rmSync(path.join(ISO, '.gemini'), { recursive: true, force: true }); }
});

test('Continue title request replay (no tools, max_tokens 16, stream false): routing off -> workflow, and the run says why', async () => {
  await api('PUT', '/api/settings', { auxRouting: { maxTokens: 0, patterns: [], employee: '' } });
  const title = { model: 'chain:gem2', stream: false, max_tokens: 16, messages: [{ role: 'user', content: 'Given the following... please reply with a title for the chat that is 3-4 words in length' }] };
  await api('POST', '/v1/chat/completions', title);
  let run = (await history()).filter(x => x.clientRequest && x.clientRequest.maxTokens === 16 && !x.auxiliary).pop();
  assert.strictEqual(run.clientRequest.route, 'workflow');
  assert.ok(/auxiliary routing is off/.test(run.clientRequest.notAuxiliary), run.clientRequest.notAuxiliary);
  assert.ok(/\[route\] chain:gem2: tools=0 max_tokens=16 stream=false -> workflow \(not auxiliary: auxiliary routing is off/.test(log));

  // the same saved shape with routing configured (limit >= 16 + an employee): one direct answer, no workflow
  await api('PUT', '/api/settings', { auxRouting: { maxTokens: 64, employee: emp.scout.id } });
  const n = (await history()).length;
  const r = await api('POST', '/v1/chat/completions', title);
  assert.strictEqual(r.choices[0].message.content, 'Workflow Smoke Test');
  const runs = await history(); assert.strictEqual(runs.length, n + 1);
  run = runs.find(x => x.auxiliary && x.clientRequest.model === 'chain:gem2');
  assert.strictEqual(run.mode, 'single'); assert.ok(/max_tokens 16 <= 64/.test(run.clientRequest.why));
  // a limit below the request's max_tokens does not match, and says so
  await api('PUT', '/api/settings', { auxRouting: { maxTokens: 8 } });
  await api('POST', '/v1/chat/completions', title);
  run = (await history()).filter(x => x.clientRequest && x.clientRequest.maxTokens === 16 && !x.auxiliary).pop();
  assert.ok(/no rule matched \(max_tokens 16, limit 8/.test(run.clientRequest.notAuxiliary), run.clientRequest.notAuxiliary);
  await api('PUT', '/api/settings', { auxRouting: { maxTokens: 0, patterns: [], employee: '' } });
});
