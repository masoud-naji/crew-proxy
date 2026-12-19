'use strict';
// Regression tests for the fixes after run_f88238a8db: several client-tool steps (intermediate ones too), declared
// step capabilities + policy, tool-evidence checks, tool results kept (redacted, size-limited), history: 'all',
// trimmed tool-step conversations and de-duplicated external documents. Generic names only.
// Run: node --test test/*.test.js
const test = require('node:test');
const assert = require('node:assert');
const wf = require('../lib/workflow-engine');

const steps4 = (extra = {}) => [1, 2, 3, 4].map(i => ({ employeeId: `e${i}`, instruction: `task ${i}`, ...(extra[i] || {}) }));
const textStep = (map = {}) => async ({ index, prompt }) => ({ text: map[index + 1] || `output of step ${index + 1}`, by: `E${index + 1}`, tools: [], prompt });

test('intermediate client-tool step pauses, resumes and the next tool step pauses again under the same run id', async () => {
  const steps = steps4({ 3: { useClientTools: true }, 4: { useClientTools: true } });
  const isToolStep = (i) => !!steps[i].useClientTools;
  const toolPrompts = [];
  const a = await wf.runWorkflow({ runId: 'run_x', steps, input: 'do it', isToolStep, executeStep: textStep(),
    executeToolStep: async ({ index, prompt }) => { toolPrompts.push(prompt); return { content: '', tool_calls: [{ id: `c${index + 1}`, function: { name: 'run', arguments: '{}' } }] }; } });
  assert.strictEqual(a.status, 'awaiting_tools');
  assert.strictEqual(a.toolStep.index, 2, 'paused at step 3, not at the last step');
  assert.deepStrictEqual(a.report.stages.map(s => s.index), [0, 1, 2]);
  assert.strictEqual(a.outputs[1].text, 'output of step 2');
  // the editor executed c3: the step finishes in a later request, the workflow continues with step 4
  const recorded = a.report.tools.find(t => t.id === 'c3'); recorded.status = 'ok';
  const d = wf.completeToolStage({ report: a.report, index: 2, total: 4, text: 'step 3 applied', step: steps[2] });
  assert.strictEqual(d.action, 'next');
  const b = await wf.runWorkflow({ runId: 'run_x', steps, input: 'do it', startIndex: 3, prev: 'step 3 applied', report: a.report, outputs: a.outputs, isToolStep,
    executeStep: textStep(), executeToolStep: async ({ index, prompt }) => { toolPrompts.push(prompt); return { content: '', tool_calls: [{ id: `c${index + 1}`, function: { name: 'run', arguments: '{}' } }] }; } });
  assert.strictEqual(b.status, 'awaiting_tools');
  assert.strictEqual(b.toolStep.index, 3);
  assert.ok(/RUN_ID: run_x/.test(toolPrompts[1]) && toolPrompts[1].includes('step 3 applied'));
  assert.strictEqual(b.report.stages.filter(s => s.index === 2).length, 1, 'no duplicate stage');
});

test('legacy toolIndex option still selects the single tool step', async () => {
  const r = await wf.runWorkflow({ runId: 'r', steps: steps4(), input: 'x', toolIndex: 3, executeStep: textStep(),
    executeToolStep: async () => ({ content: 'done', tool_calls: [] }) });
  assert.strictEqual(r.status, 'complete');
  assert.strictEqual(r.output, 'done');
});

test('includeInput(false) leaves the conversation copy out of a tool step prompt only', async () => {
  const prompts = {};
  await wf.runWorkflow({ runId: 'r', steps: steps4(), input: 'BIG EDITOR INPUT', request: 'short request', isToolStep: (i) => i === 3, includeInput: (i) => i !== 3,
    executeStep: async ({ index, prompt }) => { prompts[index] = prompt; return { text: 'ok' }; },
    executeToolStep: async ({ index, prompt }) => { prompts[index] = prompt; return { content: 'ok', tool_calls: [] }; } });
  assert.ok(prompts[0].includes('BIG EDITOR INPUT'));
  assert.ok(!prompts[3].includes('BIG EDITOR INPUT'));
  assert.ok(prompts[3].includes('short request'), 'the verbatim request stays in the header');
});

