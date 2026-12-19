'use strict';
// External context: completeness / freshness classification, the workflow context policy, blockers, and per-step
// delivery (each external document recorded per step; an attached copy of it delivered once). Engine only, no server.
// Generic names only. Run: node --test test/*.test.js
const test = require('node:test');
const assert = require('node:assert');
const wf = require('../lib/workflow-engine');

test('completeness comes only from the source\'s own flags', () => {
  assert.strictEqual(wf.sourceCompleteness({ truncated: true }), 'incomplete');
  assert.strictEqual(wf.sourceCompleteness({ truncated: false, pagination: { hasMore: true } }), 'incomplete', 'more pages beat truncated: false');
  assert.strictEqual(wf.sourceCompleteness({ pagination: { has_more: true } }), 'incomplete');
  assert.strictEqual(wf.sourceCompleteness({ complete: false }), 'incomplete');
  assert.strictEqual(wf.sourceCompleteness({ truncated: false, pagination: { hasMore: false } }), 'complete');
  assert.strictEqual(wf.sourceCompleteness({ complete: true }), 'complete');
  assert.strictEqual(wf.sourceCompleteness({ title: 'x' }), 'unknown', 'silence is not completeness');
  assert.strictEqual(wf.sourceCompleteness(null), 'unknown');
  assert.strictEqual(wf.sourceCompleteness('text'), 'unknown');
  const d = wf.completenessDetail({ truncated: true, blockCount: 100, characterCount: 15668, hasNestedBlocks: true, pagination: { hasMore: true } });
  assert.match(d, /truncated: true/); assert.match(d, /more pages exist/); assert.match(d, /100 blocks returned/); assert.match(d, /has nested blocks/);
});

test('freshness: fresh, cached, stale, unavailable', () => {
  const now = Date.parse('2026-01-02T00:00:00Z');
  assert.strictEqual(wf.contextFreshness({ available: false }), 'unavailable');
  assert.strictEqual(wf.contextFreshness({ fetchedThisRun: true, fetchedAt: '2020-01-01' }), 'fresh');
  assert.strictEqual(wf.contextFreshness({ fetchedAt: '2026-01-01T23:00:00Z', maxAgeMs: 24 * 3600e3, now }), 'cached');
  assert.strictEqual(wf.contextFreshness({ fetchedAt: '2025-12-30T00:00:00Z', maxAgeMs: 24 * 3600e3, now }), 'stale');
  assert.strictEqual(wf.contextFreshness({ fetchedAt: '', now }), 'stale', 'an undated copy is never called cached');
});

test('context policy: validation keeps only known values, merge takes the strictest', () => {
  assert.deepStrictEqual(wf.validateContextPolicy({ freshness: 'fresh', requireComplete: true, maxAgeHours: 6 }), { policy: { freshness: 'fresh', requireComplete: true, maxAgeHours: 6 }, warnings: [] });
  assert.deepStrictEqual(wf.validateContextPolicy({ freshness: 'cache', requireComplete: false, maxAgeHours: 0 }).policy, null, 'defaults are not stored');
  const bad = wf.validateContextPolicy({ freshness: 'live', requireComplete: 'yes', maxAgeHours: -1, other: 1 });
  assert.strictEqual(bad.policy, null); assert.strictEqual(bad.warnings.length, 4, bad.warnings.join('\n'));
  assert.deepStrictEqual(wf.validateContextPolicy([]).policy, null);
  const m = wf.mergeContextPolicy({ maxAgeHours: 12 }, null, { freshness: 'fresh' }, { maxAgeHours: 3, requireComplete: true });
  assert.deepStrictEqual(m, { freshness: 'fresh', requireComplete: true, maxAgeHours: 3 });
  assert.deepStrictEqual(wf.mergeContextPolicy(), { freshness: 'cache', requireComplete: false, maxAgeHours: 0 });
});

test('blockers: required fresh / complete context is never substituted', () => {
  const docs = [
    { name: 'A', freshness: 'cached', completeness: 'complete' },
    { name: 'B', freshness: 'fresh', completeness: 'incomplete', detail: 'truncated: true' },
    { name: 'C', freshness: 'unavailable', completeness: 'unknown', error: 'HTTP 502' },
    { name: 'D', freshness: 'fresh', completeness: 'unknown' },
  ];
  assert.deepStrictEqual(wf.contextBlockers(docs, { freshness: 'cache' }), [], 'cache allowed, nothing required: nothing blocks (problems are reported, not fatal)');
  const fresh = wf.contextBlockers(docs, { freshness: 'fresh' });
  assert.deepStrictEqual(fresh.map(b => b.name), ['A', 'C']);
  assert.match(fresh[0].reason, /only a cached copy/); assert.match(fresh[1].reason, /HTTP 502/);
  const complete = wf.contextBlockers(docs, { requireComplete: true });
  assert.deepStrictEqual(complete.map(b => b.name), ['B', 'C', 'D']);
  assert.match(complete[0].reason, /reports it as incomplete \(truncated: true\)/); assert.match(complete[2].reason, /does not report/);
  assert.deepStrictEqual(wf.contextBlockers([{ name: 'E', freshness: 'cached', completeness: 'complete', required: true }], {}).map(b => b.name), ['E'], 'a required re-fetch that failed blocks');
});

