'use strict';
// Per-step context selection in lib/workflow-engine.js: step options (validation for import), which attached files /
// external context / input / earlier outputs / memory each step receives, the report of what was delivered, and
// that nothing selected is cut. Generic names only. Run: node --test test/*.test.js
const test = require('node:test');
const assert = require('node:assert');
const wf = require('../lib/workflow-engine');

const big = (tag, n) => `${tag}-START ` + 'x'.repeat(n) + ` ${tag}-END`;
const FILES = [
  { name: 'spec.md', text: big('SPEC', 40000), chars: 40020, truncated: false },
  { name: 'data.json', text: '{"k":1}', chars: 7, truncated: false },
  { name: 'copy-of-data.json', text: '{"k":1}', chars: 7, truncated: false },
  { name: 'notes.txt', text: 'NOTES-BODY', chars: 10, truncated: true },
];
async function run(steps, o = {}) {
  const prompts = [], selections = [];
  const r = await wf.runWorkflow({ runId: 'run_t', steps, input: o.input ?? 'INPUT-BODY', request: o.request ?? 'the request', context: o.context ?? 'EXTERNAL-DOC',
    attachments: o.attachments ?? FILES, memory: o.memory, isToolStep: o.isToolStep, executeToolStep: o.executeToolStep, leadParts: o.leadParts,
    executeStep: async ({ index, prompt, selection }) => { prompts[index] = prompt; selections[index] = selection; return { text: o.outputs ? o.outputs[index] : `OUT-${index + 1}` }; } });
  return { r, prompts, selections };
}

test('validateStepOptions keeps valid values, omits defaults and reports what it cannot keep', () => {
  const full = { requires: ['tools'], onMissing: 'skip', history: 'none', input: 'request', attachments: ['*.json', 'spec.md'], context: ['external'], memory: false, maxToolRounds: 7 };
  const v = wf.validateStepOptions(full);
  assert.deepStrictEqual(v.options, full); assert.deepStrictEqual(v.warnings, []);
  // defaults are not stored (absent = default), so a saved / exported step stays minimal and round-trips
  assert.deepStrictEqual(wf.validateStepOptions({ history: 'previous', input: 'full', onMissing: 'block', requires: ['tools'] }).options, { requires: ['tools'] });
  assert.deepStrictEqual(wf.cleanStepOptions({ context: ['external', 'structure'] }), { context: 'all' });
  assert.deepStrictEqual(wf.cleanStepOptions({ context: [] }), { context: 'none' });
  assert.deepStrictEqual(wf.cleanStepOptions({ attachments: [] }), { attachments: 'none' });
  const bad = wf.validateStepOptions({ history: 'some', input: 'x', attachments: 5, context: ['web'], memory: 'yes', maxToolRounds: 0, onMissing: 'skip' });
  assert.deepStrictEqual(bad.options, { context: 'none' });
  for (const k of ['history', 'input', 'attachments', 'context', 'memory', 'maxToolRounds', 'onMissing']) assert.ok(bad.warnings.some(w => w.startsWith(k + ':')), `warning for ${k}`);
});

test('selectAttachments: default by step kind, all / none / patterns, identical content once', () => {
  const names = (xs) => xs.map(f => f.name);
  assert.deepStrictEqual(names(wf.selectAttachments({}, FILES).included), ['spec.md', 'data.json', 'notes.txt']);
  assert.deepStrictEqual(wf.selectAttachments({}, FILES).duplicates.map(d => [d.file.name, d.of.name]), [['copy-of-data.json', 'data.json']]);
  assert.deepStrictEqual(names(wf.selectAttachments({}, FILES, { tool: true }).included), [], 'a tool step gets none by default (as before)');
  assert.deepStrictEqual(names(wf.selectAttachments({ attachments: 'all' }, FILES, { tool: true }).included).length, 3);
  assert.deepStrictEqual(names(wf.selectAttachments({ attachments: 'none' }, FILES).omitted).length, 4);
  const p = wf.selectAttachments({ attachments: ['SPEC.MD', 'note?.txt'] }, FILES);
  assert.deepStrictEqual(names(p.included), ['spec.md', 'notes.txt']); assert.deepStrictEqual(names(p.omitted), ['data.json', 'copy-of-data.json']);
  assert.deepStrictEqual(names(wf.selectAttachments({ attachments: ['*.json'] }, FILES).included), ['data.json']);
  assert.deepStrictEqual(names(wf.selectAttachments({ attachments: ['a.(b'] }, [{ name: 'a.(b', text: 'z' }]).included), ['a.(b'], 'regex characters are literal');
});

test('one memory rule: the run switch, then the step option, else the first step only', () => {
  assert.strictEqual(wf.stepMemory({}, 0, true), true); assert.strictEqual(wf.stepMemory({}, 1, true), false);
  assert.strictEqual(wf.stepMemory({ memory: true }, 3, true), true); assert.strictEqual(wf.stepMemory({ memory: false }, 0, true), false);
  assert.strictEqual(wf.stepMemory({ memory: true }, 0, false), false, 'run memory off wins');
});

