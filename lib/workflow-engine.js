'use strict';
// Generic workflow (chain) engine: runs the configured steps in order, any number of them, with whatever employees
// and instructions the user saved. Nothing here knows stage names, models, projects or a development process.
//   - every step gets the same run header (run id, context version, the verbatim request), the full original input,
//     the external context and the previous step's output - nothing mandatory is truncated
//   - control markers (optional; workflows without them simply run every step):
//       STATUS: CONTINUE | COMPLETE | DONE | [STAGE_<n>_DONE]   this step is finished -> the next configured step
//       [STOP_CHAIN]  STATUS: STOP_CHAIN                        stop the workflow after this step
//       [WORKFLOW_COMPLETE]  STATUS: WORKFLOW_COMPLETE          the whole workflow is finished
//       STATUS: BLOCKED | SCOPE_VIOLATION (+ REASON: ...)       stop, reported as blocked / violation
//       RUN_ID / CONTEXT_VERSION                                when present they must match this run (stale plans stop)
//     a step's COMPLETE is only that step's completion; it never ends the workflow early.
//   - each step runs at most once per run (also across client-tool continuations)
//   - a report records every invocation, transition decision, observed tool execution, error and the final status
//   - optional per-step settings (saved with the chain; absent = the previous behaviour):
//       requires: ['tools' | 'client_tools' | 'native_tool_calling' | 'agent_tools' | 'local_workspace', ...]
//         checked before the step runs against what the server says is available (capabilities()); a step that
//         requires a tool capability must also show observed tool execution, model text alone does not count
//       onMissing: 'block' (default) | 'skip' | 'continue'   what happens when a requirement is not met
//       history: 'previous' (default) | 'all' | 'none'        'all' = also every earlier step's output + evidence,
//                                                              'none' = not even the previous step's output
//       input: 'full' (default) | 'request'   'request' = only the verbatim request (run header), not the full
//                                             original input (conversation / editor context)
//       attachments: 'all' | 'none' | ['name or pattern', ...]   which attached files the step receives in full
//         (patterns: * and ?, case-insensitive). Absent = as before: text steps get all, a client-tool step none.
//         Files a step does not receive are listed by name and size in its prompt - never dropped silently.
//       context: 'all' | 'none' | ['external' | 'structure', ...]   external documents supplied with the run and the
//         repository structure snapshot. Absent = as before: text steps get both, a client-tool step external only.
//       memory: true | false        project memory (MEMORY.md) for this step; absent = only the first step gets it.
//         The run's own memory switch (panel "Use memory" / API useMemory) is the master switch: off = no step gets
//         it. The same rule applies to text steps and client-tool steps.
//       maxToolRounds: 1-200        tool-call rounds this client-tool step may request (absent = the global setting)
//   - external context documents (o.contextDocs) are recorded per step with their hash, freshness (fresh / cached /
//     stale) and completeness as their source reports it (complete / incomplete / unknown); an attached file that
//     repeats one of them is given to that step as a reference, never as a second copy (see dedupeAgainstContext)
// Zero dependencies.
const crypto = require('crypto');
const { captureGitState, diffGitStates, summarizeGit } = require('./git-verify');

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const nowIso = () => new Date().toISOString();
// one key per project however it is spelled ("Example-Project", "example project", "EXAMPLE_PROJECT")
const projectKey = (name) => String(name || '').normalize('NFKC').toLowerCase().replace(/‌/g, ' ').replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim();

// ---------- run header ----------
const HEADER_OPEN = '<workflow_run';
const HEADER_RE = /<workflow_run\b[^>]*>[\s\S]*?(?:<\/workflow_run>|$)/g;
const stripRunHeaders = (t) => String(t || '').replace(HEADER_RE, '').trim();
function contextVersionOf({ input = '', request = '', context = '' }) { return sha(`${input}\u0000${request}\u0000${context}`).slice(0, 12); }
function formatRunHeader({ runId, contextVersion, index, total, stageName, request }) {
  return `<workflow_run run_id="${runId}" context_version="${contextVersion}" step="${index + 1}" of="${total}">
RUN_ID: ${runId}
CONTEXT_VERSION: ${contextVersion}
STEP: ${index + 1} of ${total}${stageName ? ` (${stageName})` : ''}
ORIGINAL USER REQUEST (verbatim, applies to every step):
"""
${request}
"""
Workflow control (optional): finishing your own step needs no marker - the next step starts automatically.
To stop the whole workflow after this step, write [STOP_CHAIN] on its own line; when you cannot proceed, write
"STATUS: BLOCKED" and "REASON: ..."; when the entire workflow's goal is already achieved, write [WORKFLOW_COMPLETE].
If you print RUN_ID or CONTEXT_VERSION, copy the values above exactly.
</workflow_run>`;
}
// long texts: keep the head and the tail (instructions sit at both ends), trim the middle
function clipMiddle(text, max) {
  const t = String(text || ''); if (!max || t.length <= max) return t;
  const head = Math.floor(max * 0.6), tail = max - head;
  return `${t.slice(0, head)}\n…[${t.length - max} chars trimmed]…\n${t.slice(-tail)}`;
}

