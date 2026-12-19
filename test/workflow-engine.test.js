'use strict';
// Regression tests for the generic workflow engine (lib/workflow-engine.js) and git verification (lib/git-verify.js).
// Providers are mocked (executeStep / executeToolStep); git fixtures are temp folders under os.tmpdir(), removed after.
// Run: node --test test/
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const wf = require('../lib/workflow-engine');
const gv = require('../lib/git-verify');

const fixtures = [];
test.after(() => { for (const d of fixtures) fs.rmSync(d, { recursive: true, force: true }); });
function tmpDir(prefix = 'wf-') { const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); fixtures.push(d); return d; }
function write(dir, f, body) { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), body); }
const read = (dir, f) => fs.readFileSync(path.join(dir, f), 'utf8');
function gitRepo(files = { 'README.md': 'readme\n', 'src/app.js': 'let a = 1;\n', 'src/util.js': 'module.exports = {};\n' }) {
  const dir = tmpDir('wf-repo-');
  const git = (...a) => execFileSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', ...a], { cwd: dir, stdio: 'pipe' });
  git('init', '-q'); for (const [f, b] of Object.entries(files)) write(dir, f, b); git('add', '-A'); git('commit', '-qm', 'init');
  return dir;
}
const porcelain = (dir) => execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: dir, encoding: 'utf8' });

// mocked provider: answer(i, prompt) -> text | { text, tools }; records every invocation
function mockProvider(answer) {
  const calls = [];
  const executeStep = async ({ index, step, prompt, prev }) => {
    calls.push({ index, step, prompt, prev });
    const a = await answer(index, prompt, step);
    return typeof a === 'string' ? { text: a, by: `mock-${index + 1}` } : { by: `mock-${index + 1}`, ...a };
  };
  return { calls, executeStep };
}
const steps = (...names) => names.map((name, i) => ({ employeeId: `emp${i + 1}`, name, instruction: `Do the ${name} part.` }));

test('1. single-stage workflow runs once and completes', async () => {
  const p = mockProvider(() => 'Haiku: autumn leaves fall');
  const r = await wf.runWorkflow({ runId: 'run_1', steps: steps('Writer'), input: 'Write a haiku', executeStep: p.executeStep });
  assert.equal(p.calls.length, 1);
  assert.equal(r.status, 'complete');
  assert.equal(r.output, 'Haiku: autumn leaves fall');
  assert.equal(r.report.stages.length, 1);
  assert.deepEqual(r.report.transitions.map(t => t.decision), ['complete']);
  assert.match(p.calls[0].prompt, /RUN_ID: run_1/);
});

test('2. two-stage workflow hands the full previous output and the same run identity to step 2', async () => {
  const p = mockProvider((i) => (i === 0 ? 'DRAFT: ' + 'x'.repeat(50000) + ' END' : 'polished'));
  const r = await wf.runWorkflow({ runId: 'run_2', steps: steps('Drafter', 'Editor'), input: 'Write a memo. Never mention prices.', executeStep: p.executeStep });
  assert.equal(r.status, 'complete');
  assert.equal(p.calls.length, 2);
  const p2 = p.calls[1].prompt;
  assert.ok(p2.includes('x'.repeat(50000) + ' END'), 'previous output is not truncated');
  assert.ok(p2.includes('Write a memo. Never mention prices.'), 'original request + restriction reach step 2');
  assert.match(p2, /RUN_ID: run_2/); assert.match(p2, /STEP: 2 of 2 \(Editor\)/);
  assert.equal(p.calls[1].prev, 'DRAFT: ' + 'x'.repeat(50000) + ' END');
});

