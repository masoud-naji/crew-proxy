'use strict';
// state.json schema migrations. Each step only adds missing fields, never removes user data;
// a backup (state.json.bak-v<old>) is written before the first step runs on an existing file.
const fs = require('fs');

const STEPS = [
  // v1 - the shape every later step relies on
  (s) => {
    if (!Array.isArray(s.employees)) s.employees = [];
    if (!Array.isArray(s.chains)) s.chains = [];
    if (!s.settings || typeof s.settings !== 'object') s.settings = {};
    for (const c of s.chains) if (!Array.isArray(c.steps)) c.steps = [];
  },
  // v2 - first-run flags. An install that already has employees or workflows counts as set up,
  // so the first-run seeding and the setup wizard never touch it.
  (s) => {
    const used = s.employees.length > 0 || s.chains.length > 0;
    if (typeof s.firstRunCompleted !== 'boolean') s.firstRunCompleted = used;
    if (typeof s.setupCompleted !== 'boolean') s.setupCompleted = used;
  },
  // v3 - provider connections, configurable fallback order, webhook event filter. Employees and workflows are not touched:
  // legacy employees (type ollama + baseUrl + apiKey) keep working exactly as before.
  (s) => {
    if (!Array.isArray(s.providers)) s.providers = [];
    const st = s.settings;
    if (!Array.isArray(st.fallbackOrder)) st.fallbackOrder = [];            // [] = automatic order by employee type
    if (!Array.isArray(st.webhookEvents)) st.webhookEvents = ['run.completed', 'run.failed', 'memory.updated'];
    // existing installs keep receiving failed runs under the event name "run.completed" (as before v3);
    // new installs send them as "run.failed"
    if (typeof st.webhookLegacyFailed !== 'boolean') st.webhookLegacyFailed = s.employees.length > 0 || !!st.webhookUrl;
  },
];
const CURRENT = STEPS.length;

function migrate(state, { file, log = () => {} } = {}) {
  const from = Number.isInteger(state.schemaVersion) ? state.schemaVersion : 0;
  if (from > CURRENT) { log(`state.json schemaVersion ${from} is newer than this app (${CURRENT}) — left as is`); return { from, to: from, changed: false }; }
  if (from === CURRENT) return { from, to: from, changed: false };
  if (file && fs.existsSync(file)) {
    const bak = `${file}.bak-v${from}`;
    try { if (!fs.existsSync(bak)) fs.copyFileSync(file, bak); } catch (e) { log(`migration backup failed: ${e.message}`); }
  }
  for (let v = from; v < CURRENT; v++) { STEPS[v](state); state.schemaVersion = v + 1; }
  log(`state.json migrated: schemaVersion ${from} → ${CURRENT}`);
  return { from, to: CURRENT, changed: true };
}

// ---------- projects.json: per-project mode / selection (project.uiState) ----------
// Projects live in DATA_DIR/projects.json, not state.json. Every project gets a uiState; an existing project takes it
// from its saved composer state (ui.json) so its current tab is kept, anything else starts in 'single'.
const MODES = ['single', 'workflow', 'manager', 'debate'];
const sid = (v) => (typeof v === 'string' ? v.slice(0, 80) : '');
function uiStateFrom(u) {
  u = u && typeof u === 'object' ? u : {};
  return { mode: MODES.includes(u.mode) ? u.mode : 'single', selectedEmployeeId: sid(u.sEmp), selectedChainId: sid(u.chainSel),
    managerEmployeeId: sid(u.mEmp), debateEmployeeIds: [sid(u.dA), sid(u.dB)].filter(Boolean), debateJudgeId: sid(u.dJ) };
}
const validUiState = (x) => !!x && typeof x === 'object' && MODES.includes(x.mode) && Array.isArray(x.debateEmployeeIds);
// readUi(pid) -> that project's ui.json object (or null). A backup projects.json.bak-uistate is written before the first change.
function migrateProjects(reg, { file, readUi = () => null, log = () => {} } = {}) {
  const todo = (reg.list || []).filter(p => !validUiState(p.uiState));
  if (!todo.length) return false;
  if (file && fs.existsSync(file)) { const bak = `${file}.bak-uistate`; try { if (!fs.existsSync(bak)) fs.copyFileSync(file, bak); } catch (e) { log(`projects backup failed: ${e.message}`); } }
  for (const p of todo) p.uiState = uiStateFrom(readUi(p.id));
  log(`projects.json: uiState added to ${todo.length} project(s)`);
  return true;
}

module.exports = { migrate, CURRENT, migrateProjects, uiStateFrom, UI_MODES: MODES };
