'use strict';
// ---------- starter templates (first run + "Reset to Demo Templates") ----------
// • one employee per detected agent CLI (Claude Code, Codex, Gemini CLI)
// • three role employees — Architect, Coder, Reviewer — on the first configured model endpoint:
//     OPENAI_COMPAT_BASE_URL + OPENAI_COMPAT_API_KEY (+ OPENAI_COMPAT_MODEL)  → any OpenAI-compatible API
//     NVIDIA_API_KEY                                                            → NVIDIA NIM
//     otherwise                                                                 → Ollama (OLLAMA_BASE_URL, STARTER_MODEL)
// • two workflows built from them: "Feature Builder" and "Code Review Pipeline"
// Everything created here carries template: true, so a reset replaces only template items.
const crypto = require('crypto');

const id = (p) => `${p}_${crypto.randomBytes(5).toString('hex')}`;
const DEFAULT_OLLAMA_MODEL = 'qwen2.5-coder:7b';
const NVIDIA_URL = 'https://integrate.api.nvidia.com/v1';

const ROLES = {
  Architect: {
    role: 'Architect — plans features and breaks work into steps',
    systemPrompt: 'You are the team architect. Read the request and any code or context provided, then produce a short, concrete plan: ' +
      'goal, files to create or change, the approach, risks and edge cases, and acceptance criteria. Do not write the full implementation.',
  },
  Coder: {
    role: 'Coder — implements the plan with complete, runnable code',
    systemPrompt: 'You are the team coder. Implement exactly what the plan asks. Output complete, runnable code for every file you touch, ' +
      'each in a fenced block whose info string includes the language and the file path. Keep changes minimal and consistent with the existing code.',
  },
  Reviewer: {
    role: 'Reviewer — finds bugs, risks and missing tests',
    systemPrompt: 'You are the code reviewer. Check the work for correctness bugs, security issues, edge cases and missing tests. ' +
      'List findings by severity with file/line references and a concrete fix for each. If everything is fine, say so briefly.',
  },
};
const CLI = {
  claude: { name: 'Claude', model: 'sonnet', role: 'Senior engineer (Claude Code) — complex coding, debugging, refactoring' },
  codex: { name: 'Codex', model: '', role: 'Engineer (Codex) — implementation, scripts, image generation' },
  gemini: { name: 'Gemini', model: 'auto', role: 'Researcher (Gemini CLI) — research, UI ideas, second opinions' },
};

// where the role employees run
function endpoint(ENV) {
  if (ENV.OPENAI_COMPAT_BASE_URL && ENV.OPENAI_COMPAT_API_KEY)
    return { kind: 'openai', baseUrl: String(ENV.OPENAI_COMPAT_BASE_URL).replace(/\/+$/, ''), apiKey: ENV.OPENAI_COMPAT_API_KEY, model: ENV.OPENAI_COMPAT_MODEL || ENV.STARTER_MODEL || '' };
  if (ENV.NVIDIA_API_KEY) // key comes from NVIDIA_API_KEY at run time (not copied into state.json)
    return { kind: 'nvidia', baseUrl: NVIDIA_URL, apiKey: '', model: ENV.STARTER_MODEL || 'meta/llama-3.3-70b-instruct' };
  return { kind: 'ollama', baseUrl: '', apiKey: '', model: ENV.STARTER_MODEL || DEFAULT_OLLAMA_MODEL }; // '' = the panel's Ollama URL
}

function buildStarter({ bins = {}, ENV = {}, skipCliTypes = [] } = {}) {
  const ep = endpoint(ENV);
  const employees = [];
  for (const [type, d] of Object.entries(CLI)) {
    if (!bins[type] || skipCliTypes.includes(type)) continue;
    employees.push({ id: id('emp'), name: d.name, role: d.role, type, model: d.model, status: 'idle', note: '', template: true });
  }
  const roleEmp = {};
  for (const [name, d] of Object.entries(ROLES)) {
    const e = { id: id('emp'), name, role: d.role, type: 'ollama', model: ep.model, systemPrompt: d.systemPrompt, status: 'idle', note: '', template: true };
    if (ep.baseUrl) e.baseUrl = ep.baseUrl;
    if (ep.apiKey) e.apiKey = ep.apiKey;
    roleEmp[name] = e; employees.push(e);
  }
  // the strongest available coder implements: Claude > Codex > the Coder role employee
  const impl = employees.find(e => e.type === 'claude') || employees.find(e => e.type === 'codex') || roleEmp.Coder;
  const chains = [
    { id: id('chain'), name: 'Feature Builder', template: true, steps: [
      { employeeId: roleEmp.Architect.id, instruction: 'Write a short implementation plan for the request: files, approach, edge cases, acceptance criteria.' },
      { employeeId: impl.id, instruction: 'Implement the plan from the previous step. Output complete code for every file you change.', useClientTools: true },
      { employeeId: roleEmp.Reviewer.id, instruction: 'Review the implementation: list bugs, risks and missing tests with concrete fixes.' },
    ] },
    { id: id('chain'), name: 'Code Review Pipeline', template: true, steps: [
      { employeeId: roleEmp.Reviewer.id, instruction: 'Review the code or diff in the request. List findings by severity with file/line references.' },
      { employeeId: roleEmp.Architect.id, instruction: 'Prioritise the findings: which must be fixed now, which can wait, and why. Keep it short.' },
      { employeeId: roleEmp.Coder.id, instruction: 'Write the fixes for the must-fix findings as complete, ready-to-apply code.' },
    ] },
  ];
  return { employees, chains, endpoint: ep.kind };
}

// After boot: if the Ollama starter model is not installed, use the first installed model instead.
async function pickOllamaModel(ollamaUrl, wanted) {
  const root = String(ollamaUrl || 'http://localhost:11434/v1').replace(/\/+$/, '').replace(/\/v1$/, '');
  try {
    const r = await fetch(root + '/api/tags', { signal: AbortSignal.timeout(3000) });
    if (!r.ok) return wanted;
    const names = ((await r.json()).models || []).map(m => m.name);
    if (!names.length || names.some(n => n === wanted || n === wanted + ':latest')) return wanted;
    return names.find(n => /coder|code/i.test(n)) || names[0];
  } catch { return wanted; }
}

module.exports = { buildStarter, pickOllamaModel, DEFAULT_OLLAMA_MODEL };