test('3. four-stage workflow with user-defined names runs every configured step in order', async () => {
  const names = ['Researcher', 'Outliner', 'Translator', 'Proofreader'];
  const p = mockProvider((i) => `out ${i + 1}`);
  const r = await wf.runWorkflow({ runId: 'run_3', steps: steps(...names), input: 'Explain tides in Farsi', executeStep: p.executeStep, context: '<ext>tide tables</ext>' });
  assert.deepEqual(p.calls.map(c => c.index), [0, 1, 2, 3]);
  assert.equal(r.status, 'complete');
  assert.deepEqual(r.report.stages.map(s => s.name), names);
  p.calls.forEach((c, i) => { assert.match(c.prompt, new RegExp(`STEP: ${i + 1} of 4 \\(${names[i]}\\)`)); assert.ok(c.prompt.includes('<ext>tide tables</ext>'), 'external context reaches every step'); });
  assert.deepEqual(r.report.transitions.map(t => t.decision), ['next', 'next', 'next', 'complete']);
});

test('4. a step reporting its own completion does not end the workflow early', async () => {
  const outs = ['analysis done\nSTATUS: COMPLETE', 'plan ready [STAGE_2_DONE]', '**STATUS:** DONE', 'final'];
  const p = mockProvider((i) => outs[i]);
  const r = await wf.runWorkflow({ runId: 'run_4', steps: steps('A', 'B', 'C', 'D'), input: 'go', executeStep: p.executeStep });
  assert.equal(p.calls.length, 4);
  assert.equal(r.status, 'complete');
  assert.equal(r.output, 'final');
  assert.equal(r.report.transitions[0].reason, 'step complete');
});

test('5. explicit / conditional termination is respected', async () => {
  // step 2's prompt says: stop when the input is about deleting data
  const conditional = (i, prompt) => (i === 1 && /delete/i.test(prompt) ? 'Refusing to continue.\n[STOP_CHAIN]' : `ok ${i + 1}`);
  const a = mockProvider(conditional), b = mockProvider(conditional);
  const ra = await wf.runWorkflow({ runId: 'run_5a', steps: steps('A', 'B', 'C'), input: 'delete all user data', executeStep: a.executeStep });
  const rb = await wf.runWorkflow({ runId: 'run_5b', steps: steps('A', 'B', 'C'), input: 'summarize user data', executeStep: b.executeStep });
  assert.equal(ra.status, 'stopped'); assert.equal(ra.stoppedAt, 2); assert.equal(a.calls.length, 2);
  assert.equal(rb.status, 'complete'); assert.equal(b.calls.length, 3);
  const blocked = mockProvider((i) => (i === 0 ? 'STATUS: BLOCKED\nREASON: the API key is missing' : 'never'));
  const rc = await wf.runWorkflow({ runId: 'run_5c', steps: steps('A', 'B'), input: 'x', executeStep: blocked.executeStep });
  assert.equal(rc.status, 'blocked'); assert.equal(rc.reason, 'the API key is missing'); assert.equal(blocked.calls.length, 1);
  const done = mockProvider((i) => (i === 0 ? 'Answer is 4. [WORKFLOW_COMPLETE]' : 'never'));
  const rd = await wf.runWorkflow({ runId: 'run_5d', steps: steps('A', 'B'), input: '2+2', executeStep: done.executeStep });
  assert.equal(rd.status, 'complete'); assert.equal(done.calls.length, 1);
  // a marker that is only quoted in code does not stop anything
  const quoted = mockProvider((i) => (i === 0 ? 'Use `[STOP_CHAIN]` to stop.\n```\nSTATUS: BLOCKED\n```' : 'ok'));
  const re = await wf.runWorkflow({ runId: 'run_5e', steps: steps('A', 'B'), input: 'x', executeStep: quoted.executeStep });
  assert.equal(re.status, 'complete'); assert.equal(quoted.calls.length, 2);
});

test('6. a step never executes twice in one run (also when the run is resumed)', async () => {
  const p = mockProvider((i) => `out ${i + 1}`);
  const first = await wf.runWorkflow({ runId: 'run_6', steps: steps('A', 'B', 'C'), input: 'x', executeStep: p.executeStep });
  // resuming the same report from the start (e.g. a repeated continuation request) runs nothing again
  const again = await wf.runWorkflow({ runId: 'run_6', steps: steps('A', 'B', 'C'), input: 'x', executeStep: p.executeStep, report: first.report });
  assert.equal(p.calls.length, 3);
  assert.deepEqual(again.report.transitions.filter(t => t.decision === 'duplicate_skipped').map(t => t.from), [1, 2, 3]);
  assert.equal(again.report.stages.length, 3);
});