test('default steps receive what they received before, with every attached file in full exactly once per step', async () => {
  const { r, prompts, selections } = await run([{ instruction: 'A' }, { instruction: 'B' }]);
  assert.strictEqual(r.status, 'complete');
  for (const p of prompts) {
    assert.ok(p.includes(FILES[0].text), 'a 40,000-character file is delivered whole');
    assert.ok(p.includes('EXTERNAL-DOC') && p.includes('INPUT-BODY'));
    assert.strictEqual(p.split('{"k":1}').length - 1, 1, 'identical content is given once');
    assert.match(p, /copy-of-data\.json has the same content as data\.json/);
  }
  assert.ok(prompts[1].includes('FULL OUTPUT OF THE PREVIOUS STEP') && prompts[1].includes('OUT-1'));
  assert.deepStrictEqual(selections.map(s => s.memory), [true, false]);
  assert.deepStrictEqual(selections.map(s => s.structure), [true, true]);
  const c = r.report.stages[0].context;
  assert.deepStrictEqual(c.attachments.map(a => a.name), ['spec.md', 'data.json', 'notes.txt']);
  assert.strictEqual(c.attachments[0].chars, FILES[0].text.length); assert.strictEqual(c.attachments[2].truncatedAtAttach, true);
  assert.strictEqual(c.input, 'full'); assert.strictEqual(c.external, 'EXTERNAL-DOC'.length); assert.strictEqual(c.promptChars, prompts[0].length);
});

test('per-step selection: files, input, earlier outputs and context follow each step\'s options; left-out files are named', async () => {
  const steps = [
    { instruction: 'A', attachments: ['spec.md'], context: 'none' },
    { instruction: 'B', attachments: 'none', input: 'request', context: ['structure'], memory: true },
    { instruction: 'C', history: 'none', attachments: ['*.json'] },
  ];
  const { r, prompts, selections } = await run(steps);
  assert.ok(prompts[0].includes(FILES[0].text) && !prompts[0].includes('NOTES-BODY') && !prompts[0].includes('EXTERNAL-DOC'));
  assert.match(prompts[0], /ATTACHED FILES NOT INCLUDED IN THIS STEP[\s\S]*- data\.json \(7 chars\)[\s\S]*- notes\.txt \(10 chars\)/);
  assert.ok(!prompts[1].includes('SPEC-START') && !prompts[1].includes('INPUT-BODY') && !prompts[1].includes('EXTERNAL-DOC'));
  assert.ok(prompts[1].includes('the request') && prompts[1].includes('- spec.md (40020 chars)'));
  assert.ok(!prompts[2].includes('FULL OUTPUT OF THE PREVIOUS STEP') && !prompts[2].includes('OUT-2'), 'history none: no previous output');
  assert.ok(prompts[2].includes('{"k":1}') && !prompts[2].includes('SPEC-START'));
  assert.doesNotMatch(prompts[2], /and the full output of the previous step/);
  assert.deepStrictEqual(selections.map(s => [s.memory, s.structure, s.external]), [[true, false, false], [true, true, false], [false, true, true]]);
  const cs = r.report.stages.map(s => s.context);
  assert.deepStrictEqual(cs.map(c => c.attachmentsNotIncluded), [['data.json', 'copy-of-data.json', 'notes.txt'], ['spec.md', 'data.json', 'copy-of-data.json', 'notes.txt'], ['spec.md', 'notes.txt']]);
  assert.deepStrictEqual(cs.map(c => [c.input, c.history, c.previousOutput]), [['full', 'previous', false], ['request', 'previous', true], ['full', 'none', false]]);
});

test('run memory off: no step gets memory, whatever the step says', async () => {
  const { selections } = await run([{ instruction: 'A', memory: true }, { instruction: 'B', memory: true }], { memory: false });
  assert.deepStrictEqual(selections.map(s => s.memory), [false, false]);
});

test('client-tool step: same memory rule, memory / structure placed in its kept prompt, files only when selected', async () => {
  let toolPrompt = null, toolSel = null;
  const o = { isToolStep: (i) => i === 0, leadParts: (i, s, sel) => [sel.memory ? 'MEMORY-BLOCK' : '', sel.structure ? 'STRUCTURE-BLOCK' : ''],
    executeToolStep: async ({ prompt, selection }) => { toolPrompt = prompt; toolSel = selection; return { content: 'applied', tool_calls: [] }; } };
  await run([{ instruction: 'T' }, { instruction: 'B' }], o);
  assert.ok(toolPrompt.startsWith('MEMORY-BLOCK'), 'first step: memory (as for text steps)');
  assert.ok(!toolPrompt.includes('STRUCTURE-BLOCK') && !toolPrompt.includes('SPEC-START') && toolPrompt.includes('EXTERNAL-DOC'), 'defaults as before');
  assert.match(toolPrompt, /- spec\.md \(40020 chars\)/, 'files not given are still named');
  assert.strictEqual(toolSel.tool, true);
  await run([{ instruction: 'T', attachments: ['notes.txt'], context: 'all', memory: false }], o);
  assert.ok(toolPrompt.includes('NOTES-BODY') && toolPrompt.includes('STRUCTURE-BLOCK') && !toolPrompt.includes('MEMORY-BLOCK'));
});

test('history all: earlier outputs are given whole (no silent cut)', async () => {
  const long = big('EARLY', 45000);
  const { prompts } = await run([{ instruction: 'A' }, { instruction: 'B' }, { instruction: 'C', history: 'all' }], { outputs: [long, 'second', 'third'], attachments: [] });
  assert.ok(prompts[2].includes(long), 'a 45,000-character earlier output arrives whole');
  assert.doesNotMatch(prompts[2], /chars trimmed/);
});

test('the context version changes when the attached content changes', async () => {
  const a = await run([{ instruction: 'A' }], { attachments: [{ name: 'f.txt', text: 'one' }] });
  const b = await run([{ instruction: 'A' }], { attachments: [{ name: 'f.txt', text: 'two' }] });
  assert.notStrictEqual(a.r.contextVersion, b.r.contextVersion);
});