test('missing capability: block (default) stops before the step runs', async () => {
  const ran = [];
  const r = await wf.runWorkflow({ runId: 'r', steps: steps4({ 3: { requires: ['tools'] } }), input: 'x', capabilities: () => new Set(),
    executeStep: async ({ index }) => { ran.push(index + 1); return { text: 'ok' }; } });
  assert.strictEqual(r.status, 'blocked');
  assert.deepStrictEqual(ran, [1, 2]);
  const st = r.report.stages.find(s => s.index === 2);
  assert.strictEqual(st.invoked, false); assert.deepStrictEqual(st.missing, ['tools']);
  assert.ok(r.report.errors.some(e => e.kind === 'capability'));
});

test('missing capability: skip moves on, continue runs with a no-claims note', async () => {
  const ran = [], prompts = {};
  const r = await wf.runWorkflow({ runId: 'r', steps: steps4({ 2: { requires: ['client_tools'], onMissing: 'skip' }, 3: { requires: ['native_tool_calling'], onMissing: 'continue' } }),
    input: 'x', capabilities: (i) => new Set(i === 2 ? [] : ['agent_tools']),
    executeStep: async ({ index, prompt }) => { ran.push(index + 1); prompts[index + 1] = prompt; return { text: 'ok' }; } });
  assert.deepStrictEqual(ran, [1, 3, 4]);
  assert.strictEqual(r.report.stages.find(s => s.index === 1).status, 'skipped');
  assert.ok(prompts[3].includes('Do not claim that you ran commands'));
  assert.ok(r.report.warnings.some(w => /policy: continue/.test(w.warning)));
});

test('a step that requires tools but only CLAIMS execution is not accepted (the run_f88238a8db stage 3 case)', async () => {
  const claim = 'All three commands executed successfully.\n```\nmain\n```\nSTATUS: COMPLETE';
  const r = await wf.runWorkflow({ runId: 'r', steps: steps4({ 3: { requires: ['native_tool_calling'] } }), input: 'x',
    capabilities: () => new Set(['native_tool_calling']), executeStep: textStep({ 3: claim }) });
  assert.strictEqual(r.status, 'blocked');
  const st = r.report.stages.find(s => s.index === 2);
  assert.strictEqual(st.status, 'unverified'); assert.strictEqual(st.evidence.ok, 0);
  assert.ok(r.report.errors.some(e => e.kind === 'evidence'));
});

test('observed tool execution satisfies the evidence check; results are kept redacted', async () => {
  const r = await wf.runWorkflow({ runId: 'r', steps: steps4({ 2: { requires: ['tools'] } }), input: 'x', capabilities: () => new Set(['tools']),
    executeStep: async ({ index }) => ({ text: 'ok', tools: index === 1 ? [{ id: 't1', name: 'shell', status: 'ok', output: 'deployed with API_KEY=abcd1234efgh and Bearer abcdefghijklmnopqrstu' }] : [] }) });
  assert.strictEqual(r.status, 'complete');
  const t = r.report.tools.find(x => x.id === 't1');
  assert.ok(t.result.includes('[REDACTED]') && !t.result.includes('abcd1234efgh') && !t.result.includes('abcdefghijklmnopqrstu'), t.result);
  assert.deepStrictEqual(r.report.stages.find(s => s.index === 1).evidence, { observed: 1, ok: 1, failed: 0, awaiting: 0, okInferred: 0, failedInferred: 0 });
});