test('7. context survives multi-round client tool calls and the workflow continues after the tool step', async () => {
  const reg = wf.createSessionRegistry();
  const p = mockProvider((i, prompt) => (i === 0 ? 'analysis: edit src/app.js' : `final review of: ${prompt.match(/FULL OUTPUT OF THE PREVIOUS STEP[^\n]*\n"""\n([^\n]*)/)[1]}`));
  const toolRounds = [];
  const input = 'EDITOR RULES: never touch package.json\nUSER REQUEST: rename the variable';
  const r1 = await wf.runWorkflow({ runId: 'run_7', steps: steps('Analyst', 'Executor', 'Reviewer'), input, request: 'rename the variable', toolIndex: 1,
    executeStep: p.executeStep,
    executeToolStep: async ({ prompt }) => { toolRounds.push(prompt); return { content: '', tool_calls: [{ id: 'call_a', function: { name: 'read_file', arguments: '{}' } }] }; } });
  assert.equal(r1.status, 'awaiting_tools');
  const session = { context: r1.toolStep.prompt, steps: steps('Analyst', 'Executor', 'Reviewer'), index: 1, report: r1.report, workflowRunId: 'run_7' };
  const msgs1 = [{ role: 'user', content: 'rename the variable' }, { role: 'assistant', content: null, tool_calls: [{ id: 'call_a', function: { name: 'read_file' } }] }, { role: 'tool', tool_call_id: 'call_a', content: 'let a = 1;' }];
  const convKey = wf.conversationKey('chain:x', msgs1);
  reg.register(session, r1.toolStep.result.tool_calls, convKey);
  // round 2: the editor returns the result -> same session, same context (original request, rules, run id)
  const s2 = reg.lookup(msgs1, 'other-key');
  assert.equal(s2, session);
  assert.ok(s2.context.includes('never touch package.json') && s2.context.includes('RUN_ID: run_7') && s2.context.includes('analysis: edit src/app.js'));
  reg.recordResults(s2, msgs1);
  reg.register(s2, [{ id: 'call_b', function: { name: 'edit_file' } }], convKey);
  s2.report.tools.push({ stage: 2, source: 'client', id: 'call_b', name: 'edit_file', status: 'requested' });
  const msgs2 = [...msgs1, { role: 'assistant', content: null, tool_calls: [{ id: 'call_b', function: { name: 'edit_file' } }] }, { role: 'tool', tool_call_id: 'call_b', content: 'Error: file is read-only' }];
  const s3 = reg.lookup(msgs2, 'other-key'); assert.equal(s3, session);
  reg.recordResults(s3, msgs2);
  // round 3: the tool step answers without tool calls -> the next configured step runs with the same run identity
  const d = wf.completeToolStage({ report: s3.report, index: 1, total: 3, text: 'renamed a -> count' });
  assert.equal(d.action, 'next');
  const r2 = await wf.runWorkflow({ runId: 'run_7', steps: session.steps, input, request: 'rename the variable', startIndex: 2, prev: 'renamed a -> count', report: s3.report, executeStep: p.executeStep });
  assert.equal(r2.status, 'complete');
  assert.deepEqual(p.calls.map(c => c.index), [0, 2], 'the analysis step was not re-run');
  assert.match(p.calls[1].prompt, /RUN_ID: run_7/);
  assert.ok(p.calls[1].prompt.includes('never touch package.json'));
  assert.equal(r2.output, 'final review of: renamed a -> count');
  assert.deepEqual(r2.report.tools.map(t => [t.id, t.status]), [['call_a', 'ok'], ['call_b', 'error']]);
  assert.equal(toolRounds.length, 1);
});

