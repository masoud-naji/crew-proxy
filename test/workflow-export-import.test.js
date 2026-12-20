'use strict';
// Workflow JSON export / import round trip, import validation, per-step attachment delivery in a real workflow run,
// and active-chat-file entries left by older versions (no id / no stored content). The real server.js with a temp
// DATA_DIR and a mock model backend; generic names only. Run: node --test test/*.test.js
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const base = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-wfjson-'));
const KEY = 'wfjson-key';
const prompts = [];
let srv = null, mock = null, port = 0, log = '';

function mockBackend() {
  return http.createServer((req, res) => {
    let body = ''; req.on('data', d => (body += d)); req.on('end', () => {
      if (req.method === 'POST' && req.url === '/api/chat') {
        prompts.push(JSON.parse(body).messages.map(m => m.content).join('\n'));
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
        res.write(JSON.stringify({ message: { content: `RESULT OF CALL ${prompts.length}: the work is complete and described here in full.` } }) + '\n');
        return res.end(JSON.stringify({ done: true }) + '\n');
      }
      res.writeHead(404); res.end('{}');
    });
  });
}
const req = async (method, p, b, { auth = true, raw = false } = {}) => {
  const r = await fetch(`http://127.0.0.1:${port}${p}`, { method, headers: { ...(b ? { 'Content-Type': 'application/json' } : {}), ...(auth ? { Authorization: `Bearer ${KEY}` } : {}) },
    body: b ? JSON.stringify(b) : undefined });
  if (raw) return { status: r.status, headers: r.headers, text: await r.text() };
  const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t; } return { status: r.status, j };
};
const ok = async (...a) => { const r = await req(...a); assert.ok(r.status < 300, `${a[0]} ${a[1]} -> ${r.status} ${JSON.stringify(r.j).slice(0, 300)}`); return r.j; };
const freePort = () => new Promise(r => { const s = http.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const strip = (d) => { const { exportedAt, ...rest } = d; return rest; };
let A, B; // employees

test.before(async () => {
  mock = mockBackend(); await new Promise(r => mock.listen(0, '127.0.0.1', r));
  const M = `http://127.0.0.1:${mock.address().port}`;
  port = await freePort();
  const data = path.join(base, 'data'); fs.mkdirSync(data, { recursive: true });
  // active chat files written by an older version: one without an id, one whose content was never stored
  fs.writeFileSync(path.join(data, 'session-files.json'), JSON.stringify([
    { kind: 'text', name: 'legacy.md', size: 12, chars: 12, truncated: false, text: '# legacy doc', at: 1 },
    { id: 'att_nocontent', kind: 'text', name: 'lost.json', size: 10, chars: 10, at: 2 },
  ]));
  const env = { ...process.env, DATA_DIR: data, AGENT_WORKDIR: path.join(base, 'work'), PORT: String(port), HOST: '127.0.0.1', LOCAL_API_KEY: KEY,
    OLLAMA_BASE_URL: M + '/v1', N8N_WEBHOOK_URL: '', NOTION_PROJECT_URL: '', NOTION_PULL_URL: '', ATTACH_MAX_CHARS: '3000', REQUEST_LOG_FILE: path.join(base, 'requests.log') };
  fs.mkdirSync(env.AGENT_WORKDIR, { recursive: true });
  srv = spawn(process.execPath, [path.join(ROOT, 'server.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  srv.stdout.on('data', d => (log += d)); srv.stderr.on('data', d => (log += d));
  for (let i = 0; i < 100; i++) { try { await fetch(`http://127.0.0.1:${port}/api/health`); break; } catch { await new Promise(r => setTimeout(r, 100)); } }
  const st = await ok('GET', '/api/state');
  for (const e of st.employees) await ok('DELETE', '/api/employees/' + e.id);
  for (const c of st.chains) await ok('DELETE', '/api/chains/' + c.id);
  await ok('PUT', '/api/settings', { autoMemory: false, useMemory: false, webhookUrl: '' });
  A = await ok('POST', '/api/employees', { type: 'ollama', name: 'Planner', model: 'mock-a', role: 'plans' });
  B = await ok('POST', '/api/employees', { type: 'ollama', name: 'Builder', model: 'mock-b' });
});
test.after(() => { if (srv) srv.kill(); if (mock) mock.close(); fs.rmSync(base, { recursive: true, force: true }); });

const FULL_STEPS = () => [
  { employeeId: A.id, instruction: 'Plan it.\n\nLine 2 with "quotes", <tags> and متن فارسی.', attachments: ['*.md', 'spec.json'], context: ['external'], input: 'request', memory: true },
  { employeeId: B.id, instruction: 'Build it.', useClientTools: true, requires: ['tools', 'local_workspace'], onMissing: 'skip', maxToolRounds: 12, temperature: 0.4, history: 'all', attachments: 'all', context: 'all', memory: false },
  { employeeId: A.id, instruction: 'Review.', history: 'none', attachments: 'none', context: 'none' },
  { employeeId: B.id, instruction: '' },
];

test('export carries every step setting; export -> import -> export round-trips without loss', async () => {
  const saved = await ok('POST', '/api/chains', { name: 'Full Flow', steps: FULL_STEPS() });
  const ex = await req('GET', `/api/chains/${saved.id}/export?download=1`, null, { raw: true });
  assert.strictEqual(ex.status, 200);
  assert.match(ex.headers.get('content-disposition'), /^attachment; filename="Full Flow\.workflow\.json"/);
  assert.strictEqual(ex.headers.get('cache-control'), 'no-store');
  const doc = JSON.parse(ex.text);
  assert.strictEqual(doc.schema, 'crewproxy.workflow'); assert.strictEqual(doc.schemaVersion, 2); assert.strictEqual(doc.name, 'Full Flow');
  const want = FULL_STEPS().map(s => ({ ...s, employeeName: s.employeeId === A.id ? 'Planner' : 'Builder' }));
  assert.deepStrictEqual(doc.steps, want, 'every step: order, employee reference, full instruction and all settings');
  assert.deepStrictEqual(doc.employees, [{ id: A.id, name: 'Planner', type: 'ollama', role: 'plans', model: 'mock-a' }, { id: B.id, name: 'Builder', type: 'ollama', model: 'mock-b' }]);
  assert.ok(!JSON.stringify(doc).match(/apiKey|keys/i), 'no keys in the export');
  // import under another name (no editing) -> identical steps; export again -> identical document
  const imp = await ok('POST', '/api/chains/import', { ...doc, name: 'Full Flow Copy' });
  assert.deepStrictEqual(imp.warnings, []);
  assert.deepStrictEqual(imp.steps, (await ok('GET', '/api/state')).chains.find(c => c.id === saved.id).steps);
  const doc2 = await ok('GET', `/api/chains/${imp.id}/export`);
  assert.deepStrictEqual(strip(doc2), { ...strip(doc), name: 'Full Flow Copy' });
  // import over the same name replaces it, still identical
  const again = await ok('POST', '/api/chains/import', doc);
  assert.strictEqual(again.id, saved.id);
  assert.deepStrictEqual(strip(await ok('GET', `/api/chains/${saved.id}/export`)), strip(doc));
});

test('import resolves employees by id first, then by name; older documents still import', async () => {
  const saved = await ok('POST', '/api/chains', { name: 'Ref Flow', steps: [{ employeeId: A.id, instruction: 'x' }] });
  const doc = await ok('GET', `/api/chains/${saved.id}/export`);
  await ok('PUT', '/api/employees/' + A.id, { ...A, name: 'Planner Renamed' }); // the document still says "Planner"
  try {
    const imp = await ok('POST', '/api/chains/import', { ...doc, name: 'Ref Flow 2' });
    assert.strictEqual(imp.steps[0].employeeId, A.id, 'the id wins over a stale name');
    const legacy = await ok('POST', '/api/chains/import', { name: 'Legacy Flow', steps: [{ employeeName: 'builder', instruction: 'go' }, { employee: 'Planner Renamed', instruction: 'check' }] });
    assert.deepStrictEqual(legacy.steps, [{ employeeId: B.id, instruction: 'go' }, { employeeId: A.id, instruction: 'check' }]);
    const foreign = await ok('POST', '/api/chains/import', { name: 'Foreign Ids', steps: [{ employeeId: 'emp_other_install', employeeName: 'Builder', instruction: 'go' }] });
    assert.strictEqual(foreign.steps[0].employeeId, B.id, 'an id from another installation falls back to the name');
    const miss = await req('POST', '/api/chains/import', { name: 'Missing', steps: [{ employeeName: 'Nobody', instruction: 'x' }] });
    assert.strictEqual(miss.status, 400); assert.match(miss.j.error, /Employee not found → step 1: "Nobody"/);
  } finally { await ok('PUT', '/api/employees/' + A.id, { ...A, name: 'Planner' }); }
});

test('import validation: unsupported schema / version are refused, values it cannot keep come back as warnings', async () => {
  const step = { employeeName: 'Builder', instruction: 'x' };
  assert.strictEqual((await req('POST', '/api/chains/import', { schemaVersion: 99, name: 'V', steps: [step] })).status, 400);
  assert.strictEqual((await req('POST', '/api/chains/import', { schema: 'other.thing', name: 'V', steps: [step] })).status, 400);
  assert.strictEqual((await req('POST', '/api/chains/import', [step])).status, 400);
  assert.strictEqual((await req('POST', '/api/chains/import', { name: 'V', steps: [] })).status, 400);
  const r = await ok('POST', '/api/chains/import', { schemaVersion: 1, name: 'Warned', steps: [{ ...step, history: 'everything', memory: 'yes', maxToolRounds: 500, temperature: 3, attachments: ['ok.md', ''], colour: 'red' }] });
  assert.deepStrictEqual(r.steps, [{ employeeId: B.id, instruction: 'x', attachments: ['ok.md'] }]);
  for (const k of ['history', 'memory', 'maxToolRounds', 'temperature', 'attachments', 'unknown field "colour"']) assert.ok(r.warnings.some(w => w.includes(k)), `warning about ${k}: ${r.warnings.join(' | ')}`);
});

test('export needs auth and an existing workflow', async () => {
  const c = (await ok('GET', '/api/state')).chains[0];
  assert.strictEqual((await req('GET', `/api/chains/${c.id}/export`, null, { auth: false })).status, 401);
  assert.strictEqual((await req('GET', '/api/chains/chain_nope/export')).status, 404);
});

test('a workflow run delivers attached files per step, in full, and records what each step received', async () => {
  const st = await ok('GET', '/api/state');
  await ok('POST', '/api/session-files', { filename: 'spec.json', content: { goal: 'G', items: ['a', 'b'] } });
  await ok('POST', '/api/session-files', { filename: 'notes.md', content: 'NOTES ' + 'n'.repeat(2000) });
  await ok('POST', '/api/session-files', { filename: 'huge.txt', content: 'H'.repeat(4000) }); // over ATTACH_MAX_CHARS (3000)
  const files = (await ok('GET', '/api/session-files')).files;
  const ch = await ok('POST', '/api/chains', { name: 'Run Flow', steps: [
    { employeeId: A.id, instruction: 'Step one.', attachments: ['spec.json'] },
    { employeeId: B.id, instruction: 'Step two.', attachments: 'none' },
    { employeeId: A.id, instruction: 'Step three.' } ] });
  const n = prompts.length;
  const { runId } = await ok('POST', '/api/run', { mode: 'workflow', chain: ch.id, input: 'Do the work.', projectId: st.projects.active });
  let run;
  for (let i = 0; i < 100; i++) { run = (await ok('GET', '/api/history')).find(r => r.id === runId); if (run && run.status !== 'running') break; await new Promise(r => setTimeout(r, 100)); }
  assert.strictEqual(run.status, 'done', log.slice(-800));
  const p = prompts.slice(n);
  assert.strictEqual(p.length, 3);
  const content = async (name) => (await ok('GET', `/api/session-files/${files.find(f => f.name === name).id}`)).content;
  const spec = await content('spec.json'), notes = await content('notes.md'), huge = await content('huge.txt');
  assert.ok(p[0].includes(`<attached_file name="spec.json">\n${spec}\n</attached_file>`) && !p[0].includes(notes));
  assert.match(p[0], /- notes\.md \(\d+ chars\)/);
  assert.ok(!p[1].includes(spec) && !p[1].includes(notes) && /- spec\.json/.test(p[1]), 'step 2: no file content, files named');
  for (const x of [spec, notes, huge]) assert.ok(p[2].includes(x), 'step 3 (default): every file in full');
  assert.strictEqual(p[2].split(spec).length - 1, 1, 'each file once per step (no copy inside the input as well)');
  const cx = run.report.stages.map(s => s.context);
  assert.deepStrictEqual(cx.map(c => c.attachments.map(a => a.name)), [['spec.json'], [], ['legacy.md', 'spec.json', 'notes.md', 'huge.txt']]);
  assert.ok(cx[2].attachments.find(a => a.name === 'huge.txt').truncatedAtAttach);
  assert.ok(run.messages.some(m => m.kind === 'system' && m.key === 'sys_att_truncated' && m.params.name === 'huge.txt' && m.params.chars === 4000), 'the cut file is named in the run');
  assert.ok(run.messages.some(m => m.kind === 'system' && m.key === 'sys_att_unavailable' && m.params.name === 'lost.json'), 'a file without stored content is named, not sent');
  assert.ok(!p.some(x => x.includes('<attached_file name="lost.json">')), 'never sent as an empty / "undefined" body');
});

test('files from older versions: an entry without an id gets one; one without stored content gives a clear 410', async () => {
  const files = (await ok('GET', '/api/session-files')).files;
  const legacy = files.find(f => f.name === 'legacy.md'), lost = files.find(f => f.name === 'lost.json');
  assert.match(legacy.id, /^att_\w+$/); assert.strictEqual(legacy.available, true);
  assert.strictEqual((await ok('GET', `/api/session-files/${legacy.id}`)).content, '# legacy doc');
  const onDisk = JSON.parse(fs.readFileSync(path.join(base, 'data', 'session-files.json'), 'utf8'));
  assert.strictEqual(onDisk.find(f => f.name === 'legacy.md').id, legacy.id, 'the id is persisted');
  assert.strictEqual(lost.available, false);
  for (const u of [`/api/session-files/${lost.id}`, `/api/session-files/${lost.id}/content?download=1`]) {
    const r = await req('GET', u); assert.strictEqual(r.status, 410); assert.match(r.j.error, /content of "lost\.json" was not stored/);
  }
  const stale = await req('GET', '/api/session-files/att_replaced000');
  assert.strictEqual(stale.status, 404); assert.match(stale.j.error, /removed or replaced/);
  const st = await ok('GET', '/api/state');
  assert.deepStrictEqual((await ok('GET', `/api/session-files?project=${st.projects.active}`)).files.map(f => f.id), files.map(f => f.id));
  assert.strictEqual((await req('GET', '/api/session-files?project=prj_unknown')).status, 404);
});

test('UI: Export JSON sits next to Import JSON; new step settings have English and Persian labels', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  assert.match(html, /id="chainImport">Import JSON<\/button>\s*<button class="auto sm" id="chainExport"[^>]*>Export JSON<\/button>/);
  for (const k of ['so_hist_none', 'so_in_full', 'so_in_req', 'so_att_def', 'so_att_all', 'so_att_none', 'so_att_pick', 'so_att_ph', 'so_ctx_def', 'so_ctx_all', 'so_ctx_ext',
    'so_ctx_struct', 'so_ctx_none', 'so_mem_title', 'exp_title', 'exp_none', 'imp_warn', 'fp_gone', 'sys_att_truncated', 'sys_att_unavailable'])
    assert.strictEqual((html.match(new RegExp(`\\b${k}:'`, 'g')) || []).length, 2, `${k} in en and fa`);
});