test("history: 'all' gives earlier outputs + engine evidence; default stays previous-only", async () => {
  const prompts = {};
  await wf.runWorkflow({ runId: 'r', steps: steps4({ 4: { history: 'all' } }), input: 'x',
    executeStep: async ({ index, prompt }) => { prompts[index + 1] = prompt; return { text: `UNIQUE-OUT-${index + 1}`, tools: index === 0 ? [{ id: 'g1', name: 'grep', status: 'ok' }] : [] }; } });
  assert.ok(prompts[4].includes('UNIQUE-OUT-1') && prompts[4].includes('UNIQUE-OUT-2') && prompts[4].includes('UNIQUE-OUT-3'));
  assert.ok(/ENGINE EVIDENCE: tool executions observed 1 \(ok 1/.test(prompts[4]) && prompts[4].includes('grep ok g1'));
  assert.strictEqual((prompts[4].match(/UNIQUE-OUT-3/g) || []).length, 1, 'previous output not duplicated');
  assert.ok(!prompts[3].includes('UNIQUE-OUT-1'), 'step 3 (default) sees only the previous step');
});

test('client tool results recorded by the session registry: status, redacted text, size limit', () => {
  const reg = wf.createSessionRegistry();
  const report = wf.newReport({ runId: 'r', contextVersion: 'v', steps: [{}] });
  report.tools.push({ stage: 1, source: 'client', id: 'a', name: 'run', status: 'requested' }, { stage: 1, source: 'client', id: 'b', name: 'run', status: 'requested' });
  const sess = reg.register({ report }, [{ id: 'a', function: { name: 'run' } }, { id: 'b', function: { name: 'run' } }], 'k');
  reg.recordResults(sess, [{ role: 'tool', tool_call_id: 'a', content: 'x'.repeat(10000) + ' password=hunter22' }, { role: 'tool', tool_call_id: 'b', content: 'Error: permission denied' }]);
  const a = report.tools.find(t => t.id === 'a'), b = report.tools.find(t => t.id === 'b');
  assert.strictEqual(a.status, 'ok'); assert.ok(a.result.length <= 2100 && a.result.includes('password=[REDACTED]'));
  assert.strictEqual(b.status, 'error'); assert.strictEqual(b.result, 'Error: permission denied');
});

test('redactSecrets masks common credential shapes and keeps ordinary text', () => {
  const t = wf.redactSecrets('ok\n-----BEGIN RSA PRIVATE KEY-----\nAAA\n-----END RSA PRIVATE KEY-----\npostgres://user:pw@db/x ghp_abcdefghijklmnopqrstuvwxyz12 token: "abcdef12"');
  assert.ok(!/AAA|:pw@|ghp_abc|abcdef12/.test(t), t);
  assert.ok(t.startsWith('ok\n'));
  assert.strictEqual(wf.redactSecrets(' M src/app.ts'), ' M src/app.ts');
});

test('stepMessages drops earlier steps\' tool exchanges, keeps this step\'s rounds', () => {
  const sys = { role: 'system', content: 's' }, u0 = { role: 'user', content: 'old' }, a0 = { role: 'assistant', content: 'old answer' }, u = { role: 'user', content: 'task' };
  const prevStep = [{ role: 'assistant', content: null, tool_calls: [{ id: 'p1' }] }, { role: 'tool', tool_call_id: 'p1', content: 'big earlier output' }];
  const mine = [{ role: 'assistant', content: null, tool_calls: [{ id: 'm1' }] }, { role: 'tool', tool_call_id: 'm1', content: 'mine' }];
  const all = [sys, u0, a0, u, ...prevStep, ...mine];
  const out = wf.stepMessages(all, 6); // the step began when the request had 6 messages
  assert.deepStrictEqual(out, [sys, u0, a0, u, ...mine]);
  assert.deepStrictEqual(wf.stepMessages([sys, u], 2), [sys, u], 'a fresh request is unchanged');
  assert.deepStrictEqual(wf.stepMessages([sys, ...prevStep], 3), [sys, ...prevStep], 'no user turn (compacted chat): unchanged');
});

test('dedupeDocuments: identical text under several aliases -> one entry with every alias', () => {
  const items = [{ name: 'Proj', report: 'Same  doc' }, { name: 'proj gallery', report: 'Same doc' }, { name: 'other', report: 'Different' }];
  const g = wf.dedupeDocuments(items, x => x.report);
  assert.strictEqual(g.length, 2);
  assert.deepStrictEqual(g[0].all.map(x => x.name), ['Proj', 'proj gallery']);
});

test('cleanStepOptions keeps only known optional settings', () => {
  assert.deepStrictEqual(wf.cleanStepOptions({ requires: ['tools', 'Tools', 'bad name!'], onMissing: 'skip', history: 'all', evil: 1 }), { requires: ['tools'], onMissing: 'skip', history: 'all' });
  assert.deepStrictEqual(wf.cleanStepOptions({ onMissing: 'skip', history: 'previous' }), {}, 'no requirement -> no policy stored');
  assert.deepStrictEqual(wf.cleanStepOptions({ requires: 'tools', onMissing: 'block' }), { requires: ['tools'] });
});

test('git reason is explicit for a client-only workspace (no pretend snapshot)', async () => {
  const r = await wf.runWorkflow({ runId: 'r', steps: [{ employeeId: 'e' }], input: 'x', gitUnavailable: 'client workspace', executeStep: textStep() });
  assert.deepStrictEqual(r.report.git, { enabled: false, reason: 'client workspace' });
});

// ---- user-controlled routing (audit findings #13, #17, #21) ----
test('cleanStepOptions keeps per-step memory and a valid tool round limit only', () => {
  assert.deepStrictEqual(wf.cleanStepOptions({ memory: true, maxToolRounds: 5 }), { memory: true, maxToolRounds: 5 });
  assert.deepStrictEqual(wf.cleanStepOptions({ memory: false }), { memory: false });
  assert.deepStrictEqual(wf.cleanStepOptions({ memory: 'yes', maxToolRounds: 0 }), {}, 'non-boolean memory and out-of-range limits are dropped');
  assert.deepStrictEqual(wf.cleanStepOptions({ maxToolRounds: 201 }), {});
  assert.deepStrictEqual(wf.cleanStepOptions({ maxToolRounds: 2.5 }), {});
});

test('explicitToolStatus prefers the client\'s own signal; text alone is not a signal', () => {
  assert.strictEqual(wf.explicitToolStatus({ is_error: true, content: 'fine' }), 'error');
  assert.strictEqual(wf.explicitToolStatus({ is_error: false, content: 'Error: looks bad' }), 'ok');
  assert.strictEqual(wf.explicitToolStatus({ status: 'success' }), 'ok');
  assert.strictEqual(wf.explicitToolStatus({ status: 'failed' }), 'error');
  assert.strictEqual(wf.explicitToolStatus({ error: 'boom' }), 'error');
  assert.strictEqual(wf.explicitToolStatus({ content: 'Error: x' }), null);
});

test('recorded tool results say whether their status was explicit or inferred; evidence counts the inferred part', () => {
  const reg = wf.createSessionRegistry();
  const report = wf.newReport({ runId: 'r', contextVersion: 'v', steps: [{}] });
  report.tools.push({ stage: 1, source: 'client', id: 'x', name: 'run', status: 'requested' }, { stage: 1, source: 'client', id: 'y', name: 'run', status: 'requested' });
  const sess = reg.register({ report }, [{ id: 'x', function: { name: 'run' } }, { id: 'y', function: { name: 'run' } }], 'k2');
  reg.recordResults(sess, [{ role: 'tool', tool_call_id: 'x', content: 'Error: but the client says ok', is_error: false }, { role: 'tool', tool_call_id: 'y', content: 'done' }]);
  assert.deepStrictEqual(report.tools.map(t => [t.id, t.status, t.statusSource]), [['x', 'ok', 'explicit'], ['y', 'ok', 'inferred']]);
  assert.deepStrictEqual(wf.stageEvidence(report, 1), { observed: 2, ok: 2, failed: 0, awaiting: 0, okInferred: 1, failedInferred: 0 });
});

test('tool output reported by an agent CLI is explicit', async () => {
  const r = await wf.runWorkflow({ runId: 'r', steps: [{ employeeId: 'e' }], input: 'x',
    executeStep: async () => ({ text: 'done', tools: [{ id: 't1', name: 'Bash', status: 'ok', source: 'claude' }] }) });
  assert.strictEqual(r.report.tools[0].statusSource, 'explicit');
});

test('stopToolStage ends the step and the workflow as blocked, with the reason recorded', async () => {
  const steps = [{ employeeId: 'e1', useClientTools: true }, { employeeId: 'e2' }];
  const a = await wf.runWorkflow({ runId: 'r', steps, input: 'x', isToolStep: (i) => i === 0, executeStep: textStep(),
    executeToolStep: async () => ({ content: '', tool_calls: [{ id: 'z', function: { name: 'run' } }] }) });
  wf.stopToolStage(a.report, 0, 'step 1 reached its tool round limit (3)');
  assert.strictEqual(a.report.status, 'blocked'); assert.ok(a.report.finishedAt);
  assert.strictEqual(a.report.stages[0].status, 'tool_limit');
  assert.deepStrictEqual(a.report.errors.pop(), { stage: 1, error: 'step 1 reached its tool round limit (3)', kind: 'tool_limit' });
  assert.deepStrictEqual(a.report.transitions.pop(), { from: 1, to: null, decision: 'blocked', reason: 'step 1 reached its tool round limit (3)' });
});
