'use strict';
// ---------- state.json schema migrations ----------
// Each step upgrades the state from version N-1 to N. Steps only ADD missing fields / normalise shapes:
// they never delete or overwrite the user's employees, workflows (chains), projects or settings.
// Runs on every boot; a state already at CURRENT is untouched (idempotent). Before the first step on an
// existing file, a copy is saved as state.json.bak-v<old>.
const fs = require('fs');

const STEPS = [
  // v1 — the shape every later step relies on
  (s) => {
    if (!Array.isArray(s.employees)) s.employees = [];
    if (!Array.isArray(s.chains)) s.chains = [];
    if (!s.settings || typeof s.settings !== 'object') s.settings = {};
    for (const c of s.chains) if (!Array.isArray(c.steps)) c.steps = [];
  },
  // v2 — first-run flags. An install that already has employees or workflows counts as set up,
  // so the first-run seeding and the setup wizard never touch it.
  (s) => {
    const used = s.employees.length > 0 || s.chains.length > 0;
    if (typeof s.firstRunCompleted !== 'boolean') s.firstRunCompleted = used;
    if (typeof s.setupCompleted !== 'boolean') s.setupCompleted = used;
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

module.exports = { migrate, CURRENT };
