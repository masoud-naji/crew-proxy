'use strict';
// Earlier enforcement scenarios (commit b4e9a6c), ported to the generic engine. Scenarios that depended on a
// hardcoded Notion page layout ("CURRENT execution scope"), fixed stage names (Scout / Architect / Developer /
// Verifier) or software-only report fields (TESTS_WRITTEN ...) were removed with that code; see the report.
// Run: node --test test/
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const wf = require('../lib/workflow-engine');

const fixtures = [];
test.after(() => { for (const d of fixtures) fs.rmSync(d, { recursive: true, force: true }); });
function write(dir, f, body) { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), body); }
function gitFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-fixture-')); fixtures.push(dir);
  const git = (...a) => execFileSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', ...a], { cwd: dir, stdio: 'pipe' });
  git('init', '-q'); for (const [f, b] of Object.entries({ 'README.md': 'x\n', 'src/gallery/thumb.js': '1\n', 'src/payments/pay.js': 'pay\n' })) write(dir, f, b);
  git('add', '-A'); git('commit', '-qm', 'init');
  return dir;
}
const steps = (n) => Array.from({ length: n }, (_, i) => ({ employeeId: `e${i}`, instruction: `step ${i + 1}` }));
async function chain(n, answer, extra = {}) {
  const called = [];
  const r = await wf.runWorkflow({ runId: 'run_A', steps: steps(n), input: 'Add alt text. Do NOT touch payments.', ...extra,
    executeStep: async ({ index, prompt }) => { called.push(index); return { text: await answer(index, prompt) }; } });
  return { r, called };
}

test('aliases of one project resolve to one key', () => {
  const keys = ['Example Project', 'example-project', 'EXAMPLE_PROJECT', '  example   project '].map(wf.projectKey);
  assert.equal(new Set(keys).size, 1);
  assert.notEqual(wf.projectKey('Example Project'), wf.projectKey('Example Project 2'));
});

test('a step reporting a missing prerequisite (BLOCKED) halts before later steps', async () => {
  const { r, called } = await chain(3, (i) => (i === 0 ? 'STATUS: BLOCKED\nREASON: image metadata API is missing' : 'never'));
  assert.deepEqual(called, [0]); assert.equal(r.status, 'blocked'); assert.match(r.reason, /metadata API/);
  assert.equal(r.report.transitions[0].to, null);
});

test('a step answering for a previous runId is rejected', async () => {
  const { r, called } = await chain(2, (i) => (i === 0 ? 'RUN_ID: run_OLD\nSTATUS: CONTINUE' : 'never'));
  assert.deepEqual(called, [0]); assert.equal(r.status, 'rejected');
  const v = await chain(2, () => 'RUN_ID: run_A\nSTATUS: CONTINUE'); assert.equal(v.r.status, 'complete');
});

test('the verbatim request survives in every step header and through long hand-offs', async () => {
  const request = 'Add alt text.\n  Keep "quotes", `ticks` and   spacing!\nDo NOT touch payments.';
  const prompts = [];
  await wf.runWorkflow({ runId: 'run_A', steps: steps(3), input: request, executeStep: async ({ prompt }) => { prompts.push(prompt); return { text: 'y'.repeat(200000) }; } });
  for (const p of prompts) assert.ok(p.includes(`"""\n${request}\n"""`));
  const clipped = wf.clipMiddle(`HEAD-RULES ${'m'.repeat(100000)} TAIL-TASK`, 1000);
  assert.ok(clipped.startsWith('HEAD-RULES') && clipped.endsWith('TAIL-TASK') && clipped.length < 1100);
});

test('file changes are reported, never reverted; pre-existing dirty files are kept apart', async () => {
  const dir = gitFixture(); write(dir, 'README.md', 'user work in progress\n');
  const { r } = await chain(1, () => { write(dir, 'src/payments/pay.js', 'changed\n'); return 'done'; }, { git: { dir } });
  assert.deepEqual(r.report.git.preExisting, ['README.md']);
  assert.deepEqual(r.report.git.currentRun.map(c => c.path), ['src/payments/pay.js']);
  assert.equal(fs.readFileSync(path.join(dir, 'src/payments/pay.js'), 'utf8'), 'changed\n');
  assert.equal(fs.readFileSync(path.join(dir, 'README.md'), 'utf8'), 'user work in progress\n');
});

test('[STOP_CHAIN] or BLOCKED prevents every later step', async () => {
  for (const out of ['Owner approval needed. [STOP_CHAIN]', 'STATUS: BLOCKED']) {
    const { r, called } = await chain(4, (i) => (i === 1 ? out : 'ok'));
    assert.deepEqual(called, [0, 1]); assert.notEqual(r.status, 'complete');
  }
});

test('a valid task completes with clean pre/post git reporting', async () => {
  const dir = gitFixture(); write(dir, 'notes.txt', 'pre-existing untracked\n');
  const { r, called } = await chain(4, (i) => { if (i === 2) { write(dir, 'src/gallery/thumb.js', 'alt\n'); write(dir, 'test/thumb.test.js', 't\n'); } return 'ok'; }, { git: { dir } });
  assert.deepEqual(called, [0, 1, 2, 3]); assert.equal(r.status, 'complete');
  assert.deepEqual(r.report.git.preExisting, ['notes.txt']);
  assert.deepEqual(r.report.git.currentRun.map(c => c.path), ['src/gallery/thumb.js', 'test/thumb.test.js']);
  assert.deepEqual(r.report.stages[2].changes.map(c => c.path), ['src/gallery/thumb.js', 'test/thumb.test.js']);
  assert.deepEqual(r.report.stages[0].changes, []);
});