test('dedupe against context: an identical string is referenced once, everything else in the file is kept', () => {
  const doc = 'Line one of a long project document.\n'.repeat(20);
  const docs = [{ label: 'Proj', key: wf.docKey(doc) }];
  const file = JSON.stringify({ source: 'x', data: { pageId: 'p-1', truncated: true, report: doc, tasks: ['t-1', 't-2'] } }, null, 2);
  const r = wf.dedupeAgainstContext(file, docs);
  assert.deepStrictEqual(r.replaced, ['Proj']);
  const j = JSON.parse(r.text);
  assert.deepStrictEqual({ ...j.data, report: undefined }, { pageId: 'p-1', truncated: true, report: undefined, tasks: ['t-1', 't-2'] }, 'ids, flags and tasks kept');
  assert.match(j.data.report, /identical to the external context document "Proj"/);
  assert.strictEqual(wf.dedupeAgainstContext(doc, docs).replaced.length, 1, 'a file that IS the document');
  assert.strictEqual(wf.dedupeAgainstContext('  ' + doc.replace(/\n/g, '\n  '), docs).replaced.length, 1, 'whitespace differences still match');
  const other = JSON.stringify({ report: doc + 'one more line that differs' });
  assert.deepStrictEqual(wf.dedupeAgainstContext(other, docs), { text: other, replaced: [] }, 'different text is never replaced');
  assert.deepStrictEqual(wf.dedupeAgainstContext('not json ' + doc.slice(5), docs).replaced, []);
});

test('runWorkflow: each step records the documents it got; the attached copy is deduplicated only where the document is delivered', async () => {
  const doc = 'PROJECT DOC: current scope, restrictions and approvals.\n'.repeat(10);
  const context = `<live_notion_status project="P" freshness="fresh" completeness="incomplete">\n${doc}\n</live_notion_status>`;
  const file = { name: 'ctx.json', text: JSON.stringify({ data: { pageId: 'pg-9', truncated: true, report: doc } }, null, 2), completeness: 'incomplete' };
  const contextDocs = [{ label: 'P', key: wf.docKey(doc), chars: doc.trim().length, freshness: 'fresh', completeness: 'incomplete', fetchedAt: '2026-01-01T00:00:00Z', id: 'pg-9' }];
  const prompts = [];
  const r = await wf.runWorkflow({
    steps: [{ instruction: 'one', attachments: 'all', context: ['external'] }, { instruction: 'two', attachments: 'all', context: 'none' }, { instruction: 'three' }],
    input: 'do it', context, contextDocs, contextInfo: { policy: { freshness: 'fresh' }, documents: [{ name: 'P', freshness: 'fresh', completeness: 'incomplete' }] },
    attachments: [file], memory: false,
    executeStep: async ({ prompt }) => { prompts.push(prompt); return { text: 'STATUS: COMPLETE' }; },
  });
  assert.strictEqual(r.status, 'complete');
  const count = (p) => (p.match(/PROJECT DOC: current scope/g) || []).length;
  assert.strictEqual(count(prompts[0]), 10, 'step 1: the document once (context); the attachment references it');
  assert.ok(prompts[0].includes('"pageId": "pg-9"') && prompts[0].includes('identical to the external context document \\"P\\"'));
  assert.strictEqual(count(prompts[1]), 10, 'step 2 has no external context: it gets the attachment in full');
  assert.ok(!prompts[1].includes('<live_notion_status') && !prompts[1].includes('identical to the external'));
  assert.strictEqual(count(prompts[2]), 10, 'step 3 (defaults): context + referenced attachment');
  const [s1, s2, s3] = r.report.stages.map(s => s.context);
  assert.deepStrictEqual(s1.externalDocs, [{ label: 'P', sha256: contextDocs[0].key.slice(0, 16), chars: contextDocs[0].chars, freshness: 'fresh', completeness: 'incomplete', fetchedAt: '2026-01-01T00:00:00Z', id: 'pg-9' }]);
  assert.deepStrictEqual(s1.attachments[0].dedupedAgainstContext, ['P']); assert.strictEqual(s1.attachments[0].sourceCompleteness, 'incomplete');
  assert.strictEqual(s2.externalDocs, undefined); assert.strictEqual(s2.attachments[0].dedupedAgainstContext, undefined);
  assert.ok(s3.externalDocs && s3.attachments[0].dedupedAgainstContext);
  assert.deepStrictEqual(r.report.externalContext.policy, { freshness: 'fresh' }, 'the run\'s policy is in the report');
});