// tool output kept in the report: secrets masked, size-limited (history is shown in the panel and sent to webhooks)
const SECRET_RES = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, '[REDACTED PRIVATE KEY]'],
  [/\b(?:sk-ant-[\w-]{16,}|sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_\w{20,}|xox[abprs]-[\w-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|nvapi-[\w-]{20,}|glpat-[\w-]{20,}|eyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{10,})\b/g, '[REDACTED]'],
  [/(\bBearer\s+)[\w.~+/=-]{12,}/gi, '$1[REDACTED]'],
  [/(:\/\/[^\s:/@]+:)[^\s@/]+@/g, '$1[REDACTED]@'],
  [/(\b(?:[A-Za-z0-9_]*(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credentials?)[A-Za-z0-9_]*|DATABASE_URL)["']?\s*[:=]\s*["']?)[^\s"',;]{4,}/gi, '$1[REDACTED]'],
];
function redactSecrets(text) { let t = String(text == null ? '' : text); for (const [re, to] of SECRET_RES) t = t.replace(re, to); return t; }
const TOOL_RESULT_MAX = 2000, TOOL_RESULTS_TOTAL = 64000;
function keepToolResult(report, text) {
  if (text == null || text === '') return null;
  const used = report.tools.reduce((n, t) => n + (t.result ? t.result.length : 0), 0);
  if (used >= TOOL_RESULTS_TOTAL) return null;
  return clipMiddle(redactSecrets(typeof text === 'string' ? text : JSON.stringify(text)), Math.min(TOOL_RESULT_MAX, TOOL_RESULTS_TOTAL - used));
}

// identical external documents (same text after whitespace normalisation) -> one entry, all their items kept for metadata
function dedupeDocuments(items, textOf) {
  const groups = new Map();
  for (const it of items || []) {
    const k = sha(String(textOf(it) || '').replace(/\s+/g, ' ').trim());
    if (groups.has(k)) groups.get(k).all.push(it); else groups.set(k, { first: it, all: [it] });
  }
  return [...groups.values()];
}

// ---------- external context documents: completeness, freshness, policy, delivery ----------
// A document's identity: its text after whitespace normalisation (the same rule dedupeDocuments uses).
const docKey = (text) => sha(String(text == null ? '' : text).replace(/\s+/g, ' ').trim());
// completeness is taken from what the SOURCE reports about its own answer, never guessed from the text:
//   incomplete  truncated: true, complete: false, or more pages exist (pagination.hasMore / has_more, hasMore / has_more)
//   complete    truncated: false or complete: true, and no further page
//   unknown     the source says nothing either way
function sourceCompleteness(meta) {
  const m = meta && typeof meta === 'object' && !Array.isArray(meta) ? meta : {};
  const pg = m.pagination && typeof m.pagination === 'object' ? m.pagination : {};
  const more = [pg.hasMore, pg.has_more, m.hasMore, m.has_more].some(v => v === true);
  if (m.truncated === true || m.complete === false || more) return 'incomplete';
  if (m.truncated === false || m.complete === true) return 'complete';
  return 'unknown';
}
// what the source said about its cut, in one line (only fields it actually returned)
function completenessDetail(meta) {
  const m = meta && typeof meta === 'object' ? meta : {}, pg = m.pagination && typeof m.pagination === 'object' ? m.pagination : {};
  const parts = [];
  if (m.truncated === true) parts.push('truncated: true');
  if (m.complete === false) parts.push('complete: false');
  if ([pg.hasMore, pg.has_more, m.hasMore, m.has_more].some(v => v === true)) parts.push('more pages exist');
  if (Number.isFinite(m.blockCount)) parts.push(`${m.blockCount} blocks returned`);
  if (Number.isFinite(m.characterCount)) parts.push(`${m.characterCount} characters returned`);
  if (m.hasNestedBlocks === true) parts.push('has nested blocks');
  if (m.pagesFetched > 1) parts.push(`${m.pagesFetched} pages fetched`);
  if (m.paginationNote) parts.push(m.paginationNote);
  return parts.join(', ');
}
// fresh: fetched for this run; cached: an earlier copy within maxAgeMs; stale: an earlier copy older than that;
// unavailable: nothing usable could be obtained
function contextFreshness({ available = true, fetchedThisRun = false, fetchedAt = '', maxAgeMs = 0, now = Date.now() } = {}) {
  if (!available) return 'unavailable';
  if (fetchedThisRun) return 'fresh';
  const age = now - Date.parse(fetchedAt || '');
  if (!Number.isFinite(age) || (maxAgeMs > 0 && age > maxAgeMs)) return 'stale';
  return 'cached';
}
// a workflow's external-context policy (saved with the chain; absent = the behaviour before: use the cache)
//   freshness: 'cache' (default) | 'fresh'   fresh = fetch every external document again before the run
//   requireComplete: true | false            true = a document its source reports as cut (or does not report on) stops the run
//   maxAgeHours: 0-8760                       a cached copy older than this is fetched again before the run (0 = no limit)
const FRESHNESS = new Set(['cache', 'fresh']);
function validateContextPolicy(p) {
  const warnings = [], o = {};
  if (p === undefined || p === null) return { policy: null, warnings };
  if (typeof p !== 'object' || Array.isArray(p)) return { policy: null, warnings: ['contextPolicy must be an object (ignored)'] };
  if (p.freshness !== undefined) { if (FRESHNESS.has(p.freshness)) { if (p.freshness !== 'cache') o.freshness = p.freshness; } else warnings.push(`contextPolicy.freshness ${JSON.stringify(p.freshness)} is not one of cache, fresh (ignored)`); }
  if (p.requireComplete !== undefined) { if (typeof p.requireComplete === 'boolean') { if (p.requireComplete) o.requireComplete = true; } else warnings.push('contextPolicy.requireComplete must be true or false (ignored)'); }
  if (p.maxAgeHours !== undefined) {
    const n = Number(p.maxAgeHours);
    if (Number.isFinite(n) && n >= 0 && n <= 8760 && p.maxAgeHours !== '' && p.maxAgeHours !== null) { if (n > 0) o.maxAgeHours = n; }
    else warnings.push(`contextPolicy.maxAgeHours ${JSON.stringify(p.maxAgeHours)} must be a number from 0 to 8760 (ignored)`);
  }
  for (const k of Object.keys(p)) if (!['freshness', 'requireComplete', 'maxAgeHours'].includes(k)) warnings.push(`contextPolicy: unknown field "${k}" (ignored)`);
  return { policy: Object.keys(o).length ? o : null, warnings };
}
const cleanContextPolicy = (p) => validateContextPolicy(p).policy;
// several sources (workflow, request header, the user's message) -> the strictest of them
function mergeContextPolicy(...ps) {
  const out = { freshness: 'cache', requireComplete: false, maxAgeHours: 0 };
  for (const p of ps) {
    if (!p) continue;
    if (p.freshness === 'fresh') out.freshness = 'fresh';
    if (p.requireComplete === true) out.requireComplete = true;
    if (p.maxAgeHours > 0) out.maxAgeHours = out.maxAgeHours > 0 ? Math.min(out.maxAgeHours, p.maxAgeHours) : p.maxAgeHours;
  }
  return out;
}
// documents that break the policy -> [{ name, reason }]; a non-empty list means the run must not start on them
// docs: [{ name, freshness, completeness, error, detail }]
function contextBlockers(docs, policy) {
  const p = policy || {}, out = [];
  for (const d of docs || []) {
    const why = [];
    if (d.freshness === 'unavailable' && (p.freshness === 'fresh' || p.requireComplete || d.required)) why.push(`it could not be fetched${d.error ? ` (${d.error})` : ''}`);
    else if (p.freshness === 'fresh' && d.freshness !== 'fresh') why.push(`fresh context is required, but only a ${d.freshness} copy is available`);
    else if (d.required && d.freshness !== 'fresh') why.push(`a re-fetch was required (copy older than the allowed age), but only a ${d.freshness} copy is available`);
    if (p.requireComplete && d.freshness !== 'unavailable' && d.completeness !== 'complete')
      why.push(d.completeness === 'incomplete' ? `complete context is required, but the source reports it as incomplete${d.detail ? ` (${d.detail})` : ''}`
        : 'complete context is required, but the source does not report whether it is complete');
    if (why.length) out.push({ name: d.name, reason: why.join('; ') });
  }
  return out;
}
// one attached file vs the external documents a step already receives: a string value (or the whole file) identical
// to one of them is replaced by a reference, so the step gets that text once. Everything else in the file is kept.
const DEDUPE_MIN_CHARS = 200;
function dedupeAgainstContext(text, docs) {
  const t = String(text == null ? '' : text), byKey = new Map((docs || []).filter(d => d && d.key).map(d => [d.key, d]));
  if (!byKey.size || t.length < DEDUPE_MIN_CHARS) return { text: t, replaced: [] };
  const ref = (d, n) => `[CrewProxy: identical to the external context document "${d.label}" given above in this step ` +
    `(sha256 ${d.key.slice(0, 12)}, ${n} characters); not repeated here]`;
  const whole = byKey.get(docKey(t));
  if (whole) return { text: ref(whole, t.length), replaced: [whole.label] };
  let j; try { j = JSON.parse(t); } catch { return { text: t, replaced: [] }; }
  const replaced = [];
  const walk = (v) => {
    if (typeof v === 'string') { if (v.length >= DEDUPE_MIN_CHARS) { const d = byKey.get(docKey(v)); if (d) { replaced.push(d.label); return ref(d, v.length); } } return v; }
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') { const o = {}; for (const [k, x] of Object.entries(v)) o[k] = walk(x); return o; }
    return v;
  };
  const out = walk(j);
  return replaced.length ? { text: JSON.stringify(out, null, 2), replaced } : { text: t, replaced: [] };
}

// ---------- step capabilities ----------
const TOOL_CAPS = new Set(['tools', 'client_tools', 'native_tool_calling', 'agent_tools']);
const POLICIES = new Set(['block', 'skip', 'continue']);
const stepRequires = (step) => (Array.isArray(step && step.requires) ? step.requires : step && typeof step.requires === 'string' ? [step.requires] : [])
  .map(x => String(x).trim().toLowerCase()).filter(Boolean);
const stepPolicy = (step) => (POLICIES.has(step && step.onMissing) ? step.onMissing : 'block');
const needsToolEvidence = (step) => stepRequires(step).some(c => TOOL_CAPS.has(c));
const HISTORY = new Set(['previous', 'all', 'none']), INPUTS = new Set(['full', 'request']), CONTEXT_KINDS = ['external', 'structure'];
// a saved step as the chain editor / import may send it -> only known optional fields survive (absent = default)
//   validateStepOptions also lists every value it could not keep, so an import never loses configuration silently
const STEP_OPTION_KEYS = ['requires', 'onMissing', 'history', 'input', 'attachments', 'context', 'memory', 'maxToolRounds', 'temperature'];
function validateStepOptions(s) {
  const o = {}, warnings = [], has = (k) => s && s[k] !== undefined && s[k] !== null;
  const bad = (k, why) => warnings.push(`${k}: ${why} (ignored)`);
  const reqAll = stepRequires(s), req = [...new Set(reqAll.filter(c => /^[a-z][a-z0-9_]{0,40}$/.test(c)))].slice(0, 8);
  if (reqAll.length !== req.length && has('requires')) bad('requires', 'invalid or duplicate capability names were dropped');
  if (req.length) o.requires = req;
  if (has('onMissing')) {
    if (!POLICIES.has(s.onMissing)) bad('onMissing', `"${s.onMissing}" is not one of block, skip, continue`);
    else if (!req.length) bad('onMissing', 'only applies to a step with "requires"');
    else if (s.onMissing !== 'block') o.onMissing = s.onMissing;
  }
  if (has('history')) { if (!HISTORY.has(s.history)) bad('history', `"${s.history}" is not one of previous, all, none`); else if (s.history !== 'previous') o.history = s.history; }
  if (has('input')) { if (!INPUTS.has(s.input)) bad('input', `"${s.input}" is not one of full, request`); else if (s.input !== 'full') o.input = s.input; }
  if (has('attachments')) {
    const a = s.attachments;
    if (a === 'all' || a === 'none') o.attachments = a;
    else if (Array.isArray(a)) {
      const sel = [...new Set(a.filter(x => typeof x === 'string').map(x => x.trim()).filter(x => x && x.length <= 200))].slice(0, 50);
      if (sel.length !== a.length) bad('attachments', 'entries must be non-empty file names or patterns (max 50, 200 chars)');
      o.attachments = sel.length ? sel : 'none';
    } else bad('attachments', 'must be "all", "none" or an array of file names / patterns');
  }
  if (has('context')) {
    const c = s.context;
    if (c === 'all' || c === 'none') o.context = c;
    else if (Array.isArray(c)) {
      const kinds = [...new Set(c.filter(x => CONTEXT_KINDS.includes(x)))];
      if (kinds.length !== c.length) bad('context', `entries must be ${CONTEXT_KINDS.join(' or ')}`);
      o.context = !kinds.length ? 'none' : kinds.length === CONTEXT_KINDS.length ? 'all' : kinds;
    } else bad('context', 'must be "all", "none" or an array of ' + CONTEXT_KINDS.join(' / '));
  }
  if (has('memory')) { if (typeof s.memory === 'boolean') o.memory = s.memory; else bad('memory', 'must be true or false'); }
  if (has('maxToolRounds')) { const mr = Number(s.maxToolRounds); if (Number.isInteger(mr) && mr >= 1 && mr <= 200) o.maxToolRounds = mr; else bad('maxToolRounds', 'must be an integer from 1 to 200'); }
  // sampling override for this step's employee ('' / absent = the employee's own setting); only HTTP models use it
  if (has('temperature') && s.temperature !== '') {
    const t = typeof s.temperature === 'number' ? s.temperature : typeof s.temperature === 'string' && s.temperature.trim() ? Number(s.temperature) : NaN;
    if (Number.isFinite(t) && t >= 0 && t <= 2) o.temperature = t; else bad('temperature', 'must be a number from 0 to 2');
  }
  return { options: o, warnings };
}
const cleanStepOptions = (s) => validateStepOptions(s || {}).options;

// ---------- per-step context selection ----------
const stepHistory = (step) => (HISTORY.has(step && step.history) ? step.history : 'previous');
// the one memory rule for every step kind: the run's switch first, then the step's own setting, else the first step only
const stepMemory = (step, index, runMemory = true) => !!runMemory && (typeof (step && step.memory) === 'boolean' ? step.memory : index === 0);
function stepContextKinds(step, { tool = false } = {}) {
  const c = step && step.context;
  if (c === 'all') return new Set(CONTEXT_KINDS);
  if (c === 'none') return new Set();
  if (Array.isArray(c)) return new Set(c.filter(x => CONTEXT_KINDS.includes(x)));
  return new Set(tool ? ['external'] : CONTEXT_KINDS); // absent: the behaviour before per-step selection
}
const globRe = (p) => new RegExp('^' + String(p).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$', 'i');
// -> { included: [file], omitted: [file], duplicates: [{ file, of }] }; identical content is delivered once
function selectAttachments(step, files, { tool = false } = {}) {
  const a = step && step.attachments, list = Array.isArray(files) ? files.filter(f => f && f.kind !== 'image') : [];
  let picked;
  if (a === 'all') picked = list;
  else if (a === 'none') picked = [];
  else if (Array.isArray(a)) { const res = a.map(globRe); picked = list.filter(f => res.some(re => re.test(String(f.name || '')))); }
  else picked = tool ? [] : list;
  const included = [], duplicates = [], seen = new Map();
  for (const f of picked) {
    const k = sha(String(f.text || ''));
    if (seen.has(k)) duplicates.push({ file: f, of: seen.get(k) }); else { seen.set(k, f); included.push(f); }
  }
  return { included, omitted: list.filter(f => !picked.includes(f)), duplicates };
}
const sizeLabel = (f) => `${Number(f.chars) || String(f.text || '').length} chars`;
function attachmentNote({ omitted, duplicates }) {
  const lines = [];
  if (omitted.length) lines.push('ATTACHED FILES NOT INCLUDED IN THIS STEP (this step is configured to receive only some of the attached files; ' +
    'they exist and earlier or later steps may use them):\n' + omitted.map(f => `- ${f.name} (${sizeLabel(f)})`).join('\n'));
  if (duplicates.length) lines.push('IDENTICAL ATTACHED FILES (given once):\n' + duplicates.map(d => `- ${d.file.name} has the same content as ${d.of.name}`).join('\n'));
  return lines.join('\n\n');
}
const defaultAttachmentBlock = (files) => files.map(f => `<attached_file name="${String(f.name).replace(/[&"<>]/g, '_')}">\n${f.text}\n</attached_file>`).join('\n\n');

// what a step is configured to do in this run, after defaults (recorded in the report, so a run shows the effective
// configuration it actually used - not only what was saved)
function effectiveStepConfig(step, { tool = false } = {}) {
  const a = step && step.attachments;
  return { toolStep: !!tool, requires: stepRequires(step), onMissing: stepPolicy(step), history: stepHistory(step),
    input: step && step.input === 'request' ? 'request' : 'full',
    attachments: a === 'all' || a === 'none' || Array.isArray(a) ? a : (tool ? 'none (default for a tool step)' : 'all (default)'),
    context: [...stepContextKinds(step, { tool })], memory: typeof (step && step.memory) === 'boolean' ? step.memory : 'first step only (default)',
    ...(step && step.maxToolRounds ? { maxToolRounds: step.maxToolRounds } : {}), ...(step && typeof step.temperature === 'number' ? { temperature: step.temperature } : {}) };
}
// one line of engine evidence for a step's output, given to the steps after it next to that output: what CrewProxy
// observed (tool access in this run, recorded tool requests and results), never what the output says about itself
// the recorded executions of one step, one line each: name, status, arguments and the start of the real result
function recordedTools(report, stageNo, perLine = 240) {
  const one = (v) => String(v || '').replace(/\s+/g, ' ').trim();
  return report.tools.filter(t => t.stage === stageNo).map(t => `  - ${t.name} ${t.status}${t.detail ? ` ${one(t.detail).slice(0, 160)}` : ''}` +
    (t.result ? ` -> ${one(t.result).slice(0, perLine)}` : t.error ? ` -> ${one(t.error).slice(0, perLine)}` : '')).join('\n');
}
function evidenceLine(report, k) {
  const st = report.stages.find(s => s.index === k); if (!st) return '';
  const ev = stageEvidence(report, k + 1), caps = Array.isArray(st.capabilities) ? st.capabilities : null;
  const access = st.toolStep ? 'editor (client) tools' : caps && caps.includes('tools') ? 'its own agent tools on a local workspace'
    : caps ? 'NONE (this step could not execute tools in this run)' : 'unknown';
  return `ENGINE EVIDENCE for step ${k + 1}: tool access ${access}; recorded tool executions ${ev.observed} (ok ${ev.ok}, failed ${ev.failed}, ` +
    `awaiting ${ev.awaiting}). Commands, outputs, hashes or exit codes in that output that no recorded tool execution backs are the model's ` +
    'own text, not verified execution.' + (ev.observed ? `\nRECORDED (arguments -> start of the real result):\n${recordedTools(report, k + 1)}` : '');
}

// ---------- markers ----------
// fenced / inline code is ignored, so a step that quotes a marker does not trigger it
const maskCode = (t) => String(t || '').replace(/```[\s\S]*?(```|$)/g, ' ').replace(/`[^`\n]*`/g, ' ');
function parseMarkers(text) {
  const t = maskCode(stripRunHeaders(text));
  const last = (re) => { let v = null; for (const m of t.matchAll(re)) v = m[1]; return v; };
  const status = last(/^[ \t>*_]*STATUS[*_]*\s*:\s*[*_]*\s*(CONTINUE|COMPLETE|COMPLETED|DONE|BLOCKED|SCOPE_VIOLATION|STOP_CHAIN|WORKFLOW_COMPLETE)\b/gim);
  const stageDone = last(/\[STAGE_(\d+)_DONE\]/g);
  return {
    status: status ? status.toUpperCase().replace(/^COMPLETED$/, 'COMPLETE') : null,
    runId: last(/^[ \t>*_]*RUN_ID[*_]*\s*:\s*`?([\w.:-]+)/gim),
    contextVersion: last(/^[ \t>*_]*CONTEXT_VERSION[*_]*\s*:\s*`?([\w.:-]+)/gim),
    stopChain: /\[STOP_CHAIN\]/.test(t) || status === 'STOP_CHAIN',
    workflowComplete: /\[WORKFLOW_COMPLETE\]/.test(t) || status === 'WORKFLOW_COMPLETE',
    stageDone: stageDone === null ? null : Number(stageDone),
    reason: (t.match(/^[ \t>*_]*(?:REASON|BLOCKED_REASON)[*_]*\s*:\s*(.+)$/im) || [])[1] || null,
  };
}
// -> { action: 'next' | 'stop', workflowStatus, stageStatus, reason }
function decideTransition({ markers: m, index, total, runId, contextVersion }) {
  const stop = (workflowStatus, reason, stageStatus = 'done') => ({ action: 'stop', workflowStatus, stageStatus, reason });
  if (m.runId && runId && m.runId !== runId) return stop('rejected', `stale run: the step answered for RUN_ID ${m.runId}, this run is ${runId}`, 'rejected');
  if (m.contextVersion && contextVersion && m.contextVersion !== contextVersion) return stop('rejected', `stale context: CONTEXT_VERSION ${m.contextVersion} does not match ${contextVersion}`, 'rejected');
  if (m.status === 'SCOPE_VIOLATION') return stop('scope_violation', m.reason || 'the step reported SCOPE_VIOLATION');
  if (m.status === 'BLOCKED') return stop('blocked', m.reason || 'the step reported BLOCKED');
  if (m.workflowComplete) return stop('complete', m.reason || 'the step marked the workflow complete');
  if (m.stopChain) return stop('stopped', m.reason || 'the step requested [STOP_CHAIN]');
  if (index + 1 >= total) return { action: 'stop', workflowStatus: 'complete', stageStatus: 'done', reason: 'last configured step finished' };
  return { action: 'next', workflowStatus: 'running', stageStatus: 'done', reason: m.status === 'COMPLETE' || m.status === 'DONE' || m.stageDone !== null ? 'step complete' : 'step finished' };
}

// ---------- report ----------
function newReport({ runId, contextVersion, steps, workspace, workflow }) {
  return { runId, contextVersion, startedAt: nowIso(), finishedAt: null, status: 'running', totalSteps: steps.length,
    ...(workflow ? { workflow } : {}),
    stages: [], transitions: [], tools: [], errors: [], workspace: workspace || { path: null, source: 'none' }, git: { enabled: false } };
}
const executedIndexes = (report) => new Set(report.stages.filter(s => s.invoked).map(s => s.index));
// observed tool events -> report.tools; model text that merely claims execution is never added here
function addTools(report, stageIndex, tools) {
  for (const t of tools || []) report.tools.push({ stage: stageIndex + 1, source: t.source || 'agent', id: t.id || null, name: t.name || '?',
    status: t.status || 'requested', ...(t.status && t.status !== 'requested' ? { statusSource: t.statusSource || 'explicit' } : {}), ...(t.error ? { error: redactSecrets(t.error).slice(0, 300) } : {}), ...(t.detail ? { detail: redactSecrets(t.detail).slice(0, 300) } : {}) });
  for (const t of tools || []) { const r = t.output != null ? keepToolResult(report, t.output) : null; const x = t.id && report.tools.find(y => y.id === t.id && y.stage === stageIndex + 1); if (r && x) x.result = r; }
}
// evidence of one step: tool executions the engine observed (never what the model wrote about them)
//   ok / failed count every result; okInferred / failedInferred are the part whose status was guessed from the result
//   text because the client sent no explicit error signal (confirmed = explicit)
function stageEvidence(report, stageNo) {
  const ts = report.tools.filter(t => t.stage === stageNo), inf = (s) => ts.filter(t => t.status === s && t.statusSource === 'inferred').length;
  return { observed: ts.length, ok: ts.filter(t => t.status === 'ok').length, failed: ts.filter(t => t.status === 'error').length, awaiting: ts.filter(t => t.status === 'requested').length,
    okInferred: inf('ok'), failedInferred: inf('error') };
}
// a client-tool step reached its tool round limit: the step and the workflow stop (the pending calls are not sent)
function stopToolStage(report, index, reason) {
  const st = report.stages.find(s => s.index === index);
  if (st) { st.status = 'tool_limit'; st.finishedAt = nowIso(); }
  report.errors.push({ stage: index + 1, error: reason, kind: 'tool_limit' });
  report.transitions.push({ from: index + 1, to: null, decision: 'blocked', reason });
  return finishReport(report, { status: 'blocked', reason });
}
function toolSummary(report) {
  const by = (s) => report.tools.filter(t => t.status === s).length;
  return { observed: report.tools.length, succeeded: by('ok'), failed: by('error'), awaitingResult: by('requested') };
}

// ---------- the loop ----------
// executeStep({ index, step, prompt, prev, selection }) -> { text, by, tools: [{ id, name, status: ok|error|requested, error, source }] }
// executeToolStep({ index, step, prompt, selection }) -> { content, tool_calls } (the step that receives the client's tools)
//   selection = { memory, structure, external, tool }: what this step is configured to receive (the server adds memory
//   and the structure snapshot for text steps itself; leadParts(index, step, selection) -> [strings] put in front of
//   a tool step's prompt, which is kept for its later tool rounds)
// extraParts(index, step) -> [strings] appended before the task (server notes); stageName(step, index) -> label
// attachments: [{ name, text, chars, truncated }] attached files, delivered per step (see selectAttachments);
//   formatAttachments(files) -> the block they are given in; memory: the run's memory switch (default true)
// git: { dir } enables verification of that work tree (optional)
async function runWorkflow(o) {
  const steps = o.steps || [];
  if (!steps.length) throw new Error('Workflow has no steps');
  const input = String(o.input || ''), request = String(o.request || o.input || ''), context = String(o.context || '').trim();
  const attachments = Array.isArray(o.attachments) ? o.attachments : [];
  // contextDocs: [{ label, key (docKey of its text), chars, freshness, completeness, fetchedAt?, id? }] - the documents
  // inside `context`, recorded per step and used to keep an identical attached copy from being delivered twice
  const contextDocs = Array.isArray(o.contextDocs) ? o.contextDocs.filter(d => d && d.key) : [];
  const formatAttachments = o.formatAttachments || defaultAttachmentBlock;
  const attKey = attachments.length ? '\u0000' + attachments.map(f => `${f.name}\u0000${sha(f.text || '')}`).join('\u0000') : '';
  const contextVersion = o.contextVersion || (o.report && o.report.contextVersion) || contextVersionOf({ input, request, context: context + attKey });
  const report = o.report || newReport({ runId: o.runId, contextVersion, steps, workspace: o.workspace,
    // the workflow this run executes and every step's effective configuration (defaults applied)
    workflow: { ...(o.workflow || {}), steps: steps.map((s, i) => ({ step: i + 1, employeeId: (s && (s.employeeId || s.employee)) || null,
      ...effectiveStepConfig(s, { tool: !!(o.executeToolStep && (o.isToolStep || ((x) => x === o.toolIndex))(i, s)) }) })) } });
  if (o.contextInfo && !report.externalContext) report.externalContext = o.contextInfo; // policy + every document's status, once per run
  const gitDir = o.git && o.git.dir;
  if (gitDir && !report.git.start) { const s = captureGitState(gitDir); report.git = s ? { enabled: true, root: s.root, start: s } : { enabled: false, reason: 'not a git work tree' }; }
  if (!gitDir && !report.git.enabled && !report.git.reason) report.git.reason = o.gitUnavailable || 'no local workspace for this run';
  const stageName = o.stageName || ((s, i) => s.name || `Step ${i + 1}`);
  const onEvent = o.onEvent || (() => {});
  const isToolStep = o.isToolStep || ((i) => i === o.toolIndex);
  const includeInput = o.includeInput || (() => true);
  const outputs = Array.isArray(o.outputs) ? o.outputs : []; // [index] -> { name, text } of every step that ran
  report.warnings = report.warnings || [];
  let prev = String(o.prev || ''), prevName = o.prevName || '';
  const done = executedIndexes(report);
  let result = { status: 'complete', reason: '' };
  for (let i = o.startIndex || 0; i < steps.length; i++) {
    const step = steps[i] || {}, name = stageName(step, i);
    if (done.has(i)) { report.transitions.push({ from: i + 1, to: i + 2, decision: 'duplicate_skipped', reason: 'step already executed in this run' }); continue; }
    // declared requirements -> checked before anything runs
    const requires = stepRequires(step), policy = stepPolicy(step);
    const capList = o.capabilities ? [...o.capabilities(i, step)] : null; // recorded for every step, required or not
    const avail = new Set(requires.length && capList ? capList : []);
    const missing = requires.filter(c => !avail.has(c));
    let missingNote = '';
    if (missing.length) {
      const why = `step ${i + 1} (${name}) requires ${missing.join(', ')}, which ${missing.length > 1 ? 'are' : 'is'} not available in this run`;
      report.errors.push({ stage: i + 1, error: why, kind: 'capability' });
      if (policy !== 'continue') {
        report.stages.push({ index: i, name, employeeId: step.employeeId || step.employee || null, invoked: false, status: policy === 'skip' ? 'skipped' : 'blocked',
          startedAt: nowIso(), finishedAt: nowIso(), requires, missing, policy });
        done.add(i);
        onEvent('capability', { index: i, total: steps.length, name, missing, policy });
        if (policy === 'skip') { report.transitions.push({ from: i + 1, to: i + 2 <= steps.length ? i + 2 : null, decision: 'skipped', reason: why }); continue; }
        report.transitions.push({ from: i + 1, to: null, decision: 'blocked', reason: why });
        result = { status: 'blocked', reason: why, stoppedAt: i + 1 }; break;
      }
      report.warnings.push({ stage: i + 1, warning: why + ' (policy: continue)' });
      missingNote = `NOTE: this step is configured to need ${missing.join(', ')}, which is not available in this run. Do not claim that you ran commands, ` +
        'used tools or changed files; say what could not be done and what should be checked.';
    }
    // what this step receives: its own selection (absent options = the behaviour before per-step selection)
    const tool = !!(o.executeToolStep && isToolStep(i, step));
    const kinds = stepContextKinds(step, { tool }), hist = stepHistory(step);
    const att = selectAttachments(step, attachments, { tool });
    const selection = { tool, memory: stepMemory(step, i, o.memory !== false), structure: kinds.has('structure'), external: kinds.has('external') && !!context };
    const withInput = !!input && input !== request && step.input !== 'request' && includeInput(i, step);
    const withPrev = i > 0 && !!prev && hist !== 'none';
    const parts = [...(tool && o.leadParts ? o.leadParts(i, step, selection) : []).filter(Boolean),
      formatRunHeader({ runId: report.runId, contextVersion, index: i, total: steps.length, stageName: name, request })];
    if (selection.external) parts.push(stripRunHeaders(context));
    // an attached file that repeats an external document this step already gets carries a reference instead
    const delivered = att.included.map(f => {
      const d = selection.external ? dedupeAgainstContext(f.text, contextDocs) : { text: String(f.text || ''), replaced: [] };
      return d.replaced.length ? { ...f, text: d.text, dedupedAgainstContext: [...new Set(d.replaced)] } : f;
    });
    if (delivered.length) parts.push(formatAttachments(delivered));
    const attNote = attachmentNote(att); if (attNote) parts.push(attNote);
    if (withInput) parts.push(`FULL ORIGINAL INPUT (conversation / editor context):\n"""\n${stripRunHeaders(input)}\n"""`);
    if (hist === 'all') { const h = earlierOutputs(report, outputs, i, prev); if (h) parts.push(h); }
    if (withPrev) {
      parts.push(`FULL OUTPUT OF THE PREVIOUS STEP (step ${i}${prevName ? `, by ${prevName}` : ''}):\n"""\n${stripRunHeaders(prev)}\n"""`);
      const ev = evidenceLine(report, i - 1); if (ev) parts.push(ev);
    }
    for (const x of (o.extraParts ? o.extraParts(i, step) : [])) if (x) parts.push(x);
    if (missingNote) parts.push(missingNote);
    parts.push(`YOUR TASK — step ${i + 1} of ${steps.length}:\n${step.instruction || 'Complete the request.'}\n\nBase your work on the original user request${withPrev ? ' and the full output of the previous step' : ''} above, and deliver the complete result of this step now.`);
    const prompt = parts.join('\n\n');
    const st = { index: i, name, employeeId: step.employeeId || step.employee || null, invoked: true, startedAt: nowIso(), finishedAt: null, status: 'running',
      toolStep: tool, ...(capList ? { capabilities: capList } : {}),
      ...(requires.length ? { requires, policy, ...(missing.length ? { missing } : {}) } : {}),
      // what was delivered to this step (sizes in characters; nothing listed here was cut)
      context: { input: withInput ? 'full' : 'request', history: hist, previousOutput: withPrev, external: selection.external ? context.length : 0,
        // the external documents themselves (identity hash, freshness and completeness as delivered)
        ...(selection.external && contextDocs.length ? { externalDocs: contextDocs.map(d => ({ label: d.label, sha256: d.key.slice(0, 16), chars: d.chars, freshness: d.freshness, completeness: d.completeness,
          ...(d.fetchedAt ? { fetchedAt: d.fetchedAt } : {}), ...(d.id ? { id: d.id } : {}) })) } : {}),
        structure: selection.structure, memory: selection.memory, attachments: delivered.map(f => ({ name: f.name, chars: String(f.text || '').length, ...(f.truncated ? { truncatedAtAttach: true } : {}),
          ...(f.completeness && f.completeness !== 'complete' ? { sourceCompleteness: f.completeness } : {}), ...(f.dedupedAgainstContext ? { dedupedAgainstContext: f.dedupedAgainstContext } : {}) })),
        attachmentsNotIncluded: att.omitted.map(f => f.name), ...(att.duplicates.length ? { duplicateAttachments: att.duplicates.map(d => d.file.name) } : {}), promptChars: prompt.length } };
    report.stages.push(st); done.add(i);
    onEvent('stage', { index: i, total: steps.length, name });
    const pre = report.git.enabled ? captureGitState(gitDir) : null;
    let text;
    try {
      if (o.executeToolStep && isToolStep(i, step)) {
        const r = await o.executeToolStep({ index: i, step, prompt, selection });
        st.by = r.by || null;
        addTools(report, i, (r.tool_calls || []).map(c => ({ id: c.id, name: c.function && c.function.name, status: 'requested', source: 'client', detail: c.function && c.function.arguments })));
        if (r.tool_calls && r.tool_calls.length) { // the editor executes them; the workflow resumes with the results
          st.status = 'awaiting_tools'; st.finishedAt = nowIso(); report.status = 'awaiting_tools';
          return { status: 'awaiting_tools', report, toolStep: { index: i, prompt, result: r }, contextVersion, outputs };
        }
        text = String(r.content || '');
      } else {
        const r = await o.executeStep({ index: i, step, prompt, prev, selection });
        text = String(r.text || ''); st.by = r.by || null; addTools(report, i, r.tools);
      }
    } catch (e) {
      st.status = 'error'; st.error = e.message; st.finishedAt = nowIso();
      report.errors.push({ stage: i + 1, error: e.message }); report.status = 'error'; report.finishedAt = nowIso();
      finalizeGit(report, gitDir);
      throw e;
    }
    const step2 = completeStage({ report, st, text, pre, gitDir, index: i, total: steps.length, contextVersion, step });
    outputs[i] = { name: st.by || name, text };
    prev = text; prevName = st.by || name;
    if (step2.action === 'stop') { result = { status: step2.workflowStatus, reason: step2.reason, stoppedAt: i + 1 }; break; }
  }
  report.status = result.status; report.reason = result.reason; report.finishedAt = nowIso();
  if (result.status !== 'awaiting_tools') report.toolEvidence = toolSummary(report);
  finalizeGit(report, gitDir);
  return { status: result.status, reason: result.reason, stoppedAt: result.stoppedAt || null, output: prev, report, contextVersion, outputs };
}
// history: 'all' -> every earlier step's output with the engine's evidence for it (the previous step's output is added
// in full below, only its evidence is listed here)
function earlierOutputs(report, outputs, i, prev) {
  const blocks = [];
  for (let k = 0; k < i; k++) {
    const st = report.stages.find(s => s.index === k);
    if (!st) continue;
    const ev = stageEvidence(report, k + 1), o = outputs[k];
    const tools = report.tools.filter(t => t.stage === k + 1).map(t => `${t.name} ${t.status}${t.id ? ' ' + t.id : ''}`).join('; ');
    const git = Array.isArray(st.changes) ? (st.changes.length ? st.changes.map(c => `${c.change} ${c.path}`).join(', ') : 'none') : 'not recorded';
    blocks.push(`--- step ${k + 1} (${(o && o.name) || st.name}) — status: ${st.status}\n` +
      `ENGINE EVIDENCE: tool executions observed ${ev.observed} (ok ${ev.ok}, failed ${ev.failed}, awaiting ${ev.awaiting}${ev.okInferred + ev.failedInferred ? `; ${ev.okInferred + ev.failedInferred} status(es) inferred from the result text` : ''})${tools ? ` [${tools}]` : ''}; git changes: ${git}\n` +
      (ev.observed ? `RECORDED (arguments -> start of the real result):\n${recordedTools(report, k + 1)}\n` : '') +
      (k === i - 1 && prev && st.status !== 'skipped' ? 'OUTPUT: given in full below (previous step)' : o ? `OUTPUT:\n"""\n${stripRunHeaders(o.text)}\n"""` : 'OUTPUT: (not available in this process)'));
  }
  if (!blocks.length) return '';
  return `OUTPUTS OF THE EARLIER STEPS (this step is configured to receive all of them; "ENGINE EVIDENCE" is what CrewProxy observed — ` +
    `claims inside an output are the model's own words, not verified execution):\n${blocks.join('\n\n')}`;
}
function completeStage({ report, st, text, pre, gitDir, index, total, contextVersion, step }) {
  const markers = parseMarkers(text);
  let d = decideTransition({ markers, index, total, runId: report.runId, contextVersion });
  st.status = d.stageStatus; st.finishedAt = nowIso(); st.markers = markers;
  st.evidence = stageEvidence(report, index + 1);
  // a step that requires tools must show observed, successful tool execution - text that only claims it does not count
  if (step && needsToolEvidence(step) && !st.missing && st.evidence.ok === 0 && d.workflowStatus !== 'rejected') {
    const why = `step ${index + 1} (${st.name}) requires tool execution, but no successful tool execution was observed (the output's claims are unverified)`;
    st.unverified = true; report.errors.push({ stage: index + 1, error: why, kind: 'evidence' });
    if (stepPolicy(step) === 'block') { st.status = 'unverified'; d = { action: 'stop', workflowStatus: 'blocked', stageStatus: 'unverified', reason: why }; }
    else report.warnings.push({ stage: index + 1, warning: why });
  }
  if (pre) st.changes = diffGitStates(pre, captureGitState(gitDir));
  report.transitions.push({ from: index + 1, to: d.action === 'next' ? index + 2 : null, decision: d.action === 'next' ? 'next' : d.workflowStatus, reason: d.reason });
  return d;
}
// the client-tool step finished in a later request (no more tool calls) -> record it and continue after it
function completeToolStage({ report, index, total, text, step }) {
  const st = report.stages.find(s => s.index === index);
  if (st) return completeStage({ report, st, text, pre: null, gitDir: null, index, total, contextVersion: report.contextVersion, step });
  // no stage record to check evidence against: a step that requires tools fails closed instead of trusting its text
  if (step && needsToolEvidence(step)) {
    const why = `step ${index + 1} requires tool execution, but its stage record is missing, so no tool execution can be verified`;
    report.errors.push({ stage: index + 1, error: why, kind: 'evidence' });
    return { action: 'stop', workflowStatus: 'blocked', stageStatus: 'unverified', reason: why };
  }
  return decideTransition({ markers: parseMarkers(text), index, total, runId: report.runId, contextVersion: report.contextVersion });
}
function finishReport(report, { status, reason, gitDir }) {
  report.status = status; report.reason = reason; report.finishedAt = nowIso(); report.toolEvidence = toolSummary(report); finalizeGit(report, gitDir); return report;
}
function finalizeGit(report, gitDir) {
  if (!report.git.enabled) return;
  const end = captureGitState(gitDir);
  const s = summarizeGit(report.git.start, end);
  report.git = { ...s, startCapturedAt: report.startedAt, endCapturedAt: nowIso() };
}

// ---------- client tool sessions (multi-round VS Code tool calls) ----------
// a tool message's own success / error signal, when the client sends one (is_error, status, error); null = none
function explicitToolStatus(m) {
  if (!m) return null;
  if (typeof m.is_error === 'boolean') return m.is_error ? 'error' : 'ok';
  const st = String(m.status || '').toLowerCase();
  if (['error', 'failed', 'failure'].includes(st)) return 'error';
  if (['ok', 'success', 'succeeded', 'completed'].includes(st)) return 'ok';
  if (m.error) return 'error';
  return null;
}
// A session is found by the ids of the tool calls the editor answers (exact), else by the conversation key
// (model + first message + current request). Never by the request text alone: a new chat that repeats a short
// message ("continue") or a compacted chat must not pick up another run's plan.
function createSessionRegistry({ ttlMs = 6 * 3600e3, max = 100 } = {}) {
  const byCall = new Map(), byConv = new Map();
  const fresh = (s) => s && Date.now() - s.at < ttlMs;
  const prune = () => { for (const m of [byCall, byConv]) for (const [k, s] of m) if (!fresh(s) || m.size > max * 4) m.delete(k); };
  return {
    register(session, toolCalls, convKey) {
      session.at = Date.now(); session.calls = session.calls || {};
      for (const c of toolCalls || []) if (c && c.id) { byCall.set(c.id, session); session.calls[c.id] = { name: c.function && c.function.name, status: 'requested' }; }
      if (convKey) byConv.set(convKey, session);
      prune(); return session;
    },
    lookup(messages, convKey) {
      const msgs = Array.isArray(messages) ? messages : [];
      for (let i = msgs.length - 1; i >= 0; i--) {
        const m = msgs[i];
        if (m && m.role === 'tool' && byCall.has(m.tool_call_id) && fresh(byCall.get(m.tool_call_id))) return byCall.get(m.tool_call_id);
        if (m && m.role === 'assistant' && Array.isArray(m.tool_calls)) { for (const c of m.tool_calls) if (c && byCall.has(c.id) && fresh(byCall.get(c.id))) return byCall.get(c.id); break; }
      }
      const s = convKey && byConv.get(convKey);
      return fresh(s) ? s : null;
    },
    // tool results the editor sent back -> the session's report (actual execution, with errors)
    recordResults(session, messages) {
      const out = [];
      for (const m of Array.isArray(messages) ? messages : []) {
        if (!m || m.role !== 'tool' || !session.calls || !session.calls[m.tool_call_id]) continue;
        const call = session.calls[m.tool_call_id]; if (call.status !== 'requested') continue;
        const text = typeof m.content === 'string' ? m.content : JSON.stringify(m.content || '');
        const explicit = explicitToolStatus(m);
        call.status = explicit || (/^\s*(error|failed|failure|exception|permission denied|command failed)\b/i.test(text) ? 'error' : 'ok');
        call.statusSource = explicit ? 'explicit' : 'inferred';
        const t = session.report && session.report.tools.find(x => x.id === m.tool_call_id);
        if (t) { t.status = call.status; t.statusSource = call.statusSource; t.resultAt = nowIso(); if (call.status === 'error') t.error = redactSecrets(text).slice(0, 300); const r = keepToolResult(session.report, text); if (r) t.result = r; }
        out.push({ id: m.tool_call_id, ...call });
      }
      return out;
    },
    size: () => byCall.size + byConv.size,
  };
}
// the conversation a client-tool step works on: the chat up to the user's last message, minus the tool exchanges of
// EARLIER steps after it (their outcome reaches this step as the previous step's output), plus this step's own
// rounds (everything after startLen, the message count when the step began). Saves re-sending other steps' tool output.
// step = the step's saved options: input 'request' applies here too (the same policy as for the step's prompt), so the
// tool step gets the editor's system messages and the current user message only, not the earlier chat turns (they
// can carry earlier runs' answers). Applied identically on the first call and on every tool continuation.
function stepMessages(messages, startLen, step) {
  const msgs = Array.isArray(messages) ? messages : [];
  const cut = Math.max(0, Math.min(Number.isInteger(startLen) ? startLen : msgs.length, msgs.length));
  let lastUser = -1; for (let i = cut - 1; i >= 0; i--) if (msgs[i] && msgs[i].role === 'user') { lastUser = i; break; }
  if (lastUser < 0) return msgs.slice();
  const head = step && step.input === 'request'
    ? msgs.slice(0, lastUser).filter(m => m && m.role === 'system').concat([msgs[lastUser]])
    : msgs.slice(0, lastUser + 1);
  const before = head.concat(msgs.slice(lastUser + 1, cut).filter(m => m && m.role === 'system'));
  return before.concat(msgs.slice(cut));
}
function conversationKey(model, messages) {
  const msgs = (Array.isArray(messages) ? messages : []).filter(Boolean);
  const text = (m) => (typeof m.content === 'string' ? m.content : Array.isArray(m.content) ? m.content.map(p => (p && p.text) || '').join('') : '');
  const first = msgs.find(m => m.role === 'user') || msgs.find(m => m.role !== 'system') || msgs[0];
  return sha(`${model}\u0000${first ? text(first) : ''}`).slice(0, 32);
}

// ---------- invocation project ----------
// which project a run belongs to (history, memory, output folders) - NOT where its files live (resolveWorkspace):
//   panel -> the page's project, which must still be the active one; API callers -> an explicit project if given;
//   VS Code / Continue without one -> 'default' (intentional: editor chats never land in the panel's open project)
function resolveInvocationProject({ source, explicit, panelProjectId, activeId, defaultId = 'default', findProject }) {
  if (source === 'panel' && panelProjectId && panelProjectId !== activeId) return { error: 409, message: 'The active project changed in another window — reload the page' };
  if (source !== 'panel' && explicit !== undefined && explicit !== null && explicit !== '') {
    const P = findProject(explicit); return P ? { id: P.id } : { error: 404, message: 'Project not found: ' + explicit };
  }
  return { id: source === 'continue' ? defaultId : activeId };
}

// ---------- target workspace ----------
// Independent of the invocation's project id (VS Code calls stay on PROJECT_ID=default): the folder the files live in.
// candidates: project names in priority order (the panel project's own repo first, then names in the request);
// repoDirFor(name) -> local repo path or null. clientTools: the files are on the editor's machine -> no local workspace.
function resolveWorkspace({ candidates = [], repoDirFor, clientTools = false }) {
  if (clientTools) return { path: null, source: 'client', local: false };
  for (const name of candidates) {
    const dir = name && repoDirFor ? repoDirFor(name) : null;
    if (dir) return { path: dir, source: 'project', project: name, local: true };
  }
  return { path: null, source: 'none', local: false };
}

module.exports = {
  runWorkflow, completeToolStage, finishReport, parseMarkers, decideTransition, formatRunHeader, stripRunHeaders, contextVersionOf, clipMiddle,
  newReport, toolSummary, effectiveStepConfig, evidenceLine, createSessionRegistry, stopToolStage, explicitToolStatus, redactSecrets, cleanStepOptions, validateStepOptions, STEP_OPTION_KEYS,
  stepMemory, stepHistory, stepContextKinds, selectAttachments, CONTEXT_KINDS, dedupeDocuments,
  docKey, sourceCompleteness, completenessDetail, contextFreshness, validateContextPolicy, cleanContextPolicy, mergeContextPolicy, contextBlockers, dedupeAgainstContext, stepRequires, stageEvidence, stepMessages, conversationKey, resolveWorkspace, resolveInvocationProject, projectKey, HEADER_OPEN,
};