test('8. stale runs and stale context are rejected', async () => {
  const p = mockProvider((i) => (i === 0 ? 'Plan from last time\nRUN_ID: run_OLD\nSTATUS: CONTINUE' : 'must not run'));
  const r = await wf.runWorkflow({ runId: 'run_NEW', steps: steps('A', 'B'), input: 'x', executeStep: p.executeStep });
  assert.equal(r.status, 'rejected'); assert.match(r.reason, /run_OLD/); assert.equal(p.calls.length, 1);
  const q = mockProvider((i) => (i === 0 ? 'CONTEXT_VERSION: 000000000000' : 'must not run'));
  const r2 = await wf.runWorkflow({ runId: 'run_N2', steps: steps('A', 'B'), input: 'x', executeStep: q.executeStep });
  assert.equal(r2.status, 'rejected'); assert.match(r2.reason, /CONTEXT_VERSION/);
  // matching identity is accepted
  const ok = mockProvider((i, prompt) => `RUN_ID: run_OK\nCONTEXT_VERSION: ${prompt.match(/CONTEXT_VERSION: (\w+)/)[1]}`);
  assert.equal((await wf.runWorkflow({ runId: 'run_OK', steps: steps('A', 'B'), input: 'x', executeStep: ok.executeStep })).status, 'complete');
  // sessions: a NEW chat that repeats a short message, or a compacted chat, does not pick up an old session
  const reg = wf.createSessionRegistry();
  const oldChat = [{ role: 'user', content: 'refactor billing' }, { role: 'user', content: 'continue' }];
  const oldKey = wf.conversationKey('chain:dev', oldChat) + 'continue';
  reg.register({ id: 'old' }, [{ id: 'call_old', function: { name: 'x' } }], oldKey);
  const newChat = [{ role: 'user', content: 'write release notes' }, { role: 'user', content: 'continue' }];
  assert.equal(reg.lookup(newChat, wf.conversationKey('chain:dev', newChat) + 'continue'), null);
  const compactedA = [{ role: 'system', content: 'summary of chat A' }], compactedB = [{ role: 'system', content: 'summary of chat B' }];
  assert.notEqual(wf.conversationKey('m', compactedA), wf.conversationKey('m', compactedB));
  // run headers echoed by a previous step are stripped from the handed-over output
  assert.equal(wf.stripRunHeaders('<workflow_run run_id="old">RUN_ID: old\n</workflow_run>\nreal output'), 'real output');
});

test('9. workflows without git, Notion or tools run normally and get no software-specific report', async () => {
  const p = mockProvider(() => 'A short poem about rain.');
  const r = await wf.runWorkflow({ runId: 'run_9', steps: steps('Poet', 'Editor'), input: 'poem about rain', executeStep: p.executeStep });
  assert.equal(r.status, 'complete');
  assert.equal(r.report.git.enabled, false);
  assert.deepEqual(r.report.tools, []);
  assert.equal(r.report.workspace.path, null);
  for (const k of ['TESTS_WRITTEN', 'TESTS_EXECUTED', 'IMPLEMENTED', 'BROWSER_QA_PERFORMED']) assert.ok(!(k in r.report), k);
  assert.ok(!/<live_notion_status|<project_structure/.test(p.calls[0].prompt));
});

test('10. VS Code invocations keep PROJECT_ID=default; direct invocations keep their project', () => {
  const projects = [{ id: 'default', name: 'Default' }, { id: 'p_gallery', name: 'Gallery' }];
  const findProject = (r) => projects.find(p => p.id === r || p.name.toLowerCase() === String(r).toLowerCase());
  const base = { activeId: 'p_gallery', findProject };
  assert.deepEqual(wf.resolveInvocationProject({ ...base, source: 'continue' }), { id: 'default' }, 'VS Code: default even when the panel shows another project');
  assert.deepEqual(wf.resolveInvocationProject({ ...base, source: 'continue', explicit: 'Gallery' }), { id: 'p_gallery' }, 'explicit X-Crew-Project is honoured');
  assert.deepEqual(wf.resolveInvocationProject({ ...base, source: 'panel', panelProjectId: 'p_gallery' }), { id: 'p_gallery' });
  assert.equal(wf.resolveInvocationProject({ ...base, source: 'panel', panelProjectId: 'default' }).error, 409);
  assert.deepEqual(wf.resolveInvocationProject({ ...base, source: 'n8n' }), { id: 'p_gallery' });
  assert.equal(wf.resolveInvocationProject({ ...base, source: 'n8n', explicit: 'nope' }).error, 404);
});

