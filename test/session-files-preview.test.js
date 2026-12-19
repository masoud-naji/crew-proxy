'use strict';
// Active chat files: preview metadata + exact content, and the download. The real server.js with a temp DATA_DIR,
// a mock model backend (to capture what a run really receives) and a mock external-context endpoint. Generic file
// names only. Run: node --test test/*.test.js
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const base = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-files-'));
const KEY = 'files-key';
const prompts = [];
let srv = null, mock = null, port = 0, log = '';
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082', 'hex');

function mockBackend() {
  return http.createServer((req, res) => {
    let body = ''; req.on('data', d => (body += d)); req.on('end', () => {
      if (req.method === 'GET' && req.url.startsWith('/ctx')) { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ title: 'Context doc', items: [1, 2] })); }
      if (req.method === 'POST' && req.url === '/api/chat') {
        prompts.push(JSON.parse(body).messages.map(m => m.content).join('\n'));
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
        res.write(JSON.stringify({ message: { content: 'OUTPUT: read the attached files carefully' } }) + '\n'); return res.end(JSON.stringify({ done: true }) + '\n');
      }
      res.writeHead(404); res.end('{}');
    });
  });
}
const req = async (method, p, b, { auth = true, raw = false, headers = {} } = {}) => {
  const r = await fetch(`http://127.0.0.1:${port}${p}`, { method, headers: { ...(b && !Buffer.isBuffer(b) ? { 'Content-Type': 'application/json' } : {}), ...(auth ? { Authorization: `Bearer ${KEY}` } : {}), ...headers },
    body: b ? (Buffer.isBuffer(b) ? b : JSON.stringify(b)) : undefined });
  if (raw) return { status: r.status, headers: r.headers, buf: Buffer.from(await r.arrayBuffer()) };
  const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t; } return { status: r.status, j };
};
const ok = async (...a) => { const r = await req(...a); assert.ok(r.status < 300, `${a[0]} ${a[1]} -> ${r.status} ${JSON.stringify(r.j).slice(0, 200)}`); return r.j; };
const upload = async (name, buf, projectId) => {
  const x = await ok('POST', '/api/extract', buf, { headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(name) } });
  return ok('POST', '/api/session-files', { id: x.id, ...(projectId ? { projectId } : {}) });
};
const fileByName = (files, name) => files.find(f => f.name === name);
const freePort = () => new Promise(r => { const s = http.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });

