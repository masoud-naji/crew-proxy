'use strict';
// End-to-end, external context: the real server.js with a temp DATA_DIR, a mock n8n Notion webhook and a mock model
// backend that records exactly what every step / tool round receives. This test acts as the editor (Continue).
//   - a source that paginates: every page is fetched and the complete document reaches every step, the tool step's
//     continuation rounds and the step after it; ids / tasks from the source reach them verbatim
//   - a source that cuts the document and ignores the cursor (marks it incomplete): every step is told so
//   - "require complete" / "fresh" policies: the run does not start, nothing is substituted
//   - cached / stale / legacy (no metadata) copies are labelled as such
//   - an attached copy of the same document is delivered once; a fresh policy re-pulls it
//   - contextPolicy round-trips through export / import
// Isolated: ephemeral ports, temp folders (also for the panel's own Notion cache copy), no webhooks, no paid models.
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const base = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-ctx-'));
const DATA = path.join(base, 'data');
const KEY = 'ctx-key';
const seen = { chat: [], tools: [], n8n: [] };
const n8n = { down: new Set(), version: 1 };
let srv = null, mock = null, port = 0, log = '';

const PAGE1 = '# Project Roadmap\n### CURRENT scope\n- Requirement R1: keep the public API stable.\n- Restriction: no deploy without owner approval.\n' + 'History line A.\n'.repeat(40);
const PAGE2 = '### Older history (page 2)\n- Approval condition: owner signs off the migration.\n' + 'History line B.\n'.repeat(40);
const META = { schemaVersion: 1, pageId: 'page-123', title: 'Project Roadmap', properties: { Status: 'In Progress' }, tasks: ['task-1', 'task-2'] };
function n8nAnswer(name, cursor) {
  if (n8n.down.has(name)) return [502, { error: 'upstream down' }];
  if (name === 'PagedProj') return cursor === 'c2' ? [200, { ...META, report: PAGE2, truncated: false, pagination: { hasMore: false, nextCursor: null } }]
    : [200, { ...META, report: PAGE1, truncated: true, blockCount: 100, pagination: { hasMore: true, nextCursor: 'c2' }, hasNestedBlocks: true }];
  // cuts at 100 blocks and ignores ?cursor= (always the first page)
  if (['CutProj', 'StrictProj', 'FileProj'].includes(name)) return [200, { ...META, pageId: 'page-' + name, report: PAGE1, truncated: true, blockCount: 100, characterCount: PAGE1.length, pagination: { hasMore: true, nextCursor: 'c2' }, hasNestedBlocks: true }];
  if (name === 'FreshProj') return [200, { pageId: 'page-fresh', report: `FRESH DOC version ${n8n.version}\n` + 'Body line.\n'.repeat(30), truncated: false, pagination: { hasMore: false } }];
  return [404, { error: 'no such project' }];
}
function mockBackend() {
  return http.createServer((req, res) => {
    let body = ''; req.on('data', d => (body += d)); req.on('end', () => {
      const u = new URL(req.url, 'http://x');
      if (req.method === 'GET' && u.pathname === '/notion') {
        seen.n8n.push(u.search);
        const [st, j] = n8nAnswer(u.searchParams.get('name'), u.searchParams.get('cursor'));
        res.writeHead(st, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify(j));
      }
      if (req.method === 'GET') { res.writeHead(404); return res.end('{}'); }
      const j = JSON.parse(body || '{}');
      if (u.pathname === '/api/chat') { // text steps
        seen.chat.push(j.messages.map(m => m.content).join('\n'));
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
        res.write(JSON.stringify({ message: { content: 'TEXT STEP DONE\nSTATUS: COMPLETE' } }) + '\n'); return res.end(JSON.stringify({ done: true, done_reason: 'stop' }) + '\n');
      }
      if (u.pathname === '/v1/chat/completions') { // client-tool steps
        seen.tools.push(j);
        const done = j.messages.some(m => m.role === 'tool');
        const msg = done ? { role: 'assistant', content: 'TOOL STEP DONE' }
          : { role: 'assistant', content: '', tool_calls: [{ id: 'call_' + seen.tools.length, type: 'function', function: { name: 'run', arguments: '{"command":"pwd"}' } }] };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ choices: [{ message: msg, finish_reason: done ? 'stop' : 'tool_calls' }] }));
      }
      res.writeHead(404); res.end('{}');
    });
  });
}
const call = async (method, p, b, headers = {}) => {
  const r = await fetch(`http://127.0.0.1:${port}${p}`, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${KEY}`, ...headers }, body: b ? JSON.stringify(b) : undefined });
  const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t; } return { status: r.status, j };
};
const api = async (...a) => { const r = await call(...a); if (r.status >= 300) throw new Error(`${a[0]} ${a[1]} -> ${r.status} ${JSON.stringify(r.j).slice(0, 400)}`); return r.j; };
const freePort = () => new Promise(r => { const s = http.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const TOOLS = [{ type: 'function', function: { name: 'run', description: 'run a command', parameters: { type: 'object', properties: { command: { type: 'string' } } } } }];
const runs = async () => { const h = await api('GET', '/api/history'); return Array.isArray(h) ? h : (h.runs || []); };
const sysKeys = (run) => run.messages.filter(m => m.kind === 'system').map(m => m.key);
let E = {}; // employees

test.before(async () => {
  mock = mockBackend(); await new Promise(r => mock.listen(0, '127.0.0.1', r));
  const M = `http://127.0.0.1:${mock.address().port}`;
  port = await freePort();
  fs.mkdirSync(path.join(DATA, 'notion-cache'), { recursive: true });
  // a cache written by an older version (no metadata) and one older than the stale limit
  fs.writeFileSync(path.join(DATA, 'notion-cache', 'legacyproj.json'), JSON.stringify({ project: 'LegacyProj', report: 'LEGACY DOC\n' + 'x line\n'.repeat(30), fetchedAt: new Date().toISOString(), savedAt: new Date().toISOString() }));
  const old = new Date(Date.now() - 3 * 86400e3).toISOString();
  fs.writeFileSync(path.join(DATA, 'notion-cache', 'staleproj.json'), JSON.stringify({ project: 'StaleProj', report: 'STALE DOC\n' + 'y line\n'.repeat(30), fetchedAt: old, savedAt: old, meta: { truncated: false }, completeness: 'complete' }));
  const env = { ...process.env, DATA_DIR: DATA, AGENT_WORKDIR: path.join(base, 'work'), PORT: String(port), HOST: '127.0.0.1', LOCAL_API_KEY: KEY,
    OLLAMA_BASE_URL: M + '/v1', NOTION_PROJECT_URL: M + '/notion', NOTION_PULL_URL: '', N8N_AUTOMATION_TOKEN: 'mock', N8N_WEBHOOK_URL: '', NOTION_REPO_DIRS: '',
    NOTION_PROJECTS: 'PagedProj,CutProj,StrictProj,FreshProj,FileProj,LegacyProj,StaleProj', NOTION_SELF_CACHE_FILE: path.join(base, 'self-cache.json'), NOTION_STALE_HOURS: '24' };
  fs.mkdirSync(env.AGENT_WORKDIR, { recursive: true });
  srv = spawn(process.execPath, [path.join(ROOT, 'server.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  srv.stdout.on('data', d => (log += d)); srv.stderr.on('data', d => (log += d));
  for (let i = 0; i < 100; i++) { try { await fetch(`http://127.0.0.1:${port}/api/health`); break; } catch { await new Promise(r => setTimeout(r, 100)); } }
  await api('PUT', '/api/settings', { autoMemory: false, useMemory: false, ollamaUrl: M + '/v1', webhookUrl: '' });
  for (const n of ['Tooler', 'Writer']) E[n] = await api('POST', '/api/employees', { type: 'ollama', name: n, model: 'mock-model', baseUrl: M + '/v1', fallback: 'none' });
});
test.after(() => { if (srv) srv.kill(); if (mock) mock.close(); fs.rmSync(base, { recursive: true, force: true }); });

// tool step -> text step -> tool step (all with external context), like a real development workflow
const chainOf = async (name, contextPolicy) => api('POST', '/api/chains', { name, ...(contextPolicy ? { contextPolicy } : {}), steps: [
  { employeeId: E.Tooler.id, instruction: 'inspect', useClientTools: true, requires: ['client_tools'], context: ['external'] },
  { employeeId: E.Writer.id, instruction: 'plan', context: ['external', 'structure'] },
  { employeeId: E.Tooler.id, instruction: 'apply', useClientTools: true, context: ['external'] }] });
// drives a chain like Continue does: every tool call is executed until the final answer
async function drive(chain, text, headers) {
  const msgs = [{ role: 'system', content: 'EDITOR RULES' }, { role: 'user', content: text }];
  for (let i = 0; i < 8; i++) {
    const r = await call('POST', '/v1/chat/completions', { model: 'chain:' + chain, messages: msgs, tools: TOOLS }, headers);
    assert.strictEqual(r.status, 200, JSON.stringify(r.j).slice(0, 300));
    const m = r.j.choices[0].message;
    if (!(m.tool_calls || []).length) return m.content;
    msgs.push({ role: 'assistant', content: m.content || null, tool_calls: m.tool_calls });
    for (const c of m.tool_calls) msgs.push({ role: 'tool', tool_call_id: c.id, content: '/repo' });
  }
  throw new Error('too many rounds');
}
const since = (n) => ({ chat: seen.chat.slice(n.chat), tools: seen.tools.slice(n.tools).map(j => j.messages[0].content) });
const mark = () => ({ chat: seen.chat.length, tools: seen.tools.length });

test('a paginating source: the complete document (all pages, ids, tasks) reaches every step, tool round and continuation', async () => {
  await chainOf('ctx-paged');
  const m0 = mark(), n0 = seen.n8n.length;
  const out = await drive('ctx-paged', 'Continue work on project PagedProj');
  assert.match(out, /TOOL STEP DONE/);
  assert.deepStrictEqual(seen.n8n.slice(n0).map(q => new URLSearchParams(q).get('cursor')), [null, 'c2'], 'page 2 requested with the cursor');
  const got = since(m0), all = [...got.tools, ...got.chat];
  assert.strictEqual(got.tools.length, 4, 'tool step 1: 2 rounds, tool step 3: 2 rounds'); assert.strictEqual(got.chat.length, 1);
  for (const p of all) {
    assert.ok(p.includes('Requirement R1: keep the public API stable.') && p.includes('Approval condition: owner signs off the migration.'), 'both pages');
    assert.match(p, /<live_notion_status project="PagedProj" source="notion-live" freshness="fresh" completeness="complete"[^>]* id="page-123"/);
    assert.ok(p.includes('"tasks":["task-1","task-2"]') && p.includes('"pageId":"page-123"'), 'canonical ids and tasks verbatim');
    assert.ok(!p.includes('CONTEXT WARNING'));
    assert.strictEqual((p.match(/Requirement R1/g) || []).length, 1, 'one copy');
  }
  const run = (await runs()).find(r => r.report && r.report.workflow && r.report.workflow.name === 'ctx-paged' && !r.continuationOf);
  assert.deepStrictEqual(run.report.stages.map(s => s.context.externalDocs && s.context.externalDocs[0].completeness), ['complete', 'complete', 'complete']);
  assert.strictEqual(run.report.externalContext.documents[0].freshness, 'fresh');
});

test('a source that cuts the document and ignores the cursor: marked incomplete everywhere, never presented as whole', async () => {
  await chainOf('ctx-cut');
  const m0 = mark(), n0 = seen.n8n.length;
  await drive('ctx-cut', 'Continue work on project CutProj');
  assert.strictEqual(seen.n8n.length - n0, 2, 'one cursor attempt, then stop (the source returned page 1 again)');
  const got = since(m0);
  for (const p of [...got.tools, ...got.chat]) {
    assert.match(p, /completeness="incomplete"/);
    assert.match(p, /CONTEXT WARNING - INCOMPLETE DOCUMENT: its source reports that this copy is cut \(truncated: true, more pages exist, 100 blocks returned, [^)]*has nested blocks, the source does not support the cursor parameter/);
    assert.ok(p.includes('"pageId":"page-CutProj"'));
  }
  const run = (await runs()).find(r => r.report && r.report.workflow && r.report.workflow.name === 'ctx-cut' && !r.continuationOf);
  assert.ok(sysKeys(run).includes('sys_ctx_incomplete'), 'named in the run');
  assert.strictEqual(run.report.stages[0].context.externalDocs[0].completeness, 'incomplete');
});

test('"require complete": an incomplete document stops the run before any model call', async () => {
  const ch = await chainOf('ctx-strict', { requireComplete: true });
  assert.deepStrictEqual(ch.contextPolicy, { requireComplete: true });
  const m0 = mark();
  const out = await drive('ctx-strict', 'Continue work on project StrictProj');
  assert.match(out, /The run was not started: this run requires complete context/);
  assert.match(out, /"StrictProj": complete context is required, but the source reports it as incomplete/);
  assert.deepStrictEqual(since(m0), { chat: [], tools: [] }, 'no model was called');
});

test('fresh policy / header: a failed fetch is never replaced by the cache; cache policy labels cached and stale copies', async () => {
  await api('POST', '/api/notion-cache/sync', { name: 'FreshProj' }); // cached version 1
  assert.ok(fs.existsSync(path.join(base, 'self-cache.json')) && fs.existsSync(path.join(DATA, 'notion-cache', 'freshproj.json')), 'caches written in the temp folders');
  n8n.version = 2;
  await chainOf('ctx-fresh', { freshness: 'fresh' });
  let m0 = mark();
  await drive('ctx-fresh', 'Continue work on project FreshProj');
  for (const p of since(m0).tools) assert.ok(p.includes('FRESH DOC version 2') && !p.includes('version 1') && /freshness="fresh" completeness="complete"/.test(p));
  n8n.down.add('FreshProj');
  m0 = mark();
  let out = await drive('ctx-fresh', 'Continue work on project FreshProj');
  assert.match(out, /"FreshProj": it could not be fetched \(HTTP 502\)/); assert.match(out, /Nothing was substituted/);
  assert.deepStrictEqual(since(m0), { chat: [], tools: [] });
  // no workflow policy, but the request header asks for fresh context
  await chainOf('ctx-plain');
  out = await drive('ctx-plain', 'Continue work on project FreshProj', { 'X-Crew-Context': 'fresh' });
  assert.match(out, /The run was not started: this run requires fresh context/);
  // cache allowed: the cached copy (version 2, saved by the fresh run) is used and labelled cached
  m0 = mark();
  await drive('ctx-plain', 'Continue work on project FreshProj');
  const p = since(m0).tools[0];
  assert.ok(p.includes('FRESH DOC version 2'));
  assert.match(p, /source="local-cache" freshness="cached" completeness="complete"/); assert.match(p, /CONTEXT NOTE: cached copy/);
  // stale and legacy copies
  m0 = mark();
  await drive('ctx-plain', 'Status of project StaleProj and project LegacyProj');
  const q = since(m0).tools[0];
  assert.match(q, /project="StaleProj" source="local-cache" freshness="stale" completeness="complete"/); assert.match(q, /CONTEXT WARNING - STALE COPY/);
  assert.match(q, /project="LegacyProj" source="local-cache" freshness="cached" completeness="unknown"/); assert.match(q, /did not report whether this document is complete/);
  const run = (await runs()).filter(r => r.report && r.report.workflow && r.report.workflow.name === 'ctx-plain' && !r.continuationOf).pop();
  assert.ok(sysKeys(run).includes('sys_ctx_stale') && sysKeys(run).includes('sys_ctx_unknown'));
  n8n.down.delete('FreshProj');
});

test('attached copy of the same document: marked incomplete, delivered once where the document is given, re-pulled when fresh is required', async () => {
  const st = await api('GET', '/api/state');
  const a = await api('POST', '/api/notion/attach', { name: 'FileProj', projectId: st.projects.active });
  assert.strictEqual(a.file.completeness, 'incomplete'); assert.match(a.file.detail, /truncated: true/);
  const chip = (await api('GET', '/api/session-files')).files.find(f => f.name === 'notion-context.json');
  assert.strictEqual(chip.completeness, 'incomplete', 'the panel chip can show it');
  await api('POST', '/api/chains', { name: 'ctx-file', steps: [
    { employeeId: E.Writer.id, instruction: 'with context', attachments: 'all', context: ['external'] },
    { employeeId: E.Writer.id, instruction: 'files only', attachments: 'all', context: 'none' }] });
  const m0 = mark();
  await api('POST', '/v1/chat/completions', { model: 'chain:ctx-file', messages: [{ role: 'user', content: 'Continue work on project FileProj' }] }); // no editor tools: two text steps
  const [p1, p2] = since(m0).chat;
  assert.strictEqual((p1.match(/Requirement R1/g) || []).length, 1, 'step with the document: one copy');
  assert.ok(p1.includes('identical to the external context document') && p1.includes('"pageId": "page-FileProj"'), 'file metadata kept, text referenced');
  assert.match(p1, /<attached_file name="notion-context.json" source_completeness="incomplete">\nATTACHMENT WARNING - INCOMPLETE/);
  assert.strictEqual((p2.match(/Requirement R1/g) || []).length, 1, 'step without the document: the attached copy in full');
  assert.ok(!p2.includes('identical to the external context document'));
  const run = (await runs()).find(r => r.report && r.report.workflow && r.report.workflow.name === 'ctx-file');
  assert.deepStrictEqual(run.report.stages[0].context.attachments[0].dedupedAgainstContext, ['FileProj']);
  assert.strictEqual(run.report.stages[1].context.attachments[0].dedupedAgainstContext, undefined);
  // panel run with a fresh policy: the attached file is pulled again before the run
  const before = JSON.parse((await api('GET', `/api/session-files/${chip.id}`)).content).fetchedAt;
  const n0 = seen.n8n.length;
  const { runId } = await api('POST', '/api/run', { mode: 'workflow', projectId: st.projects.active, input: 'go', contextPolicy: { freshness: 'fresh' },
    steps: [{ employeeId: E.Writer.id, instruction: 'x' }] });
  assert.ok(runId && seen.n8n.length > n0, 're-pulled');
  const f2 = (await api('GET', '/api/session-files')).files.find(f => f.name === 'notion-context.json');
  assert.notStrictEqual(JSON.parse((await api('GET', `/api/session-files/${f2.id}`)).content).fetchedAt, before);
  // ... and with "require complete" the panel run is refused with the reason
  const r = await call('POST', '/api/run', { mode: 'workflow', projectId: st.projects.active, input: 'go', contextPolicy: { requireComplete: true }, steps: [{ employeeId: E.Writer.id, instruction: 'x' }] });
  assert.strictEqual(r.status, 409); assert.match(r.j.error, /"notion-context.json": complete context is required, but the source reports it as incomplete/);
  await api('DELETE', `/api/session-files/${f2.id}`);
});

test('contextPolicy round-trips through export / import; invalid values are reported, not kept', async () => {
  const ch = await chainOf('ctx-export', { freshness: 'fresh', requireComplete: true, maxAgeHours: 6 });
  const doc = await api('GET', `/api/chains/${ch.id}/export`);
  assert.deepStrictEqual(doc.contextPolicy, { freshness: 'fresh', requireComplete: true, maxAgeHours: 6 });
  const imp = await api('POST', '/api/chains/import', { ...doc, name: 'ctx-export-2' });
  assert.deepStrictEqual(imp.contextPolicy, doc.contextPolicy); assert.deepStrictEqual(imp.warnings, []);
  const { exportedAt: a, name: n1, ...x } = doc, { exportedAt: b, name: n2, ...y } = await api('GET', `/api/chains/${imp.id}/export`);
  assert.deepStrictEqual(y, x, 'identical re-export');
  const plain = await api('GET', `/api/chains/${(await chainOf('ctx-noPolicy')).id}/export`);
  assert.ok(!('contextPolicy' in plain), 'a workflow without a policy exports exactly as before');
  const bad = await api('POST', '/api/chains/import', { ...doc, name: 'ctx-export-3', contextPolicy: { freshness: 'live', requireComplete: 1 } });
  assert.strictEqual(bad.contextPolicy, undefined); assert.strictEqual(bad.warnings.length, 2, bad.warnings.join('\n'));
  // saving from an older panel (no contextPolicy field) keeps the policy
  const kept = await api('POST', '/api/chains', { id: ch.id, name: ch.name, steps: ch.steps });
  assert.deepStrictEqual(kept.contextPolicy, doc.contextPolicy);
});