test('11. the target workspace is resolved independently of the invocation project; git verification targets it', async () => {
  const repoA = gitRepo(), repoB = gitRepo();
  const repoDirFor = (n) => ({ [wf.projectKey('Example Project')]: repoA, [wf.projectKey('Other')]: repoB })[wf.projectKey(n)] || null;
  const project = wf.resolveInvocationProject({ source: 'continue', activeId: 'p_x', findProject: () => null });
  const ws = wf.resolveWorkspace({ candidates: ['example-project'], repoDirFor });
  assert.equal(project.id, 'default'); assert.equal(ws.path, repoA); assert.equal(ws.local, true);
  assert.equal(wf.resolveWorkspace({ candidates: ['unknown'], repoDirFor }).path, null);
  assert.equal(wf.resolveWorkspace({ candidates: ['Other'], repoDirFor, clientTools: true }).source, 'client');
  const p = mockProvider(() => { write(repoA, 'src/app.js', 'let a = 2;\n'); write(repoB, 'noise.txt', 'not this run\n'); return 'edited'; });
  const r = await wf.runWorkflow({ runId: 'run_11', steps: steps('Dev'), input: 'x', executeStep: p.executeStep, workspace: ws, git: { dir: ws.path } });
  assert.equal(r.report.git.root, fs.realpathSync(repoA));
  assert.deepEqual(r.report.git.currentRun.map(c => c.path), ['src/app.js']);
});

test('12. read-only operations leave the target repository untouched', async () => {
  const repo = gitRepo();
  write(repo, 'src/app.js', 'let a = 1; // touched\n'); fs.utimesSync(path.join(repo, 'src/app.js'), new Date(), new Date(Date.now() + 5000)); // stat-dirty
  const statusBefore = porcelain(repo); // (a plain `git status` like this one may itself refresh the index)
  await new Promise(r => setTimeout(r, 20));
  const idx = path.join(repo, '.git', 'index'), before = fs.statSync(idx).mtimeMs, bytes = fs.readFileSync(idx);
  gv.captureGitState(repo); gv.captureGitState(repo);
  assert.equal(fs.statSync(idx).mtimeMs, before, 'git verification does not rewrite .git/index');
  assert.deepEqual(fs.readFileSync(idx), bytes);
  // the repo structure scanner (the same child process the server runs) writes nothing into the repo
  const out = execFileSync(process.execPath, [path.join(__dirname, '..', 'lib', 'structure.js'), repo, '--project', 'fixture'], { encoding: 'utf8' });
  assert.ok(JSON.parse(out).stats.files >= 3);
  assert.ok(!fs.existsSync(path.join(repo, 'docs')), 'no docs/project_structure.json in the target repo');
  assert.equal(porcelain(repo), statusBefore);
  // a read-only workflow over the repo: nothing changes, nothing is reported as changed, nothing reverted
  const p = mockProvider(() => 'Reviewed src/app.js: looks fine.');
  const r = await wf.runWorkflow({ runId: 'run_12', steps: steps('Reviewer', 'Summarizer'), input: 'review', executeStep: p.executeStep, git: { dir: repo } });
  assert.deepEqual(r.report.git.currentRun, []);
  assert.deepEqual(r.report.git.preExisting, ['src/app.js']);
  assert.equal(read(repo, 'src/app.js'), 'let a = 1; // touched\n');
});