test.before(async () => {
  mock = mockBackend(); await new Promise(r => mock.listen(0, '127.0.0.1', r));
  const M = `http://127.0.0.1:${mock.address().port}`;
  port = await freePort();
  const env = { ...process.env, DATA_DIR: path.join(base, 'data'), AGENT_WORKDIR: path.join(base, 'work'), PORT: String(port), HOST: '127.0.0.1', LOCAL_API_KEY: KEY,
    OLLAMA_BASE_URL: M + '/v1', NOTION_PROJECT_URL: M + '/ctx', NOTION_PULL_URL: M + '/ctx', N8N_AUTOMATION_TOKEN: 'mock', N8N_WEBHOOK_URL: '', ATTACH_MAX_CHARS: '5000',
    REQUEST_LOG_FILE: path.join(base, 'requests.log') };
  fs.mkdirSync(env.AGENT_WORKDIR, { recursive: true });
  srv = spawn(process.execPath, [path.join(ROOT, 'server.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  srv.stdout.on('data', d => (log += d)); srv.stderr.on('data', d => (log += d));
  for (let i = 0; i < 100; i++) { try { await fetch(`http://127.0.0.1:${port}/api/health`); break; } catch { await new Promise(r => setTimeout(r, 100)); } }
  const st = await ok('GET', '/api/state');
  for (const e of st.employees) await ok('DELETE', '/api/employees/' + e.id); // no agent CLI can run
  await ok('PUT', '/api/settings', { autoMemory: false, useMemory: false, webhookUrl: '' });
});
test.after(() => { if (srv) srv.kill(); if (mock) mock.close(); fs.rmSync(base, { recursive: true, force: true }); });

test('uploaded JSON: metadata, JSON preview, exact content and download headers', async () => {
  const original = '{"b":1,\n  "a": [true, null],   "s": "متن"}\n';
  const r = await upload('data.json', Buffer.from(original));
  const f = fileByName(r.files, 'data.json');
  assert.strictEqual(f.source, 'upload'); assert.strictEqual(f.preview, 'json'); assert.strictEqual(f.mime, 'application/json');
  assert.ok(!('text' in f) && !('data' in f), 'the file list never carries the content');
  const pv = await ok('GET', `/api/session-files/${f.id}`);
  assert.strictEqual(pv.content, original.trim(), 'preview content = the stored (attached) text');
  const dl = await req('GET', `/api/session-files/${f.id}/content?download=1`, null, { raw: true });
  assert.strictEqual(dl.status, 200);
  assert.strictEqual(dl.buf.toString('utf8'), pv.content, 'download = the same bytes');
  assert.strictEqual(dl.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.match(dl.headers.get('content-disposition'), /^attachment; filename="data\.json"; filename\*=UTF-8''data\.json$/);
  assert.strictEqual(dl.headers.get('x-content-type-options'), 'nosniff');
  assert.strictEqual(dl.headers.get('cache-control'), 'no-store');
});

test('API-generated files (panel / automation route) keep their source; JSON values are stored and served as attached', async () => {
  const r = await ok('POST', '/api/session-files', { filename: 'report.md', content: '# Report\n\nline 2\n' });
  const md = fileByName(r.files, 'report.md');
  assert.strictEqual(md.source, 'api'); assert.strictEqual(md.preview, 'text'); assert.strictEqual(md.mime, 'text/markdown');
  const n8n = await ok('POST', '/api/n8n/trigger', { action: 'attach_file', filename: 'state.json', content: { ok: true, n: [1, 2] } });
  const files = (await ok('GET', '/api/session-files')).files, sj = fileByName(files, 'state.json');
  assert.strictEqual(sj.id, n8n.file.id); assert.strictEqual(sj.source, 'api'); assert.strictEqual(sj.preview, 'json');
  const dl = await req('GET', `/api/session-files/${sj.id}/content?download=1`, null, { raw: true });
  assert.strictEqual(dl.buf.toString('utf8'), JSON.stringify({ ok: true, n: [1, 2] }, null, 2));
});

test('external context files are marked external with their origin', async () => {
  const r = await ok('POST', '/api/notion/attach', { name: 'Some Project', filename: 'context.json' });
  const f = fileByName(r.files, 'context.json');
  assert.strictEqual(f.source, 'external'); assert.ok(f.origin, 'origin recorded from the integration'); assert.strictEqual(f.preview, 'json');
  const pv = await ok('GET', `/api/session-files/${f.id}`);
  assert.deepStrictEqual(JSON.parse(pv.content).data, { title: 'Context doc', items: [1, 2] });
});

test('preview and download are exactly the content a run receives', async () => {
  const emp = await ok('POST', '/api/employees', { type: 'ollama', name: 'Reader', model: 'mock-model' });
  const files = (await ok('GET', '/api/session-files')).files;
  const st = await ok('GET', '/api/state');
  const n = prompts.length;
  const { runId } = await ok('POST', '/api/run', { mode: 'single', employee: emp.id, input: 'Summarise the attached files.', projectId: st.projects.active });
  for (let i = 0; i < 50 && prompts.length === n; i++) await new Promise(r => setTimeout(r, 100));
  assert.ok(runId && prompts.length > n, 'the run reached the model');
  const prompt = prompts[prompts.length - 1];
  for (const f of files.filter(x => x.kind !== 'image')) {
    const dl = (await req('GET', `/api/session-files/${f.id}/content?download=1`, null, { raw: true })).buf.toString('utf8');
    assert.ok(prompt.includes(`<attached_file name="${f.name}">\n${dl}\n</attached_file>`), `${f.name}: the run got exactly the downloadable content`);
  }
});

test('images: inline image preview and download return the exact uploaded bytes', async () => {
  const r = await upload('pixel.png', PNG);
  const f = fileByName(r.files, 'pixel.png');
  assert.strictEqual(f.preview, 'image'); assert.strictEqual(f.mime, 'image/png'); assert.strictEqual(f.source, 'upload');
  const pv = await ok('GET', `/api/session-files/${f.id}`);
  assert.strictEqual(pv.content, null, 'no text content for images');
  const inline = await req('GET', `/api/session-files/${f.id}/content`, null, { raw: true });
  assert.ok(inline.buf.equals(PNG)); assert.strictEqual(inline.headers.get('content-type'), 'image/png');
  assert.match(inline.headers.get('content-disposition'), /^inline;/);
  const dl = await req('GET', `/api/session-files/${f.id}/content?download=1`, null, { raw: true });
  assert.ok(dl.buf.equals(PNG)); assert.match(dl.headers.get('content-disposition'), /^attachment;/);
});

test('formats without a preview are download-only; active content is never served inline', async () => {
  const bin = await ok('POST', '/api/session-files', { filename: 'blob.bin', content: 'abc\u0000\u0001def' });
  const b = fileByName(bin.files, 'blob.bin');
  assert.strictEqual(b.preview, 'none');
  const dl = await req('GET', `/api/session-files/${b.id}/content?download=1`, null, { raw: true });
  assert.strictEqual(dl.buf.toString('utf8'), 'abc\u0000\u0001def');
  const html = await ok('POST', '/api/session-files', { filename: 'page.html', content: '<script>alert(1)</script>' });
  const h = fileByName(html.files, 'page.html');
  const c = await req('GET', `/api/session-files/${h.id}/content`, null, { raw: true });
  assert.strictEqual(c.headers.get('content-type'), 'text/plain; charset=utf-8');
  assert.match(c.headers.get('content-disposition'), /^attachment;/, 'text is never rendered by the browser');
  assert.match(c.headers.get('content-security-policy'), /sandbox/);
  const bad = await ok('POST', '/api/session-files', { filename: 'broken.json', content: '{"a": ' });
  assert.strictEqual(fileByName(bad.files, 'broken.json').preview, 'text', 'invalid JSON falls back to plain text');
});

test('non-ASCII names and truncated files', async () => {
  const name = 'گزارش پروژه.txt';
  const r = await ok('POST', '/api/session-files', { filename: name, content: 'x'.repeat(6000) });
  const f = fileByName(r.files, name);
  assert.strictEqual(f.truncated, true);
  const dl = await req('GET', `/api/session-files/${f.id}/content?download=1`, null, { raw: true });
  const cd = dl.headers.get('content-disposition');
  assert.ok(/^[\x20-\x7e]+$/.test(cd), 'header is ASCII'); assert.ok(cd.includes(`filename*=UTF-8''${encodeURIComponent(name)}`));
  assert.match(dl.buf.toString('utf8'), /^x{5000}\n\n\[… truncated: first 5000 of 6000 characters\]$/, 'the truncated content as attached');
});

test('access: authentication required, file must belong to the requested project', async () => {
  const f = (await ok('GET', '/api/session-files')).files[0];
  assert.strictEqual((await req('GET', `/api/session-files/${f.id}`, null, { auth: false })).status, 401);
  assert.strictEqual((await req('GET', `/api/session-files/${f.id}/content?download=1`, null, { auth: false, raw: true })).status, 401);
  const st = await ok('GET', '/api/state'), home = st.projects.active;
  assert.strictEqual((await req('GET', `/api/session-files/${f.id}?project=${home}`)).status, 200);
  const other = await ok('POST', '/api/projects', { name: 'Other Files Project' });
  const otherId = other.active;
  assert.notStrictEqual(otherId, home);
  assert.strictEqual((await req('GET', `/api/session-files/${f.id}`)).status, 404, 'no project given: only the open project\'s files');
  assert.strictEqual((await req('GET', `/api/session-files/${f.id}?project=${home}`)).status, 200, 'its own project still works');
  await ok('POST', '/api/projects/switch', { id: home });
  assert.strictEqual((await req('GET', `/api/session-files/${f.id}?project=${otherId}`)).status, 404, 'another project\'s file is not reachable');
  assert.strictEqual((await req('GET', `/api/session-files/${f.id}/content?project=${otherId}`, null, { raw: true })).status, 404);
  assert.strictEqual((await req('GET', `/api/session-files/${f.id}?project=no-such-project`)).status, 404);
  assert.strictEqual((await req('GET', '/api/session-files/att_missing')).status, 404);
});

test('UI: preview dialog markup and strings exist in both languages', () => {
  const h = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  for (const id of ['fpModal', 'fpName', 'fpMeta', 'fpText', 'fpImg', 'fpCopy', 'fpDl', 'fpClose']) assert.ok(h.includes(`id="${id}"`), id);
  for (const k of ['fp_type', 'fp_size', 'fp_source', 'fp_src_upload', 'fp_src_api', 'fp_src_external', 'fp_src_unknown', 'fp_copy', 'fp_download', 'fp_close', 'fp_noprev', 'fp_trunc', 'fp_extracted', 'att_preview_title'])
    assert.strictEqual((h.match(new RegExp(`\\b${k}:`, 'g')) || []).length, 2, `${k} in en and fa`);
  assert.ok(!/fp_[a-z_]*:'[^']*\bNotion\b/.test(h) && !/fp_[a-z_]*:'[^']*\bn8n\b/.test(h), 'no integration names in the preview strings');
});