test('13. further edits to already-modified files are detected; pre-existing changes are kept apart', async () => {
  const repo = gitRepo();
  write(repo, 'src/app.js', 'let a = 1; // user WIP\n');   // tracked, already modified
  write(repo, 'notes.txt', 'user notes\n');               // untracked, pre-existing
  write(repo, 'src/util.js', 'module.exports = {};\n\n'); // already modified (whitespace)
  const p = mockProvider((i) => {
    if (i === 0) {
      write(repo, 'src/app.js', 'let a = 1; // user WIP + agent edit\n'); // modified again
      write(repo, 'notes.txt', 'user notes\nagent line\n');               // untracked modified again
      write(repo, 'src/util.js', 'module.exports  =  {};\n\n');          // whitespace-only change
      write(repo, 'src/new.js', 'new\n');                                 // new untracked
      write(repo, 'README.md', 'readme changed\n');                        // clean tracked -> modified
    }
    return 'done';
  });
  const r = await wf.runWorkflow({ runId: 'run_13', steps: steps('Dev'), input: 'x', executeStep: p.executeStep, git: { dir: repo } });
  const g = r.report.git;
  assert.deepEqual(g.preExisting, ['notes.txt', 'src/app.js', 'src/util.js']);
  const byPath = Object.fromEntries(g.currentRun.map(c => [c.path, c]));
  assert.deepEqual(Object.keys(byPath).sort(), ['README.md', 'notes.txt', 'src/app.js', 'src/new.js', 'src/util.js']);
  assert.equal(byPath['src/new.js'].change, 'added');
  assert.equal(byPath['README.md'].preExisting, false);
  assert.deepEqual(g.modifiedAgain.sort(), ['notes.txt', 'src/app.js', 'src/util.js']);
  assert.deepEqual(g.whitespaceOnly, ['src/util.js'], 'flagged, but still reported as a change');
  assert.deepEqual(r.report.stages[0].changes.map(c => c.path).sort(), Object.keys(byPath).sort());
  assert.equal(read(repo, 'src/app.js'), 'let a = 1; // user WIP + agent edit\n', 'nothing reverted');
});

test('14. only observed tool executions are reported; claims in the text are not', async () => {
  const p = mockProvider((i) => (i === 0
    ? 'I ran `npm test` and all 12 tests passed. TESTS_PASSED: yes'
    : { text: 'checked', tools: [{ id: 't1', name: 'Bash', status: 'ok', source: 'claude' }, { id: 't2', name: 'Edit', status: 'error', error: 'permission denied', source: 'claude' }, { id: 't3', name: 'Read', status: 'requested', source: 'claude' }] }));
  const r = await wf.runWorkflow({ runId: 'run_14', steps: steps('A', 'B'), input: 'x', executeStep: p.executeStep });
  assert.equal(r.report.tools.filter(t => t.stage === 1).length, 0, 'a claim without a tool event is not an execution');
  assert.deepEqual(wf.toolSummary(r.report), { observed: 3, succeeded: 1, failed: 1, awaitingResult: 1 });
  assert.equal(r.report.tools.find(t => t.id === 't2').error, 'permission denied');
  // client tool calls: requested until the editor sends a result; error results are recorded as errors
  const reg = wf.createSessionRegistry();
  const report = wf.newReport({ runId: 'r', contextVersion: 'v', steps: steps('A') });
  report.tools.push({ stage: 1, source: 'client', id: 'c1', name: 'run_terminal_command', status: 'requested' }, { stage: 1, source: 'client', id: 'c2', name: 'edit', status: 'requested' });
  const s = reg.register({ report }, [{ id: 'c1', function: { name: 'run_terminal_command' } }, { id: 'c2', function: { name: 'edit' } }], 'k');
  reg.recordResults(s, [{ role: 'tool', tool_call_id: 'c1', content: 'Error: command not found: pytest' }]);
  assert.deepEqual(report.tools.map(t => t.status), ['error', 'requested']);
});
