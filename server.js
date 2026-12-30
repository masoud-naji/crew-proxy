'use strict';
// CrewProxy - local multi-AI team panel (Node >= 20). Built on Node's standard library only; the one npm
// dependency, mammoth, is optional and used just to extract text from attached .docx files.
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const structure = require('./lib/structure');
const { execFile } = require('child_process');
const { CONNECTORS, detectBins, runCli, STEP_TIMEOUT_MS, OLLAMA_STALL_MS: DEF_STALL, OLLAMA_MAX_MS: DEF_MAX, parseKeys, withKeys, ollamaBase, postNoTimeout, childEnv, keyCtx, outcomeOf, redactKeys } = require('./lib/connectors');
const { ADAPTERS, adapterOf, connOf, catalog, SAMPLING_RANGES, samplingValue, samplingOf } = require('./lib/providers');
const { createKeyStore } = require('./lib/providers/store');
const { createDiscovery, classify } = require('./lib/providers/discovery');
const workspace = require('./lib/workspace');
const imagegen = require('./lib/imagegen');
const migrations = require('./lib/migrations');
const templates = require('./lib/templates');
const wf = require('./lib/workflow-engine');
// Image Generator (Gemini): a panel-side employee type (Gemini API, not the CLI) - runs are handled by runImageStep.
CONNECTORS['gemini-image'] = {
  type: 'gemini-image', label: 'Image Generator (Gemini)', defaultModel: 'gemini-2.5-flash-image',
  staticModels: () => imagegen.MODELS, async listModels() { return imagegen.MODELS; },
  // no canVerify: a test request would render (and bill) an image - access is learned from real runs only
  discovery({ apiKey }) {
    const keys = parseKeys(apiKey || ENV.GEMINI_API_KEYS || ENV.GEMINI_API_KEY), ad = ADAPTERS.gemini;
    return keys.length ? { adapter: ad, conn: ad.keyConn(), keys, models: imagegen.MODELS, canVerify: false,
      listOpts: { methods: ['generateContent', 'predict'] }, filter: (m) => /image/i.test(m.value) } : null;
  },
  async run() { throw new Error('Image Generator runs through runImageStep'); },
};

const { ROOT, ENV, ENV_FILE, DATA_DIR, setVar, num, expandHome } = require('./lib/config');
// ---------- paths: everything the app writes lives under DATA_DIR (default ./data) ----------
// Existing installs keep ./output and ./public/storyboards where those folders already exist (nothing is moved);
// fresh installs use DATA_DIR/output and DATA_DIR/storyboards, so the code folder can stay read-only.
const PUBLIC_DIR = path.join(ROOT, 'public');
const legacyOr = (legacy, fresh) => (fs.existsSync(legacy) ? legacy : fresh);
const OUTPUT_DIR = path.resolve(expandHome(ENV.OUTPUT_DIR || legacyOr(path.join(ROOT, 'output'), path.join(DATA_DIR, 'output'))));
const STORY_DIR = path.resolve(expandHome(ENV.STORYBOARD_DIR || legacyOr(path.join(PUBLIC_DIR, 'storyboards'), path.join(DATA_DIR, 'storyboards')))); // storyboards/<folder>/scene_01.png
const MEMORY_FILE = path.join(DATA_DIR, 'MEMORY.md'); // default project's memory
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const HISTORY_FILE = path.join(DATA_DIR, 'history.json');
const SESSION_FILES_FILE = path.join(DATA_DIR, 'session-files.json'); // active chat files (kept until the chat is cleared)
// Working folder of the agents (Claude / Codex / Gemini CLI): AGENT_WORKDIR, default DATA_DIR/workspace
const WORKDIR = path.resolve(expandHome(ENV.AGENT_WORKDIR || path.join(DATA_DIR, 'workspace')));
for (const d of [DATA_DIR, OUTPUT_DIR, WORKDIR]) fs.mkdirSync(d, { recursive: true });
const insideWorkdir = (d) => d === WORKDIR || d.startsWith(WORKDIR + path.sep);
// Agent CLIs load instruction files (CLAUDE.md, AGENTS.md, GEMINI.md) and git status from their working folder and its
// parents. Runs whose files are on the editor's machine, and every client-tool turn, use this empty folder outside
// every repository instead of WORKDIR, so the server's own workspace never leaks into another workspace's run.
// CLIENT_ISOLATED_DIR overrides it. Folders that would load instructions are reported at startup.
const ISOLATED_DIR = path.resolve(expandHome(ENV.CLIENT_ISOLATED_DIR || path.join(os.tmpdir(), 'crewproxy-isolated-' + crypto.createHash('sha1').update(DATA_DIR).digest('hex').slice(0, 8))));
const INSTRUCTION_FILES = ['CLAUDE.md', 'CLAUDE.local.md', 'AGENTS.md', 'GEMINI.md', '.git'];
function instructionSources(dir) { // instruction files / repositories in dir and its parents (home-level user files excluded)
  const found = []; const home = path.resolve(os.homedir());
  for (let d = path.resolve(dir); ; d = path.dirname(d)) {
    if (d !== home) for (const f of INSTRUCTION_FILES) if (fs.existsSync(path.join(d, f))) found.push(path.join(d, f));
    if (path.dirname(d) === d) break;
  }
  return found;
}
// The folder must be a real directory (not a symlink) owned by this user and closed to others: it may live in a shared
// temp folder, and CLIs that ask for folder trust (Gemini) are told to trust it (isolatedTrust below).
function isolatedDir() {
  fs.mkdirSync(ISOLATED_DIR, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(ISOLATED_DIR);
  if (!st.isDirectory() || (typeof process.getuid === 'function' && st.uid !== process.getuid()))
    throw new Error(`Isolated folder ${ISOLATED_DIR} is not a directory owned by this user; refusing to run there (set CLIENT_ISOLATED_DIR).`);
  if (st.mode & 0o077) fs.chmodSync(ISOLATED_DIR, 0o700);
  return ISOLATED_DIR;
}
// Workspace configuration a trusted CLI would load from its folder. The isolated folder is trusted only while it holds
// none of these, so nothing an earlier run left there (an agent with write access, e.g. Codex workspace-write) is loaded.
const WORKSPACE_CONFIG = ['.gemini', '.env', '.claude', '.codex', '.mcp.json', ...INSTRUCTION_FILES];
// Trust for one CLI call: only when cwd IS the isolated folder and it is clean. Any other folder keeps the CLI's own
// trust decision (trustedFolders.json etc.); trust is never granted globally.
function isolatedTrust(cwd) {
  if (!cwd || path.resolve(cwd) !== ISOLATED_DIR) return false;
  const found = WORKSPACE_CONFIG.filter(f => fs.existsSync(path.join(ISOLATED_DIR, f)));
  if (found.length) { log(`[isolation] ${ISOLATED_DIR} holds ${found.join(', ')} - not trusted for this call`); return false; }
  return instructionSources(ISOLATED_DIR).length === 0;
}
workspace.assertAgentDir(WORKDIR); // never "/", the home folder itself or a system folder
// Agents of a project work in its own folder: WORKDIR for the default project (and for every project when AGENT_WORKDIR
// is set explicitly - then that one folder is the workspace), WORKDIR/projects/<id> otherwise.
function agentDir(pid) {
  if (ENV.AGENT_WORKDIR || !pid || pid === 'default') return WORKDIR;
  const d = path.join(WORKDIR, 'projects', String(pid).replace(/[^\w-]/g, ''));
  fs.mkdirSync(d, { recursive: true }); return d;
}
// One-time move: <repo>/MEMORY.md -> DATA_DIR/MEMORY.md; a symlink keeps the old path working for tools that read it.
(function migrateMemory() {
  const legacy = path.join(ROOT, 'MEMORY.md');
  let st; try { st = fs.lstatSync(legacy); } catch { return; }
  if (st.isSymbolicLink() || path.resolve(legacy) === MEMORY_FILE) return;
  if (fs.existsSync(MEMORY_FILE)) { console.log(`[migrate] both ${legacy} and ${MEMORY_FILE} exist — using ${MEMORY_FILE}`); return; }
  try { fs.renameSync(legacy, MEMORY_FILE); } catch { fs.copyFileSync(legacy, MEMORY_FILE); fs.unlinkSync(legacy); }
  try { fs.symlinkSync(path.relative(ROOT, MEMORY_FILE), legacy); } catch {}
  console.log(`[migrate] MEMORY.md moved to ${MEMORY_FILE}`);
})();
if (!ENV.LOCAL_API_KEY) setVar('LOCAL_API_KEY', crypto.randomBytes(24).toString('hex'));
const CLI_STEP_MS = STEP_TIMEOUT_MS; // STEP_TIMEOUT_MIN (default 30) - read in lib/connectors.js from the same config
const PORT = num('PORT', 3131);
const HOST = ENV.HOST || '127.0.0.1'; // LAN access: HOST=0.0.0.0
const LOCAL_ONLY = /^(127\.|localhost$|::1$)/.test(HOST);
let API_KEY = ENV.LOCAL_API_KEY; // API key for /v1/* (Continue) and /api/n8n/* - rotatable from the n8n / API tab
// Web UI login password: ADMIN_PASSWORD in .env (generated on first boot and printed once to the server log)
const ADMIN_GENERATED = !ENV.ADMIN_PASSWORD;
const ADMIN_WHERE = ADMIN_GENERATED ? setVar('ADMIN_PASSWORD', crypto.randomBytes(12).toString('base64url')) : '';
// Ollama limits (override in .env): OLLAMA_STALL_SEC=120, OLLAMA_MAX_MIN=45
const OLLAMA_STALL_MS = (Number(ENV.OLLAMA_STALL_SEC) || DEF_STALL / 1000) * 1000;
const OLLAMA_MAX_MS = (Number(ENV.OLLAMA_MAX_MIN) || DEF_MAX / 60000) * 60000;
// New MEMORY.md files start with a header in the panel's language (existing files are never rewritten).
const MEMORY_HEADERS = { en: '# MEMORY.md — Project Memory\n\n', fa: '# MEMORY.md — حافظهٔ پروژه\n\n' };
const memoryHeader = (lang) => MEMORY_HEADERS[lang === 'fa' ? 'fa' : 'en'];

// ---------- state ----------
const DEFAULT_SETTINGS = {
  // first-run defaults (Settings overrides them): DEFAULT_LANG, OLLAMA_BASE_URL, N8N_WEBHOOK_URL (empty = no outbound webhook)
  lang: ENV.DEFAULT_LANG === 'fa' ? 'fa' : 'en', ollamaUrl: ENV.OLLAMA_BASE_URL || 'http://localhost:11434/v1', webhookUrl: ENV.N8N_WEBHOOK_URL || '',
  useMemory: true, autoMemory: true, localFallback: false, summarizer: { type: '', model: '' }, bins: {},
  // routing (Settings -> Routing & Fallback / Continue). Nothing is chosen for the user: empty = not configured.
  autoFallback: false,      // automatic backups when an employee has no own order and the global order is empty
  toolExecutor: '',         // employee that turns a team answer into editor tool calls (Continue + tools, manager mode)
  continueChain: '',        // Continue without a chain in the request: '' = the project's panel selection, a chain id, or 'manager'
  continueManager: '',      // manager employee for Continue manager mode (CONTINUE_MANAGER in .env also works)
  managerRules: '',         // delegation rules for that manager ('' = choose by role)
  managerMaxSteps: 6,       // delegation steps for Continue manager mode
  maxToolRounds: 20,        // tool-call rounds one client-tool step may request (a step can set its own)
  // auxiliary client requests (e.g. an editor's automatic chat title / summary calls) recognised by request SHAPE or
  // by user-configured patterns - nothing about a client or a prompt is built in. A match is answered by one direct
  // call to the chosen employee, never by a workflow / manager run (no Notion, repo structure, memory or chat files).
  //   maxTokens: requests WITHOUT tools whose max_tokens is at most this value (0 = off)
  //   patterns:  regular expressions (case-insensitive) tested against the latest user message ([] = none)
  //   employee:  who answers them; '' = not configured -> a matching request is refused (HTTP 409), not run
  // Header X-Crew-Route (or body crew_route): "auxiliary" forces this route, "team" bypasses it.
  auxRouting: { employee: '', maxTokens: 0, patterns: [] },
};
function readJson(f, def) { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return def; } }
function writeJson(f, v) { const tmp = f + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(v, null, 2), 'utf8'); fs.renameSync(tmp, f); }
const STATE_EXISTED = fs.existsSync(STATE_FILE);
const state = readJson(STATE_FILE, { employees: [], chains: [], settings: {} });
// schema migrations (idempotent; only add missing fields - never drop or overwrite employees, workflows or settings)
migrations.migrate(state, { file: STATE_EXISTED ? STATE_FILE : null, log: (m) => console.log('[migrate] ' + m) });
state.settings = { ...DEFAULT_SETTINGS, ...state.settings, summarizer: { ...DEFAULT_SETTINGS.summarizer, ...(state.settings || {}).summarizer } };
state.settings.bins = detectBins();
if (!fs.existsSync(MEMORY_FILE)) fs.writeFileSync(MEMORY_FILE, memoryHeader(state.settings.lang), 'utf8'); // default project's memory
// Name under which this panel's own folder appears in Project caches / structure snapshots. Fresh installs: "crew-proxy";
// installs that existed before keep "ai-team" so their saved snapshots and caches still match. Both names map to this folder.
if (!state.selfRepo) state.selfRepo = STATE_EXISTED ? 'ai-team' : 'crew-proxy';
const SELF_REPO = state.selfRepo;
// first run (no employees yet): starter team = detected CLIs + Architect / Coder / Reviewer + two sample workflows
let SEEDED = null;
if (!state.firstRunCompleted && !state.employees.length) {
  SEEDED = templates.buildStarter({ bins: state.settings.bins, ENV });
  state.employees.push(...SEEDED.employees); state.chains.push(...SEEDED.chains);
  console.log(`[first run] starter team: ${SEEDED.employees.map(e => e.name).join(', ')} · workflows: ${SEEDED.chains.map(c => c.name).join(', ')} · role models via ${SEEDED.endpoint}`);
}
state.firstRunCompleted = true;
// ---------- provider connections (Settings -> Providers) ----------
// Records live in state.json (no keys); keys are encrypted in DATA_DIR/provider-keys.json (lib/providers/store.js).
if (!ENV.PROVIDER_KEY_SECRET) setVar('PROVIDER_KEY_SECRET', crypto.randomBytes(32).toString('hex'));
const provKeys = createKeyStore(path.join(DATA_DIR, 'provider-keys.json'), ENV.PROVIDER_KEY_SECRET);
// discovered models (Refresh models): cached per connection + key in DATA_DIR/model-cache.json, without keys
const discovery = createDiscovery({ file: path.join(DATA_DIR, 'model-cache.json'), secret: ENV.PROVIDER_KEY_SECRET, ttlMs: num('MODEL_CACHE_TTL_MIN', 360) * 60e3 });
async function discoverModels(c, ctx, refresh) {
  const spec = c.discovery && c.discovery(ctx);
  return spec ? discovery.discover(spec, { refresh }) : { models: c.staticModels(), discovery: { supported: false } };
}
const findProvider = (id) => state.providers.find(p => p.id === id) || null;
// A preset change involving a fixed endpoint starts with fresh connection settings and keys.
const resetConnection = (old, preset) => old?.preset && old.preset !== preset &&
  (catalog.preset(old.preset).fixedEndpoint || catalog.preset(preset).fixedEndpoint);
function checkEndpoint(pre, baseUrl, auth) {
  if (pre.fixedEndpoint && ((baseUrl && baseUrl !== pre.baseUrl) || (auth && auth.type !== pre.auth.type)))
    throw httpErr(400, pre.label + ': fixed endpoint and auth required');
}
// plain key only inside the server: stored key, else the preset's .env variable (e.g. NVIDIA_API_KEY)
function resolveProvider(id, draft) {
  const p = draft || findProvider(id); if (!p) return null;
  const pre = catalog.preset(p.preset);
  checkEndpoint(pre, p.baseUrl, p.auth);
  const key = draft ? draft.apiKey : provKeys.get(p.id);
  return { id: p.id, name: p.name || pre.label, preset: pre.id, adapter: pre.adapter, baseUrl: p.baseUrl || pre.baseUrl, auth: p.auth || pre.auth,
    local: !!pre.local, caps: pre.caps, apiKey: key || (pre.envKey ? ENV[pre.envKey] || '' : '') };
}
function publicProvider(p) {
  const pre = catalog.preset(p.preset), k = provKeys.get(p.id);
  return { ...p, baseUrl: p.baseUrl || pre.baseUrl, presetLabel: pre.label, group: pre.group, local: !!pre.local, caps: pre.caps, needsKey: !!pre.needsKey,
    apiKey: maskKeys(k), apiKeyCount: parseKeys(k).length, keyFromEnv: !k && pre.envKey && ENV[pre.envKey] ? pre.envKey : '',
    usedBy: state.employees.filter(e => e.providerId === p.id).map(e => e.name) };
}
const AUTH_TYPES = ['bearer', 'header', 'query', 'none'];
function cleanAuth(a) {
  if (!a || !AUTH_TYPES.includes(a.type)) return undefined;
  const id = (v, d) => String(v || d).replace(/[^\w-]/g, '').slice(0, 60) || d;
  return { type: a.type, ...(a.type === 'header' ? { header: id(a.header, 'x-api-key') } : {}), ...(a.type === 'query' ? { param: id(a.param, 'key') } : {}) };
}
function cleanProvider(b, old = {}) {
  const pre = catalog.PRESETS.find(x => x.id === (b.preset || old.preset)); if (!pre) throw httpErr(400, 'Unknown provider preset');
  const name = String(b.name ?? old.name ?? '').trim().slice(0, 60) || pre.label;
  if (state.providers.some(p => p.id !== old.id && p.name.toLowerCase() === name.toLowerCase())) throw httpErr(400, `A provider named "${name}" already exists`);
  const previous = resetConnection(old, pre.id) ? {} : old;
  const bu = String(b.baseUrl ?? previous.baseUrl ?? '').trim().replace(/\/+$/, '');
  if (bu && !/^https?:\/\/[^\s/]+/i.test(bu)) throw httpErr(400, 'Base URL must start with http:// or https://');
  if (!bu && !pre.baseUrl) throw httpErr(400, 'Base URL required');
  const out = { id: old.id || uid('prov'), name, preset: pre.id, createdAt: old.createdAt || now() };
  if (bu && bu !== pre.baseUrl) out.baseUrl = bu;
  const auth = cleanAuth(b.auth !== undefined ? b.auth : previous.auth);
  checkEndpoint(pre, bu, auth);
  if (auth && JSON.stringify(auth) !== JSON.stringify(pre.auth)) out.auth = auth;
  return out;
}
// an unsaved provider form (Settings / wizard): list models / test before saving; masked keys reuse the stored key
function draftProvider(b) {
  const pre = catalog.PRESETS.find(x => x.id === b.preset); if (!pre) throw httpErr(400, 'Unknown provider preset');
  const old = findProvider(b.id);
  const stored = old && !resetConnection(old, pre.id) ? provKeys.get(old.id) : '';
  const bu = String(b.baseUrl || '').trim().replace(/\/+$/, '');
  if (bu && !/^https?:\/\/[^\s/]+/i.test(bu)) throw httpErr(400, 'Base URL must start with http:// or https://');
  return resolveProvider(null, { id: b.id || 'draft', name: b.name || pre.label, preset: pre.id, baseUrl: bu || pre.baseUrl, auth: cleanAuth(b.auth),
    apiKey: b.apiKey !== undefined ? mergeKeys(b.apiKey, stored) : stored });
}
async function testProvider(P) {
  const t0 = Date.now();
  try {
    const models = await CONNECTORS.provider.listModels({ provider: P });
    let host = P.baseUrl; try { host = new URL(P.baseUrl).host; } catch {}
    return { status: 'ready', ms: Date.now() - t0, models: models.length, detail: `${models.length} model(s) @ ${host}` };
  } catch (e) {
    const msg = e.name === 'TimeoutError' ? 'timeout (no answer)' : (e.cause && e.cause.code) ? `${e.message} (${e.cause.code})` : e.message;
    return { status: e.status === 429 || /\b429\b|rate.?limit|quota/i.test(msg) ? 'rate_limited' : 'error', ms: Date.now() - t0, detail: redactKeys(msg, parseKeys(P.apiKey)).slice(0, 300) };
  }
}
// employee kinds
// adapter facts (protocol, not preference): image generators produce no text; these connectors run agent CLIs with their own tools
const NO_TEXT_TYPES = new Set(['gemini-image']), AGENT_CLI_TYPES = new Set(['claude', 'codex', 'gemini']);
const textCapable = (e) => !!e && !NO_TEXT_TYPES.has(e.type);
// per-employee capability overrides (employee -> caps: { native_tool_calling, agent_tools }); absent = detected
const capOverride = (e, k) => (e && e.caps && typeof e.caps[k] === 'boolean' ? e.caps[k] : undefined);
const isAgentCli = (e) => capOverride(e, 'agent_tools') ?? AGENT_CLI_TYPES.has(e.type);
const isApiEmp = (e) => e.type === 'ollama' || e.type === 'provider';                       // model over HTTP (system prompt, stall timer)
const isLocalEmp = (e) => (e.type === 'ollama' && !e.baseUrl) || (e.type === 'provider' && !!(resolveProvider(e.providerId) || {}).local);
const isCloudApiEmp = (e) => (e.type === 'ollama' && !!e.baseUrl) || (e.type === 'provider' && !isLocalEmp(e));
// what a connector needs to run this employee
// sampling (temperature / penalties) reaches only HTTP models; agent CLIs have no such flag, so it is never passed to them
const empConn = (emp) => ({ model: emp.model, baseUrl: emp.baseUrl, apiKey: empKeys(emp), provider: emp.type === 'provider' ? resolveProvider(emp.providerId) : undefined,
  ...(isApiEmp(emp) ? { sampling: samplingOf(emp) } : {}) });
for (const e of state.employees) { if (e.status === 'working') e.status = 'idle'; }
const saveState = () => writeJson(STATE_FILE, state);
saveState();
// ---------- projects / workspaces ----------
// Each project has its own chat history, active chat files, MEMORY.md, saved composer inputs and output folders.
// Employees, workflows (chains) and settings stay global. The "default" project IS the pre-existing data, used in
// place (data/history.json, data/session-files.json, MEMORY.md, output/, public/storyboards/) - nothing was moved.
// Other projects: data/projects/<id>/..., output/projects/<id>/, public/storyboards/projects/<id>/.
const PROJECTS_FILE = path.join(DATA_DIR, 'projects.json');
const PROJ_DIR = path.join(DATA_DIR, 'projects');
const DEFAULT_PID = 'default';
const projReg = readJson(PROJECTS_FILE, null) || { active: DEFAULT_PID, list: [] };
if (!projReg.list.some(p => p.id === DEFAULT_PID)) projReg.list.unshift({ id: DEFAULT_PID, name: 'Default', createdAt: new Date().toISOString() });
if (!projReg.list.some(p => p.id === projReg.active)) projReg.active = DEFAULT_PID;
// each project keeps its own mode / selected employee / chain (project.uiState), seeded from its ui.json
migrations.migrateProjects(projReg, { file: PROJECTS_FILE, readUi: (pid) => readJson(projPaths(pid).ui, null), log: (m) => console.log('[migrate] ' + m) });
const saveProjects = () => writeJson(PROJECTS_FILE, projReg);
saveProjects();
// an explicit project for a run / upload: id or name; '' / unknown -> null
const findProj = (ref) => { const r = String(ref || '').trim(); if (!r) return null; const l = r.toLowerCase();
  return projReg.list.find(p => p.id === r) || projReg.list.find(p => p.name.toLowerCase() === l) || null; };
function projPaths(pid) {
  if (pid === DEFAULT_PID) return { dir: path.join(PROJ_DIR, DEFAULT_PID), history: HISTORY_FILE, files: SESSION_FILES_FILE, memory: MEMORY_FILE,
    ui: path.join(PROJ_DIR, DEFAULT_PID, 'ui.json'), output: OUTPUT_DIR, story: STORY_DIR };
  const dir = path.join(PROJ_DIR, pid);
  return { dir, history: path.join(dir, 'history.json'), files: path.join(dir, 'session-files.json'), memory: path.join(dir, 'MEMORY.md'),
    ui: path.join(dir, 'ui.json'), output: path.join(OUTPUT_DIR, 'projects', pid), story: path.join(STORY_DIR, 'projects', pid) };
}
// Language switch (e.g. in the setup wizard): a MEMORY.md that still holds only the other language's header is
// re-created in the new language. Anything else in the file (notes, entries, the old bilingual header) is left alone.
function relocalizeBlankMemories(lang) {
  const want = memoryHeader(lang);
  for (const p of projReg.list) {
    const f = projPaths(p.id).memory;
    try { const cur = fs.readFileSync(f, 'utf8'); if (cur !== want && Object.values(MEMORY_HEADERS).includes(cur)) fs.writeFileSync(f, want, 'utf8'); } catch {}
  }
}
const loadedProjects = new Map(); // pid -> { id, paths, history, sessionFiles }
function proj(pid = projReg.active) {
  if (!projReg.list.some(p => p.id === pid)) pid = DEFAULT_PID;
  let P = loadedProjects.get(pid);
  if (!P) {
    const paths = projPaths(pid);
    for (const d of [paths.dir, paths.output]) fs.mkdirSync(d, { recursive: true });
    if (!fs.existsSync(paths.memory)) fs.writeFileSync(paths.memory, memoryHeader(state.settings.lang), 'utf8');
    P = { id: pid, paths, history: readJson(paths.history, []), sessionFiles: readJson(paths.files, []) };
    if (!Array.isArray(P.sessionFiles)) P.sessionFiles = [];
    // files attached by older versions: every entry needs an id the preview / remove routes can address
    let fixed = 0; for (const f of P.sessionFiles) if (f && !/^[\w-]{1,80}$/.test(String(f.id || ''))) { f.id = uid('att'); fixed++; }
    if (fixed) writeJson(paths.files, P.sessionFiles);
    loadedProjects.set(pid, P);
  }
  return P;
}
const cur = () => proj(projReg.active);
const projName = (pid) => (projReg.list.find(p => p.id === pid) || {}).name || pid;
const allRuns = () => projReg.list.flatMap(p => proj(p.id).history);
async function validRepo(v) { v = String(v || '').trim().replace(/^~(?=\/|$)/, os.homedir()); if (!v) return ''; try { return structure.assertLocalDir(v); } catch (e) { throw httpErr(400, e.message); } }
const projectsInfo = () => ({ active: projReg.active, list: projReg.list.map(p => ({ id: p.id, name: p.name, createdAt: p.createdAt, repo: p.repo || '', uiState: p.uiState,
  running: [...active.values()].filter(r => r.projectId === p.id).length })) });
let histTimer = null;
const saveHistory = () => { clearTimeout(histTimer); histTimer = setTimeout(() => { for (const P of loadedProjects.values()) { try { writeJson(P.paths.history, P.history.slice(-60)); } catch (e) { log('history save failed: ' + e.message); } } }, 300); };

const uid = (p) => p + '_' + crypto.randomBytes(5).toString('hex');
const now = () => new Date().toISOString();

function lanIp() {
  for (const list of Object.values(os.networkInterfaces())) for (const a of list || [])
    if (a.family === 'IPv4' && !a.internal && !a.address.startsWith('172.17.')) return a.address;
  return '127.0.0.1';
}
function baseUrl() { return ENV.PUBLIC_URL ? String(ENV.PUBLIC_URL).replace(/\/+$/, '') : `http://${LOCAL_ONLY ? '127.0.0.1' : lanIp()}:${PORT}`; }

function costWarnings() {
  const found = new Set();
  for (const k of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY']) if (process.env[k]) found.add(k);
  for (const f of ['.bashrc', '.profile', '.bash_profile', '.zshrc', '.config/environment.d']) {
    const p = path.join(os.homedir(), f);
    try { const s = fs.statSync(p); if (s.isFile()) { const t = fs.readFileSync(p, 'utf8');
      for (const k of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY']) if (new RegExp(`^\\s*(export\\s+)?${k}=\\S`, 'm').test(t)) found.add(k); } } catch {}
  }
  return [...found];
}

// ---------- SSE ----------
const clients = new Set();
function broadcast(type, data) {
  const msg = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const c of clients) { try { c.write(msg); } catch {} }
}
setInterval(() => { for (const c of clients) { try { c.write(': ping\n\n'); } catch {} } }, 20000);

function setEmpStatus(emp, status, note = '', noteKey = '') {
  emp.status = status; emp.note = note; emp.noteKey = noteKey; emp.updatedAt = now();
  saveState(); broadcast('employee', publicEmp(emp));
}

// ---------- webhook ----------
// Events: run.completed, run.failed, memory.updated (+ "test"), filtered by Settings -> webhookEvents.
// Signing (optional, WEBHOOK_SECRET): X-Webhook-Timestamp: <unix s>, X-Webhook-Signature: sha256=HMAC_SHA256(secret, "<timestamp>.<raw body>").
// webhookLegacyFailed (installs from before v3): failed runs keep the event name "run.completed" (status: "error" / "stopped").
const WEBHOOK_EVENTS = ['run.completed', 'run.failed', 'memory.updated'];
const signWebhook = (secret, ts, body) => 'sha256=' + crypto.createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex');
async function postWebhook(payload) {
  const url = state.settings.webhookUrl;
  if (!url) return { skipped: true };
  let event = payload.event;
  if (event !== 'test') {
    const evs = Array.isArray(state.settings.webhookEvents) ? state.settings.webhookEvents : WEBHOOK_EVENTS;
    if (!evs.includes(event)) return { skipped: true, filtered: event };
    if (event === 'run.failed' && state.settings.webhookLegacyFailed) event = 'run.completed';
  }
  const body = JSON.stringify({ source: 'ai-team', server: baseUrl(), sentAt: now(), ...payload, event });
  const headers = { 'Content-Type': 'application/json; charset=utf-8', 'X-Webhook-Event': event };
  if (ENV.WEBHOOK_SECRET) { const ts = String(Math.floor(Date.now() / 1000)); headers['X-Webhook-Timestamp'] = ts; headers['X-Webhook-Signature'] = signWebhook(ENV.WEBHOOK_SECRET, ts, body); }
  try {
    const r = await fetch(url, { method: 'POST', headers, body, signal: AbortSignal.timeout(15000) });
    log(`webhook ${event} -> ${r.status}`); return { status: r.status, event, signed: !!ENV.WEBHOOK_SECRET };
  } catch (e) { log(`webhook ${event} failed: ${e.message}`); return { error: e.message }; }
}
function log(...a) { console.log(new Date().toISOString(), ...a); }

// ---------- runs ----------
const active = new Map(); // runId -> { run, ctrl }
function findEmp(ref) {
  if (!ref) return null; const r = String(ref).trim().toLowerCase();
  return state.employees.find(e => e.id === ref) || state.employees.find(e => e.name.toLowerCase() === r) || null;
}
function findChain(ref) {
  if (!ref) return null; const r = String(ref).trim().toLowerCase();
  return state.chains.find(c => c.id === ref) || state.chains.find(c => c.name.toLowerCase() === r) || null;
}
function readMemory(pid) { try { return fs.readFileSync(proj(pid).paths.memory, 'utf8'); } catch { return ''; } }
function withMemory(prompt, useMem, pid) {
  if (!useMem) return prompt;
  const mem = readMemory(pid).trim(); if (!mem) return prompt;
  return `<project_memory file="MEMORY.md">\n${mem}\n</project_memory>\n\n${prompt}`;
}
function addMsg(run, msg) {
  const m = { id: uid('m'), at: now(), text: '', status: 'streaming', ...msg };
  run.messages.push(m); broadcast('msg.start', { runId: run.id, projectId: run.projectId, msg: m }); saveHistory(); return m;
}
function endMsg(run, m, patch = {}) { Object.assign(m, { status: 'done', endedAt: now() }, patch); broadcast('msg.end', { runId: run.id, msgId: m.id, msg: m }); saveHistory(); }
function sysMsg(run, key, params = {}) { const m = addMsg(run, { kind: 'system', key, params }); endMsg(run, m); }

// ---------- key rotation / fallback visibility ----------
// One line per upstream attempt and per key rotation / backup switch, to stdout (stderr for failures) and appended
// to REQUEST_LOG_FILE (default /tmp/crew-proxy.log). Only key slot numbers and masked tails ("••••abcd") are logged.
const REQ_LOG_FILE = ENV.REQUEST_LOG_FILE || '/tmp/crew-proxy.log';
function reqLog(line, warn = false) {
  const ts = new Date().toISOString();
  (warn ? console.error : console.log)(ts, line);
  fs.appendFile(REQ_LOG_FILE, `${ts} ${line}\n`, { mode: 0o600 }, () => {});
}
const keyLabel = (k) => (k && k.total ? `Key #${k.slot}/${k.total} (${k.tail})` : 'no API key');
const empWho = (emp) => `${emp.name} (${emp.model || emp.type})`;
// runtime only (not saved): last key used, last 429, last fallback per employee -> publicEmp().keyInfo for the sidebar
const empKeyInfo = new Map();
function setEmpKey(emp, patch) {
  empKeyInfo.set(emp.id, { ...(empKeyInfo.get(emp.id) || {}), ...patch });
  broadcast('employee', publicEmp(emp));
}
// readable reason for a backup switch: "429 rate limit", "socket hang up", "timeout", ...
function fallbackReason(e, kind) {
  const o = outcomeOf(e);
  if (o !== 'error') return o;
  return { quota: 'quota / usage limit', conn: 'connection error', stall: 'stalled (no data)', max: 'timeout', incomplete: 'incomplete answer' }[kind] || 'error';
}
// context for one employee step: withKeys() reports every key attempt here (lib/providers/util.js keyCtx)
function stepKeyCtx(run, emp) {
  const ctx = { emp, msg: null, attempts: 0, last: null };
  // real runs also tell which key may execute the model. Not for agent CLIs: they can switch models on their own.
  const c = CONNECTORS[emp.type], model = emp.model; let spec = null;
  try { if (model && c.discovery && !AGENT_CLI_TYPES.has(emp.type)) spec = c.discovery({ settings: state.settings, ...empConn(emp) }); } catch {}
  ctx.onKey = (ev) => {
    ctx.attempts++; ctx.last = ev;
    if (spec && spec.keys.length === ev.total) {
      const st = Number((String(ev.outcome).match(/^HTTP (\d{3})$/) || [])[1]);
      discovery.record(spec, ev.slot, model, ev.outcome === 'success' ? 'ok' : st ? classify({ status: st, message: ev.detail }) : '');
    }
    const bad = ev.outcome !== 'success';
    reqLog(`[req] ${empWho(emp)} ${keyLabel(ev)} -> ${ev.outcome}${ev.ms != null ? ` (${ev.ms} ms)` : ''}${bad && ev.detail ? `: ${ev.detail}` : ''}`, bad);
    if (ev.next) reqLog(`[rotate] ${empWho(emp)} ${keyLabel(ev)} ${ev.outcome} -> ${keyLabel(ev.next)}`, true);
    const key = ev.total ? { slot: ev.slot, total: ev.total, tail: ev.tail } : null;
    if (ctx.msg && key) {
      ctx.msg.key = ev.next ? ev.next : key;
      if (ev.next) ctx.msg.keyRotations = (ctx.msg.keyRotations || 0) + 1;
      if (run) broadcast('msg.key', { runId: run.id, msgId: ctx.msg.id, key: ctx.msg.key, keyRotations: ctx.msg.keyRotations || 0 });
    }
    const patch = { key: ev.next || key, outcome: ev.outcome, at: now() };
    if (ev.outcome === '429 rate limit') Object.assign(patch, { rateLimitAt: now(), rateLimitKey: key });
    setEmpKey(emp, patch);
  };
  return ctx;
}
// steps that never went through withKeys (Claude / Codex CLI logins): still one [req] line per step
function logKeylessStep(ctx, emp, t0, err) {
  if (ctx.attempts) return;
  const o = err ? outcomeOf(err) : 'success';
  reqLog(`[req] ${empWho(emp)} ${['claude', 'codex'].includes(emp.type) ? 'CLI login (no API key)' : 'no API key'} -> ${o} (${Date.now() - t0} ms)`, !!err && o !== 'stopped');
  setEmpKey(emp, { key: null, outcome: o, at: now() });
}

// ---------- automatic fallback ----------
// Quota / rate-limit / connection errors switch the same task to a backup employee instead of failing the run.
const QUOTA_RE = /\b429\b|quota|rate[ _-]?limit|resource[ _]?exhausted|too many requests|usage limit|hit your limit|limit reached|out of credits|insufficient[ _]credit|\b503\b|overloaded|high demand|temporarily unavailable/i;
const CONN_RE = /ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EAI_AGAIN|fetch failed|socket hang up|not reachable|network error|connection (refused|reset|error)/i;
function fallbackKind(e) {
  if (!e || e.code === 'stopped' || e.code === 'timeout') return '';
  if (e.code === 'ollama_off') return 'conn';
  if (e.code === 'stalled') return 'stall';       // Ollama: 120 s without any data
  if (e.code === 'max_duration') return 'max';    // Ollama: 45-min safety cap
  if (e.code === 'incomplete') return 'incomplete'; // cloud model: empty / cut off / blocked answer
  const msg = String(e.message || '');
  if (QUOTA_RE.test(msg)) return 'quota';
  if (CONN_RE.test(msg)) return 'conn';
  return '';
}
// Backup order, in this priority (explicit configuration always wins, nothing is preferred by provider or model):
//   1. the employee's own "Backups": 'none' = never, [ids] = exactly these, in this order
//   2. Settings -> global fallback order
//   3. Settings -> "Automatic fallback" ON: the other employees of the same execution kind (see autoFallback)
//   4. otherwise none: the error is shown as it is
// Local models (local Ollama, LM Studio, vLLM, llama.cpp providers) only with Settings -> localFallback ON.
function fallbackPlan(emp) {
  const usable = (e) => e && e.id !== emp.id && textCapable(e) && (state.settings.localFallback || !isLocalEmp(e));
  const pick = (ids) => { const seen = new Set(); return ids.map(id => state.employees.find(e => e.id === id)).filter(e => usable(e) && !seen.has(e.id) && seen.add(e.id)); };
  if (emp.fallback === 'none') return { mode: 'none', list: [] };
  if (Array.isArray(emp.fallback) && emp.fallback.length) return { mode: 'employee', list: pick(emp.fallback) };
  const g = state.settings.fallbackOrder;
  if (Array.isArray(g) && g.length) return { mode: 'global', list: pick(g) };
  if (!state.settings.autoFallback) return { mode: 'off', list: [] }; // default: no model the user did not choose
  return { mode: 'auto', list: autoFallback(emp).filter(usable) };
}
const fallbackCandidates = (emp) => fallbackPlan(emp).list;
// Automatic order (only with Settings -> autoFallback ON): the other employees of the same execution kind (agent CLI
// for an agent CLI, API model for an API model), in the panel's order - no provider, model or role is preferred.
// Local models are added only with Settings -> localFallback (checked by fallbackPlan's usable()).
function autoFallback(emp) {
  return state.employees.filter(e => e.id !== emp.id && isApiEmp(e) === isApiEmp(emp));
}
// ---------- images mentioned in an employee's text answer ----------
// Any employee (Codex, Claude, Gemini CLI, Ollama...) may write a path to an image it produced. Paths that resolve
// to a real PNG/JPEG/WebP inside an allowed folder are copied into the step's run folder (see imageSink) and shown in the bubble.
// Allowed: the project folder + ~/.codex/generated_images (+ IMAGE_PATH_ROOTS in .env, comma-separated) - so a
// model can never publish arbitrary private pictures from the disk to the LAN.
const IMG_RE_EXT = '(?:png|jpe?g|webp)';
const IMAGE_ROOTS = [ROOT, DATA_DIR, WORKDIR, path.join(WORKDIR, 'projects'), OUTPUT_DIR, STORY_DIR, path.join(os.homedir(), '.codex', 'generated_images'),
  ...String(ENV.IMAGE_PATH_ROOTS || '').split(',').map(x => x.trim()).filter(Boolean).map(x => x.replace(/^~(?=\/|$)/, os.homedir()))]
  .map(r => { try { return fs.realpathSync(r); } catch { return null; } }).filter(Boolean);
const IMAGE_SIG = (b) => { const s = b.subarray(0, 12).toString('latin1'); return s.startsWith('\x89PNG') ? '.png' : s.startsWith('\xFF\xD8\xFF') ? '.jpg' : (s.startsWith('RIFF') && s.slice(8, 12) === 'WEBP') ? '.webp' : ''; };
function imagePathCandidates(text) {
  const t = String(text || ''), out = [];
  const add = (v) => { v = String(v || '').trim().replace(/^file:\/\//i, '').replace(/^<|>$/g, ''); try { v = decodeURI(v); } catch {} if (v && !/^https?:/i.test(v)) out.push(v); };
  let m;
  // inside markdown links/images, backticks or quotes: spaces allowed
  const quoted = new RegExp(`(?:\\]\\(\\s*<?|\`|"|'|«)((?:file://)?[^\`"'»()\\n<>]+?\\.${IMG_RE_EXT})(?=\\s*>?\\)|\`|"|'|»)`, 'gi');
  while ((m = quoted.exec(t))) add(m[1]);
  // bare paths: no spaces
  const bare = new RegExp(`(?:file://)?(?:~/|\\.{1,2}/|/)?(?:[\\w.\\-@+%\\u0600-\\u06FF]+/)*[\\w.\\-@+%\\u0600-\\u06FF]+\\.${IMG_RE_EXT}(?![\\w/])`, 'gi');
  while ((m = bare.exec(t))) add(m[0]);
  return [...new Set(out)];
}
// One image "sink" per chat bubble: every image of that step lives in ONE folder, public/storyboards/runs/<runId>/<msgId>/,
// and is deduplicated by SHA-256 of its bytes - the same picture is never stored or shown twice in a message.
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
function imageSink(run, m, since = Date.now()) {
  const dir = path.join(proj(run.projectId).paths.story, 'runs', run.id, m.id);
  const hashes = new Set(), urls = [];
  const webOf = (abs) => '/storyboards/' + path.relative(STORY_DIR, abs).split(path.sep).join('/');
  const freeName = (prefix, ext) => { let n = urls.length + 1, f; do { f = path.join(dir, `${prefix}_${String(n).padStart(2, '0')}${ext}`); n++; } while (fs.existsSync(f)); return f; };
  return { dir, urls, since, cwd: runCwd(run),
    // a file already written into dir (Codex watcher copy): keep it unless its content is already here
    adopt(abs) {
      let buf; try { buf = fs.readFileSync(abs); } catch { return false; }
      const h = sha256(buf); if (hashes.has(h)) { try { fs.unlinkSync(abs); } catch {} return false; }
      hashes.add(h); urls.push(webOf(abs)); return true;
    },
    // new bytes -> <dir>/<prefix>_NN.ext (null when a byte-identical image is already in this message)
    addBuffer(buf, ext, prefix = 'image') {
      const h = sha256(buf); if (hashes.has(h)) return null;
      fs.mkdirSync(dir, { recursive: true }); const dest = freeName(prefix, ext); fs.writeFileSync(dest, buf);
      hashes.add(h); const u = webOf(dest); urls.push(u); return u;
    },
  };
}
// Image paths written in an answer -> copied into the step's sink, only if the file was made during this step
// (mtime >= step start) and is not byte-identical to an image the message already has.
function collectImages(text, sink) {
  const added = [];
  for (const cand of imagePathCandidates(text).slice(0, 60)) {
    if (sink.urls.length >= 40) break;
    let abs;
    const web = cand.match(/^\/(storyboards|output)\/(.+)$/); // a panel URL (/storyboards/... or /output/...)
    if (web) { const base = web[1] === 'output' ? OUTPUT_DIR : STORY_DIR; abs = path.normalize(path.join(base, web[2])); if (!abs.startsWith(base + path.sep)) continue; }
    else abs = cand.startsWith('~/') ? path.join(os.homedir(), cand.slice(2)) : path.isAbsolute(cand) ? cand : path.join(sink.cwd || WORKDIR, cand);
    let real; try { real = fs.realpathSync(abs); } catch { continue; }
    if (!IMAGE_ROOTS.some(r => real === r || real.startsWith(r + path.sep))) { log(`image path ignored (outside allowed folders): ${cand}`); continue; }
    if (real.startsWith(sink.dir + path.sep)) continue; // already one of this message's images
    let st; try { st = fs.statSync(real); } catch { continue; }
    if (!st.isFile() || st.size > 25 * 1048576 || st.size < 16) continue;
    if (st.mtimeMs < sink.since - 2000) continue; // older than this step: not made by this run
    const buf = fs.readFileSync(real); const ext = IMAGE_SIG(buf); if (!ext) continue;
    const u = sink.addBuffer(buf, ext); if (u) added.push(u);
  }
  return added;
}

// ---------- Image Generator (Gemini) step ----------
// Extracts every "Image Prompt" from the source text (previous workflow step / user message), renders each as a
// 16:9 frame (with the active chat's reference images for consistent characters), saves
// public/storyboards/<folder>/scene_01.png ... and shows them live in the chat bubble (+ ZIP download).
const IMAGE_MAX_SCENES = Number(ENV.IMAGE_MAX_SCENES) || 40;
async function runImageStep(run, emp, { source, fallback, label }) {
  const keys = parseKeys(emp.apiKey || ENV.GEMINI_API_KEYS || ENV.GEMINI_API_KEY);
  const model = emp.model || 'gemini-2.5-flash-image';
  let prompts = imagegen.extractImagePrompts(source);
  const extracted = prompts.length > 0;
  if (!extracted) prompts = [String(fallback || source || '').replace(/<project_context>[\s\S]*?<\/project_context>/g, '').replace(/<attached_file[\s\S]*?<\/attached_file>/g, '').replace(/^USER MESSAGE:\s*/m, '').trim()].filter(Boolean);
  if (!prompts.length) throw new Error('No image prompt found');
  prompts = prompts.slice(0, IMAGE_MAX_SCENES);
  const refs = run.source === 'panel' ? proj(run.projectId).sessionFiles.filter(f => f.kind === 'image').slice(0, 8) : [];
  const useRefs = refs.length && !/^imagen/i.test(model);
  const charName = (f) => f.name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim();
  const head = [
    'Create ONE cinematic storyboard frame in 16:9 landscape format. No text, captions, speech bubbles or watermarks in the image.',
    emp.systemPrompt ? `Style guide (apply to every frame): ${emp.systemPrompt}` : '',
    useRefs ? `Reference images are attached, in this order: ${refs.map((f, i) => `image ${i + 1} = "${charName(f)}"`).join(', ')}. ` +
      'They show the recurring characters: whenever a character appears, keep their face, hair, skin tone, age, body proportions and outfit exactly consistent with their reference image.' : '',
  ].filter(Boolean).join('\n');
  const m = addMsg(run, { kind: 'agent', employeeId: emp.id, name: emp.name, role: emp.role, type: emp.type, model, label, prompt: String(source).slice(0, 4000) });
  { const kc = keyCtx.getStore(); if (kc) kc.msg = m; }
  const sink = imageSink(run, m), dir = sink.dir, folder = path.relative(STORY_DIR, dir).split(path.sep).join('/');
  const say = (t) => { m.text += t; broadcast('msg.delta', { runId: run.id, msgId: m.id, text: t }); };
  setEmpStatus(emp, 'working');
  const images = [], lines = []; let failed = 0;
  try {
    say(`🎨 ${prompts.length} ${extracted ? 'Image Prompt(s) found' : 'image'} → ${model} · 16:9` + (refs.length ? ` · ${refs.length} reference image(s)${useRefs ? '' : ' (ignored: Imagen does not accept reference images)'}` : '') + '\n\n');
    for (let i = 0; i < prompts.length; i++) {
      if (run.ctrl.signal.aborted) { const e = new Error('Stopped'); e.code = 'stopped'; throw e; }
      const n = String(i + 1).padStart(2, '0');
      say(`scene_${n} … `);
      try {
        const img = await withKeys(keys, () => {}, (key) => imagegen.generateImage({ key, model, prompt: `${head}\n\nScene: ${prompts[i]}`, refs: useRefs ? refs : [], aspectRatio: '16:9', signal: run.ctrl.signal }),
          (msg) => log(`${emp.name}: ${msg}`));
        const ext = /jpe?g/.test(img.mime) ? '.jpg' : /webp/.test(img.mime) ? '.webp' : '.png';
        const url = sink.addBuffer(img.data, ext, 'scene');
        if (!url) { say('✓ (identical to an earlier frame — not repeated)\n'); lines.push(`scene_${n} — identical to an earlier frame: ${prompts[i]}`); continue; }
        const file = url.split('/').pop(); images.push(url); run.images.push(url);
        m.images = images.slice(); broadcast('msg.images', { runId: run.id, msgId: m.id, images: m.images });
        say('✓\n'); lines.push(`${file} — ${prompts[i]}`);
      } catch (e) {
        if (e.code === 'stopped' || run.ctrl.signal.aborted) throw Object.assign(new Error('Stopped'), { code: 'stopped' });
        if (e.code === 'no_key') throw e;
        failed++; say(`✗ ${String(e.message).slice(0, 200)}\n`); lines.push(`scene_${n} — FAILED (${String(e.message).slice(0, 120)}): ${prompts[i]}`);
        if (e.status === 429 || e.status === 401 || e.status === 403 || e.status === 404) { // all keys limited / bad key / unknown model: stop early
          for (let k = i + 1; k < prompts.length; k++) lines.push(`scene_${String(k + 1).padStart(2, '0')} — SKIPPED: ${prompts[k]}`);
          break;
        }
      }
    }
    if (!images.length) throw new Error(`No image could be generated (${lines[0] || 'unknown error'})`);
    say(`\n${images.length}/${prompts.length} image(s) saved → public/storyboards/${folder}/` + (failed ? ` · ${failed} failed` : ''));
    const text = `Storyboard images (${images.length}/${prompts.length}, 16:9) saved in public/storyboards/${folder}/:\n` + lines.join('\n');
    endMsg(run, m, { images, storyboard: folder });
    return { text, images };
  } catch (e) {
    const key = e.code === 'stopped' ? 'stopped' : '';
    endMsg(run, m, { status: 'error', error: e.message, errorKey: key, images, storyboard: images.length ? folder : undefined });
    if (!images.length) { try { fs.rmdirSync(dir); fs.rmdirSync(path.dirname(dir)); } catch {} }
    throw e;
  } finally { setEmpStatus(emp, 'idle'); }
}
// Run one employee step; on quota/connection errors retry the same prompt with backups.
async function runStep(run, emp, prompt, opts = {}) {
  const backups = fallbackCandidates(emp);
  const tried = new Set();
  let cur = emp, backup = null;
  for (;;) {
    tried.add(cur.id);
    const ctx = stepKeyCtx(run, cur), t0 = Date.now();
    try {
      const r = await keyCtx.run(ctx, () => runStepOnce(run, cur, prompt, cur === emp ? opts : { ...opts, backup, label: `${opts.label ? opts.label + ' ' : ''}↺ backup for ${emp.name}` }));
      logKeylessStep(ctx, cur, t0);
      if (backup) reqLog(`[fallback] backup ${empWho(cur)} for ${emp.name} used ${ctx.last ? keyLabel(ctx.last) : 'no API key'} -> success`);
      return { ...r, by: cur };
    } catch (e) {
      logKeylessStep(ctx, cur, t0, e);
      if (backup) reqLog(`[fallback] backup ${empWho(cur)} for ${emp.name} used ${ctx.last ? keyLabel(ctx.last) : 'no API key'} -> ${outcomeOf(e)}`, true);
      const kind = fallbackKind(e);
      if (!kind || run.ctrl.signal.aborted) throw e;
      const next = backups.find(b => !tried.has(b.id));
      const reason = fallbackReason(e, kind);
      if (!next) { reqLog(`[fallback] ${empWho(cur)} failed (${reason}) -> no backup left`, true); sysMsg(run, 'sys_fallback_none', { from: cur.name }); throw e; }
      log(`fallback: ${cur.name} (${cur.type}) ${kind} error → ${next.name}: ${String(e.message).slice(0, 200)}`);
      reqLog(`[fallback] ${empWho(cur)} -> ${empWho(next)} reason: ${reason}${ctx.last && ctx.last.total ? ` (last key ${keyLabel(ctx.last)})` : ''}`, true);
      setEmpKey(cur, { fallback: { to: next.name, reason, at: now() } });
      setEmpKey(next, { backupFor: { from: cur.name, reason, at: now() } });
      backup = { name: next.name, for: emp.name, from: cur.name, reason };
      sysMsg(run, { quota: 'sys_fallback_quota', conn: 'sys_fallback_conn', stall: 'sys_fallback_stall', max: 'sys_fallback_max', incomplete: 'sys_fallback_incomplete' }[kind], { from: cur.name, to: next.name, sec: Math.round(OLLAMA_STALL_MS / 1000), min: Math.round(OLLAMA_MAX_MS / 60000) });
      cur = next;
    }
  }
}

// Agent CLIs (any employee with its own file tools) in a run whose files are on the user's machine and not on this
// server (Continue request without a local workspace): do not search this server for them.
const REMOTE_FILES_NOTE = 'The project\'s code files live on the user\'s own machine, not on this server. ' +
  'Do not search this server for them with file read or search tools. Base your analysis and technical design on the request, ' +
  'the project context and the attached file contents in this prompt, and answer in one text reply.';
// Reply language: always the language of the user's request - master prompts written in another language must not change it.
const LANG_RULE = '<language_rule>Always respond in the same language as the user\'s input prompt unless explicitly asked otherwise. ' +
  'Instructions above may be written in another language; that does not change the language of your reply.</language_rule>';
// Master prompts: Settings -> Global Master Prompt (whole team) + employee -> System / Master Prompt.
function masterPrompt(emp) {
  const g = String(state.settings.globalPrompt || '').trim(), e = String(emp.systemPrompt || '').trim();
  const parts = [];
  if (g) parts.push(`<team_master_prompt>\n${g}\n</team_master_prompt>`);
  if (e) parts.push(`<employee_master_prompt for="${emp.name}">\n${e}\n</employee_master_prompt>`);
  parts.push(LANG_RULE);
  return parts.join('\n\n');
}
// CLIs (Claude Code, Codex, Gemini): master prompts go at the start of the prompt. Ollama gets them in the system message instead.
const withEmployeeRules = (emp, p) => {
  const mp = masterPrompt(emp);
  // Ollama: master prompts are in the system message AND repeated atop the user message -
  // small local models follow them far more reliably that way (tested with qwen2.5-coder:7b).
  if (isApiEmp(emp)) return mp ? `Follow these master prompts strictly:\n${mp}\n\n---\n\n${p}` : p;
  return [mp, p].filter(Boolean).join('\n\n');
};
const ollamaSystem = (emp) => [OLLAMA_WORKER_SYSTEM, masterPrompt(emp)].filter(Boolean).join('\n\n');

// System prompt for every Ollama employee step (not used by the memory summarizer).
const OLLAMA_WORKER_SYSTEM = 'You are a senior software engineer working as one member of an AI team. ' +
  'NEVER reply with a short acknowledgement such as "OK", "Done", "Sure", "Understood" or "Ready" — always carry out the task in the user message right now and deliver the full result. ' +
  'When the task involves code, write the COMPLETE, runnable code for every file (full file contents, each with its file path), ' +
  'never placeholders, "..." or partial snippets, and do not ask for confirmation. Write prose in the language of the request.';
const SHORT_REPLY_RE = /^\W*(ok(ay)?|done|sure|understood|ready|yes|got it|باشه|حتما|حتماً|انجام شد|فهمیدم)\W*$/i;

// Workspace instructions for employees with their own file tools, from what this run really has:
//   files on the user's machine (Continue, no local repo) -> do not search this server (client-tool workflows get
//   CLIENT_ANALYSIS_NOTE instead); a non-default project -> where to save the files it creates
function workspaceNote(run, emp) {
  if (!isAgentCli(emp)) return '';
  const ws = run.workspace || {};
  if (!ws.local && run.source === 'continue' && ws.source !== 'client') return REMOTE_FILES_NOTE + '\n\n';
  if (!run.projectId || run.projectId === DEFAULT_PID) return '';
  const P = proj(run.projectId), cwd = runCwd(run), rel = (d) => (workspace.isInside(cwd, d) ? path.relative(cwd, d).split(path.sep).join('/') : d);
  const nm = projName(run.projectId).replace(/[&"<>]/g, '');
  return `<workspace project="${nm}">This task belongs to the project "${nm}". Save any files you create under ${rel(P.paths.output)}/ ` +
    `(images: ${rel(P.paths.story)}/), not in other projects' folders.</workspace>\n\n`;
}
// The agents' working folder: the run's resolved target workspace (a project repo); a run whose files are on the
// editor's machine (client workspace, or a Continue request without a local repo) -> the isolated folder, so the CLI
// does not load this server's own repository instructions; otherwise the project's agent folder.
const clientSideRun = (run) => !!run && !(run.workspace && run.workspace.local) && ((run.workspace && run.workspace.source === 'client') || run.source === 'continue');
const runCwd = (run) => (run && run.workspace && run.workspace.local ? run.workspace.path : clientSideRun(run) ? isolatedDir() : agentDir(run.projectId));
// Run one employee step, streaming into a chat bubble.
async function runStepOnce(run, emp, prompt, { label = '', noMemory = false, noStructure = false, imageSource, imageFallback, backup } = {}) {
  const useMem = run.useMemory && !noMemory; // workflow steps: wf.stepMemory decides (default: only step 1 gets MEMORY.md)
  const structure = noStructure ? '' : (run.structure || ''); // workflow steps can opt out (step option "context")
  if (run.ctrl.signal.aborted) { const e = new Error('Stopped'); e.code = 'stopped'; throw e; }
  if (emp.type === 'gemini-image') return runImageStep(run, emp, { source: imageSource ?? prompt, fallback: imageFallback, label });
  const conn = CONNECTORS[emp.type];
  if (!conn) throw new Error('Unknown employee type: ' + emp.type);
  const m = addMsg(run, { kind: 'agent', employeeId: emp.id, name: emp.name, role: emp.role, type: emp.type, model: emp.model || '', label, prompt: prompt.slice(0, 4000), ...(backup ? { backup } : {}) });
  const kc = keyCtx.getStore(); if (kc) kc.msg = m;
  setEmpStatus(emp, 'working');
  // all images of this step: public/storyboards/runs/<runId>/<msgId>/ - Codex generated_images copied live by the
  // connector (adopted here, deduped by content), then image paths written in the answer (same folder, same dedupe)
  const sink = imageSink(run, m);
  const pushLive = () => { m.images = sink.urls.slice(); broadcast('msg.images', { runId: run.id, msgId: m.id, images: m.images }); };
  const onImage = (abs) => { const ok = sink.adopt(abs); if (ok) pushLive(); return ok; };
  const finalImages = (text) => {
    try { collectImages(text, sink); } catch (e) { log(`image detection failed: ${e.message}`); }
    return sink.urls.slice();
  };
  const tools = []; // tool runs the CLI actually reported (not what the answer claims)
  const onTool = (t) => { const ex = t.id && tools.find(x => x.id === t.id); if (ex) Object.assign(ex, t); else tools.push({ source: emp.type, ...t }); };
  try {
    const res = await conn.run({ imageDir: sink.dir, onImage, onTool,
      prompt: withEmployeeRules(emp, workspaceNote(run, emp) + structure + withMemory(prompt, useMem, run.projectId)), ...empConn(emp), log: (msg) => log(`${emp.name}: ${msg}`), cwd: runCwd(run), trustCwd: isolatedTrust(runCwd(run)), signal: run.ctrl.signal, settings: state.settings,
      bins: state.settings.bins, outputDir: OUTPUT_DIR,
      // Codex sandbox: the project's output folders stay writable when they are outside the agents' working folder
      writableDirs: [proj(run.projectId).paths.output, proj(run.projectId).paths.story].filter(d => !workspace.isInside(runCwd(run), d) && [DATA_DIR, OUTPUT_DIR, STORY_DIR].some(r => workspace.isInside(r, d))),
      // Ollama: stall timeout + 45-min cap; CLIs (Claude / Codex / Gemini): 30-min step timeout (STEP_TIMEOUT_MIN in .env)
      timeoutMs: isApiEmp(emp) ? OLLAMA_MAX_MS : CLI_STEP_MS, stallMs: OLLAMA_STALL_MS,
      system: isApiEmp(emp) ? ollamaSystem(emp) : undefined,
      onDelta: (t) => { m.text += t; broadcast('msg.delta', { runId: run.id, msgId: m.id, text: t }); },
    });
    // Guard: a local model that still answers "OK" to a real task gets one firmer retry in the same bubble.
    if (isApiEmp(emp) && prompt.length > 300 && (SHORT_REPLY_RE.test(String(res.text || '').trim()) || String(res.text || '').trim().length < 15)) {
      log(`${emp.name}: too-short reply ${JSON.stringify(String(res.text || '').slice(0, 30))} → retrying once`);
      const sep = '\n\n— ↻ —\n\n'; m.text += sep; broadcast('msg.delta', { runId: run.id, msgId: m.id, text: sep });
      const again = await conn.run({
        prompt: structure + withMemory(prompt, useMem, run.projectId) + '\n\nIMPORTANT: Your previous reply was only an acknowledgement. That is not acceptable. ' +
          'Do the task above NOW and output the complete deliverable (full, runnable code for every file if code is involved).',
        ...empConn(emp), log: (msg) => log(`${emp.name}: ${msg}`), cwd: runCwd(run), trustCwd: isolatedTrust(runCwd(run)), signal: run.ctrl.signal, settings: state.settings, bins: state.settings.bins,
        outputDir: OUTPUT_DIR, timeoutMs: OLLAMA_MAX_MS, stallMs: OLLAMA_STALL_MS, system: ollamaSystem(emp),
        onDelta: (t) => { m.text += t; broadcast('msg.delta', { runId: run.id, msgId: m.id, text: t }); },
      });
      if (String(again.text || '').trim()) res.text = again.text;
    }
    // a cloud model (NVIDIA...) that ends empty, cut off or blocked -> treated as a failure so a cloud backup takes over
    if (isCloudApiEmp(emp)) {
      const tx = String(res.text || '').trim();
      const why = res.finish === 'content_filter' ? 'blocked by the provider (content_filter)' : res.finish === 'length' ? 'cut off (max tokens reached)'
        : !tx ? 'empty response' : (prompt.length > 300 && (SHORT_REPLY_RE.test(tx) || tx.length < 15)) ? 'only an acknowledgement, no deliverable' : '';
      if (why) throw Object.assign(new Error(`${emp.model || emp.name}: incomplete answer — ${why}`), { code: 'incomplete' });
    }
    if (!m.text && res.text) { m.text = res.text; broadcast('msg.delta', { runId: run.id, msgId: m.id, text: res.text }); }
    const images = finalImages(res.text);
    if (images.length) run.images.push(...images);
    endMsg(run, m, { images });
    setEmpStatus(emp, 'done');
    return { text: res.text || m.text, images, tools };
  } catch (e) {
    const key = ['ollama_off', 'stopped', 'timeout', 'stalled', 'max_duration'].includes(e.code) ? e.code : '';
    // a failed / timed-out step still shows the images it made (and any image paths in its partial answer)
    const images = finalImages(m.text);
    if (images.length) run.images.push(...images);
    endMsg(run, m, { status: 'error', error: e.message, errorKey: key, ...(images.length ? { images } : {}) });
    setEmpStatus(emp, e.code === 'stopped' ? 'idle' : 'error', e.message, key);
    throw e;
  }
}

function newRun({ mode, title, source = 'panel', useMemory, projectId }) {
  const run = { id: uid('run'), projectId: projectId || projReg.active, mode, title: String(title || '').slice(0, 200), source, status: 'running', startedAt: now(), messages: [], images: [], output: '',
    useMemory: useMemory === undefined ? state.settings.useMemory : !!useMemory };
  Object.defineProperty(run, 'ctrl', { value: new AbortController(), enumerable: false });
  proj(run.projectId).history.push(run); active.set(run.id, run);
  broadcast('run.start', { run }); saveHistory();
  return run;
}
async function finishRun(run, err) {
  for (const n of run.structureNames || []) ensureStructure(n, run.projectId).then(r => { if (r.status === 'updated') log(`structure updated after run: ${n} (+${r.diff.added} ~${r.diff.changed} -${r.diff.removed})`); })
    .catch(e => log(`structure check after run failed (${n}): ${e.message}`));
  run.status = err ? (err.code === 'stopped' ? 'stopped' : 'error') : 'done';
  run.error = err ? err.message : undefined;
  run.finishedAt = now();
  active.delete(run.id);
  if (err) sysMsg(run, err.code === 'stopped' ? 'sys_stopped' : 'sys_error', { error: err.message });
  else sysMsg(run, 'sys_done', {});
  broadcast('run.end', { run: { ...run, messages: undefined } }); saveHistory();
  // a workflow paused for the editor's tools, or a continuation of one, is not complete yet: its first run emits
  // run.completed / run.failed and writes memory once the whole workflow is over (completeWorkflow)
  if (run.workflowStatus === 'awaiting_tools' || run.continuationOf) { run.completionPending = true; return; }
  emitCompletion(run, { status: run.status, error: run.error, output: run.output, images: run.images, finishedAt: run.finishedAt, err: !!err });
}
// run.completed / run.failed + the memory summary, exactly once per run
function emitCompletion(run, { status, error, output, images, finishedAt, err, messages }) {
  if (run.completionSent) return; run.completionSent = true; delete run.completionPending;
  postWebhook({ event: status === 'done' ? 'run.completed' : 'run.failed', runId: run.id, mode: run.mode, title: run.title, status, error, output, images: (images || []).map(u => baseUrl() + u), startedAt: run.startedAt, finishedAt, trigger: run.source,
    ...(run.workflowStatus ? { workflowStatus: run.workflowStatus } : {}) });
  if (!err && state.settings.autoMemory && !run.auxiliary) commitMemory(run, messages ? { messages } : {}).catch(e => log('memory failed', e.message));
}

// --- modes ---
async function modeSingle(run, { employee, input, userMessage }) {
  const emp = findEmp(employee); if (!emp) throw new Error('Employee not found: ' + employee);
  const r = await runStep(run, emp, rolePrompt(emp, input), { imageSource: input, imageFallback: userMessage || input });
  run.output = r.text;
}
function rolePrompt(emp, text) { return emp.role ? `Your role in the team: ${emp.role}\n\n${text}` : text; }

// ----- workflow (chain) mode: lib/workflow-engine.js runs the configured steps -----
// Every step gets the run header (run id + the verbatim request), the full original input, the external context
// (e.g. Notion) and the previous output. Optional markers ([STOP_CHAIN], STATUS: BLOCKED, ...) stop the chain;
// a step's own COMPLETE does not. A report (steps, transitions, observed tool runs, git changes) is kept on the run.
const CLIENT_ANALYSIS_NOTE = 'NOTE: you are an ANALYSIS step for a developer working in VS Code on THEIR OWN machine. The project files are not on this server: ' +
  'do not read, search or modify files on this Linux machine and do not run commands — work only from the request, the context and the previous output above. ' +
  'Steps that have the editor\'s tools (>_) apply changes and run commands in the editor.';
const NO_CLIENT_TOOLS_NOTE = 'NOTE: this step is configured for the editor\'s tools, but this run has no editor tools. Do not claim that you executed tools, ' +
  'edited files or ran commands through the editor; describe exactly what should be applied instead.';
async function modeWorkflow(run, { steps, input, context, request, clientTools, resume, attachedFiles, chain, contextDocs, contextInfo }) {
  if (!Array.isArray(steps) || !steps.length) throw new Error('Workflow has no steps');
  // Continue sent tools -> every step flagged >_ works with the client's tools (none flagged: the last step)
  // ... and whose employee can take a tool turn; a flagged step whose employee cannot (e.g. an image model) runs as a
  // text step - its "requires" policy decides what happens, nobody is substituted for it
  const isTool = (i) => !!clientTools && isToolStepOf(steps, i) && canToolTurn(findEmp(steps[i].employeeId || steps[i].employee));
  const flaggedNoTools = (i) => !!clientTools && isToolStepOf(steps, i) && !isTool(i);
  const ws = run.workspace || { path: null, source: 'none', local: false };
  // a step's own temperature overrides the employee's for this step only (backups keep their own settings)
  const empOf = (s, i) => { const e = findEmp(s.employeeId || s.employee); if (!e) throw new Error(`Step ${i + 1}: employee not found`);
    const t = wf.cleanStepOptions(s).temperature; return t === undefined ? e : { ...e, temperature: t }; };
  steps.forEach(empOf); // fail before the first step, not halfway
  const original = input ? String(input) : '';
  const startLen = clientTools && Array.isArray(clientTools.messages) ? clientTools.messages.length : 0;
  const files = Array.isArray(attachedFiles) ? attachedFiles : [];
  const r = await wf.runWorkflow({
    // attached / active chat files: delivered per step (step option "attachments"), each in full, in the same block
    // single mode uses; memory: the run's switch, the step's option decides within it (same rule for tool steps)
    attachments: files, formatAttachments: (fs_) => attachBlock([], fs_).text.trim(), memory: !!run.useMemory,
    // a tool step's memory / structure go into its prompt, which its later tool rounds reuse
    leadParts: (i, s, sel) => [sel.memory ? withMemory('', true, run.projectId).trim() : '', sel.structure ? (run.structure || '').trim() : ''],
    runId: resume ? resume.workflowRunId : run.id, steps, input: original, request: request || original, context,
    // the documents inside `context` (freshness / completeness / hash, recorded per step) and the run's context policy;
    // a continuation after a tool step keeps the ones the run started with
    contextDocs: resume ? (resume.extContextDocs || []) : (contextDocs || []), contextInfo: resume ? null : (contextInfo || null),
    // which saved workflow this run executes (recorded in the report with every step's effective configuration)
    workflow: chain ? { id: chain, name: (findChain(chain) || {}).name || '' } : { id: null, name: '(unsaved steps)' },
    startIndex: resume ? resume.index + 1 : 0, prev: resume ? resume.prev : '', prevName: resume ? resume.prevName : '',
    report: resume ? resume.report : null, outputs: resume ? resume.outputs : null, workspace: { path: ws.path, source: ws.source, project: ws.project },
    git: ws.local ? { dir: ws.path } : null,
    gitUnavailable: ws.source === 'client' ? 'client workspace: the files are on the editor\'s machine, so no server-side git snapshot exists' : 'no local workspace for this run',
    isToolStep: (i) => isTool(i),
    // a tool step gets the conversation natively (messages + the editor's system prompt), so its prompt skips the copy
    includeInput: (i) => !isTool(i),
    capabilities: (i, s) => stepCapabilities(run, empOf(s, i), isTool(i)),
    stageName: (s, i) => (findEmp(s.employeeId || s.employee) || {}).name || `Step ${i + 1}`,
    extraParts: (i, s) => [clientTools && !isTool(i) ? CLIENT_ANALYSIS_NOTE : '', (!clientTools && s.useClientTools) || flaggedNoTools(i) ? NO_CLIENT_TOOLS_NOTE : ''],
    onEvent: (type, e) => {
      if (type === 'stage') sysMsg(run, 'sys_step', { n: e.index + 1, total: e.total, name: e.name + (isTool(e.index) ? ' · tools' : '') });
      if (type === 'stage' && flaggedNoTools(e.index)) sysMsg(run, 'sys_tools_unsupported', { n: e.index + 1, stage: e.name });
      if (type === 'capability') sysMsg(run, 'sys_capability_missing', { n: e.index + 1, stage: e.name, missing: e.missing.join(', '), policy: e.policy });
    },
    executeStep: async ({ index, step, prompt, prev, selection }) => {
      const emp = empOf(step, index);
      const x = await runStep(run, emp, rolePrompt(emp, prompt), { label: `${index + 1}/${steps.length}`, noMemory: !selection.memory, noStructure: !selection.structure,
        // Image Generator: extract the Image Prompts from the previous step's output (step 1: from the request)
        imageSource: index > 0 ? prev : original, imageFallback: index > 0 ? prev : (request || original) });
      return { text: x.text, by: (x.by || emp).name, tools: x.tools };
    },
    executeToolStep: async ({ index, step, prompt }) => { // this step uses the editor's tools; its tool_calls go back to the editor
      const emp = empOf(step, index);
      const ct = { ...clientTools, messages: wf.stepMessages(clientTools.messages, startLen, step) };
      const x = await clientToolTurn(run, emp, ct, prompt, { label: `${index + 1}/${steps.length} · tools`, signal: run.ctrl.signal });
      Object.defineProperty(run, 'toolEmp', { value: emp, enumerable: false, configurable: true });
      return { ...x, by: x.by || emp.name };
    },
  });
  run.report = r.report; run.workflowStatus = r.status;
  if (r.status === 'awaiting_tools') { // the editor runs the tool calls; follow-up requests continue this same step (see oaiChat)
    run.toolResult = r.toolStep.result; run.output = r.toolStep.result.content || '';
    Object.defineProperty(run, 'toolSession', { enumerable: false, configurable: true, value: {
      empId: run.toolEmp.id, context: r.toolStep.prompt, runId: run.id, rootRunId: resume ? (resume.rootRunId || resume.runId) : run.id,
      workflowRunId: r.report.runId, steps, index: r.toolStep.index, msgStart: startLen, outputs: r.outputs, rounds: 1,
      input: original, request: request || original, extContext: context || '', extContextDocs: resume ? (resume.extContextDocs || []) : (contextDocs || []), attachedFiles: files, report: r.report, projectId: run.projectId, workspace: ws, title: resume ? resume.title : run.title } });
    return;
  }
  run.output = r.output;
  if (r.status !== 'complete') {
    sysMsg(run, 'sys_contract_halt', { n: r.stoppedAt, stage: (r.report.stages.find(x => x.index === r.stoppedAt - 1) || {}).name || '', status: r.status.toUpperCase(), reason: r.reason });
    run.output += `\n\n---\nWorkflow stopped after step ${r.stoppedAt} of ${steps.length} (${r.status}): ${r.reason}`;
  }
  if (clientTools) run.toolResult = { content: run.output, tool_calls: [] }; // finished without (more) editor tool calls
}
// what a step can do in this run (checked against the step's optional "requires"); nothing is inferred from names
//   client_tools         the run has the editor's tools and this step is flagged to use them
//   native_tool_calling  the employee's API does function calling (detected from the adapter, or the employee's override)
//   agent_tools          the employee is an agent CLI with its own tools (detected from the adapter, or the override)
//   local_workspace      the run's target folder is on this server
//   tools                the step can execute tools against the target files: client_tools, or agent_tools + local_workspace
function stepCapabilities(run, emp, isToolStep) {
  const caps = new Set();
  if (isToolStep) caps.add('client_tools');
  if (toolCapable(emp)) caps.add('native_tool_calling');
  if (isAgentCli(emp)) caps.add('agent_tools');
  if (run.workspace && run.workspace.local) caps.add('local_workspace');
  if (caps.has('client_tools') || (caps.has('agent_tools') && caps.has('local_workspace'))) caps.add('tools');
  return caps;
}

function extractJson(text) {
  // strip only fence lines wrapping the JSON; fences inside JSON strings are escaped (\n) and stay intact
  const t = String(text).replace(/^\s*```(?:json)?\s*$/gim, '');
  for (let s = t.indexOf('{'); s >= 0; s = t.indexOf('{', s + 1)) {
    let depth = 0, inStr = false, esc = false;
    for (let i = s; i < t.length; i++) {
      const c = t[i];
      if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue; }
      if (c === '"') inStr = true; else if (c === '{') depth++; else if (c === '}') { depth--; if (depth === 0) { try { const j = JSON.parse(t.slice(s, i + 1)); if (j && j.action) return j; } catch {} break; } }
    }
  }
  return null;
}
async function modeManager(run, { manager, goal, maxSteps, rules }) {
  const mgr = findEmp(manager); if (!mgr) throw new Error('Manager not found: ' + manager);
  const limit = Math.max(1, Math.min(20, Number(maxSteps) || 6));
  const roster = state.employees.map(e => `- id: ${e.id} | name: ${e.name} | role: ${e.role || '-'} | engine: ${e.type}${e.model ? ' (' + e.model + ')' : ''}`).join('\n');
  const log_ = [];
  for (let step = 1; step <= limit; step++) {
    const histTxt = log_.length ? log_.map((h, i) => `#${i + 1} ${h.name} was asked: ${h.instruction}\nResult:\n${h.result.slice(0, 3000)}`).join('\n\n') : '(nothing yet)';
    const p = `You are the MANAGER of an AI team. Your role: ${mgr.role || 'manager'}.\nGOAL: ${goal}\n\nTEAM:\n${roster}\n${rules ? `\nDELEGATION RULES (mandatory):\n${rules}\n` : ''}\nWORK SO FAR:\n${histTxt}\n\nStep ${step} of max ${limit}. Decide the next move. Reply with ONLY one JSON object, no prose:\n{"action":"delegate","employee":"<employee id>","instruction":"<clear instruction>","reason":"<short>"}\nor, when the goal is achieved (or on the last step):\n{"action":"finish","final":"<final answer for the user>"}`;
    const r = await runStep(run, mgr, p, { label: `manager ${step}/${limit}` });
    const j = extractJson(r.text);
    if (!j) { run.output = r.text; return; }
    if (j.action === 'finish') { run.output = j.final || r.text; if (j.final) { const m = addMsg(run, { kind: 'final', name: mgr.name, employeeId: mgr.id, type: mgr.type, text: j.final }); endMsg(run, m); } return; }
    const worker = findEmp(j.employee);
    if (!worker) { sysMsg(run, 'sys_bad_employee', { name: String(j.employee) }); log_.push({ name: String(j.employee), instruction: j.instruction || '', result: 'ERROR: no such employee' }); continue; }
    sysMsg(run, 'sys_delegate', { mgr: mgr.name, name: worker.name });
    const w = await runStep(run, worker, rolePrompt(worker, `${j.instruction || goal}\n\n(Overall goal: ${goal})`), { label: `→ ${worker.name}` });
    log_.push({ name: (w.by || worker).name, instruction: j.instruction || '', result: w.text });
  }
  // limit reached: ask for final answer
  sysMsg(run, 'sys_limit', { n: limit });
  const fin = await runStep(run, mgr, `GOAL: ${goal}\n\nTeam results:\n${log_.map((h, i) => `#${i + 1} ${h.name}: ${h.result.slice(0, 3000)}`).join('\n\n')}\n\nStep limit reached. Write the final answer for the user now (plain text, no JSON).`, { label: 'final' });
  run.output = fin.text;
}

async function modeDebate(run, { a, b, roleA, roleB, topic, rounds, judge }) {
  const A = findEmp(a), B = findEmp(b); if (!A || !B) throw new Error('Debate needs two employees');
  const J = findEmp(judge) || A;
  const n = Math.max(1, Math.min(6, Number(rounds) || 3));
  const ra = roleA || A.role || 'participant A', rb = roleB || B.role || 'participant B';
  const transcript = [];
  const tTxt = () => transcript.map(t => `[${t.name} — ${t.role}]:\n${t.text}`).join('\n\n');
  for (let i = 1; i <= n; i++) {
    sysMsg(run, 'sys_round', { n: i, total: n });
    for (const [E, role] of [[A, ra], [B, rb]]) {
      const p = `You are in a structured debate/discussion. Your name: ${E.name}. Your role/position: ${role}.\nTOPIC: ${topic}\n\nTranscript so far:\n${tTxt() || '(you speak first)'}\n\nRound ${i} of ${n}. Respond concisely (max ~200 words), address the other side's latest points. Reply in the same language as the topic.`;
      const r = await runStep(run, E, p, { label: `${i}/${n}` });
      transcript.push({ name: E.name, role, text: r.text });
    }
  }
  sysMsg(run, 'sys_summary', { name: J.name });
  const s = await runStep(run, J, `Write a neutral, well-structured conclusion of this debate: key points of each side, agreements, disagreements and a recommendation.\nTOPIC: ${topic}\n\n${tTxt()}\n\nReply in the same language as the topic.`, { label: 'summary' });
  run.output = s.text;
}

const MODES = { single: modeSingle, workflow: modeWorkflow, manager: modeManager, debate: modeDebate };

// a project's repo as an agents' working folder (never home / system folders)
function localRepoDir(name) {
  const d = repoDirFor(name); if (!d) return null;
  try { return workspace.assertAgentDir(d); } catch (e) { log(`workspace refused for "${name}": ${e.message}`); return null; }
}
// ---------- workflow JSON export / import ----------
// One document format for both directions: export -> import -> export gives the same workflow. A step keeps every saved
// field (absent = the default, see lib/workflow-engine.js); employees are referenced by id and name (import uses the id
// when it exists in this installation, else the name). The employees list is for reference only: import never creates
// or changes employees.
const WORKFLOW_SCHEMA = 'crewproxy.workflow', WORKFLOW_SCHEMA_VERSION = 2;
function exportChainDoc(ch) {
  const emps = new Map();
  const steps = ch.steps.map(s => {
    const e = state.employees.find(x => x.id === s.employeeId);
    if (e) emps.set(e.id, { id: e.id, name: e.name, type: e.type, ...(e.role ? { role: e.role } : {}), ...(e.model ? { model: e.model } : {}) });
    return { employeeId: s.employeeId, employeeName: e ? e.name : null, instruction: String(s.instruction || ''),
      ...(s.useClientTools ? { useClientTools: true } : {}), ...wf.cleanStepOptions(s) };
  });
  const cp = wf.cleanContextPolicy(ch.contextPolicy); // optional; a workflow without one exports exactly as before
  return { schema: WORKFLOW_SCHEMA, schemaVersion: WORKFLOW_SCHEMA_VERSION, name: ch.name, exportedAt: new Date().toISOString(), ...(cp ? { contextPolicy: cp } : {}), steps, employees: [...emps.values()] };
}
const STEP_KEYS = new Set(['employeeId', 'employeeName', 'employee', 'instruction', 'useClientTools', ...wf.STEP_OPTION_KEYS]);
function importChainDoc(b) {
  if (!b || typeof b !== 'object' || Array.isArray(b)) throw httpErr(400, 'The JSON must be an object with "name" and "steps"');
  if (b.schema !== undefined && b.schema !== WORKFLOW_SCHEMA) throw httpErr(400, `Unknown "schema": ${JSON.stringify(b.schema)} (expected "${WORKFLOW_SCHEMA}")`);
  if (b.schemaVersion !== undefined && !(Number.isInteger(b.schemaVersion) && b.schemaVersion >= 1 && b.schemaVersion <= WORKFLOW_SCHEMA_VERSION))
    throw httpErr(400, `Unsupported "schemaVersion": ${JSON.stringify(b.schemaVersion)} (this CrewProxy reads 1 to ${WORKFLOW_SCHEMA_VERSION})`);
  const name = String(b.name || '').trim(); if (!name) throw httpErr(400, 'JSON needs a "name"');
  if (!Array.isArray(b.steps) || !b.steps.length) throw httpErr(400, 'JSON needs a non-empty "steps" array');
  const missing = [], warnings = [];
  const steps = b.steps.map((s0, i) => {
    const s = s0 && typeof s0 === 'object' ? s0 : {};
    const byId = s.employeeId && state.employees.find(e => e.id === s.employeeId);
    const ref = s.employeeName || s.employee || s.employeeId;
    const emp = byId || findEmp(s.employeeName) || findEmp(s.employee) || findEmp(s.employeeId);
    if (!emp) missing.push(`step ${i + 1}: "${ref ?? ''}"`);
    if (typeof s.instruction !== 'string' && s.instruction !== undefined) warnings.push(`step ${i + 1}: instruction must be text (converted)`);
    const v = wf.validateStepOptions(s);
    for (const w of v.warnings) warnings.push(`step ${i + 1}: ${w}`);
    for (const k of Object.keys(s)) if (!STEP_KEYS.has(k)) warnings.push(`step ${i + 1}: unknown field "${k}" (ignored)`);
    return { employeeId: emp ? emp.id : '', instruction: s.instruction == null ? '' : String(s.instruction), ...(s.useClientTools ? { useClientTools: true } : {}), ...v.options };
  });
  if (missing.length) throw httpErr(400, `Employee not found → ${missing.join(', ')}. Available: ${state.employees.map(e => e.name).join(', ')}`);
  const cpv = wf.validateContextPolicy(b.contextPolicy); for (const w of cpv.warnings) warnings.push(w);
  let ch = state.chains.find(c => c.name.toLowerCase() === name.toLowerCase());
  if (ch) { ch.steps = steps; delete ch.template; } else { ch = { id: uid('chain'), name, steps }; state.chains.push(ch); }
  if (cpv.policy) ch.contextPolicy = cpv.policy; else delete ch.contextPolicy;
  saveState(); broadcast('state', {});
  return { chain: ch, warnings };
}
function startRun(params, source = 'panel') {
  const mode = params.mode;
  if (!MODES[mode]) throw httpErr(400, 'Unknown mode: ' + mode);
  // which project the run belongs to (history, MEMORY.md, repo structure, output folders):
  //   panel -> the project the page shows; it must still be the active one (another tab may have switched)
  //   API callers -> params.project (id or name) if given, else panel: active / continue: Default (see oaiChat)
  const ip = wf.resolveInvocationProject({ source, explicit: params.project, panelProjectId: params.projectId, activeId: projReg.active, defaultId: DEFAULT_PID, findProject: findProj });
  if (ip.error) throw httpErr(ip.error, ip.message);
  const pid = ip.id;
  // validate early so API callers get 400s
  if (mode === 'single' && !findEmp(params.employee)) throw httpErr(404, 'Employee not found');
  if (mode === 'manager' && !findEmp(params.manager)) throw httpErr(404, 'Manager not found');
  if (mode === 'debate' && (!findEmp(params.a) || !findEmp(params.b))) throw httpErr(404, 'Debate employees not found');
  if (mode === 'workflow' && params.chain) {
    const ch = findChain(params.chain); if (!ch) throw httpErr(404, 'Chain not found');
    params.steps = ch.steps; params.title = params.title || ch.name;
  }
  // attached files (/api/extract ids) -> prepended to the input (single: sent to the employee;
  // workflow: part of the original request every step sees). The chat bubble only lists the file names.
  // panel chat (single / workflow): the active chat files ride along with every message
  // /v1/chat/completions (continue): the resolved project's active chat files too, the same way
  const projFiles = source === 'panel' || source === 'continue' ? proj(pid).sessionFiles : [];
  const sess = ['single', 'workflow'].includes(mode) && !params.resume && !params.noContext ? projFiles : []; // a resumed workflow already has them in its input
  const att = attachBlock(params.attachments, sess);
  if (params.attachments && params.attachments.length && att.files.length === sess.length) throw httpErr(410, 'Attached file expired — please attach it again');
  if (att.files.length && !['single', 'workflow'].includes(mode)) throw httpErr(400, 'Files can be attached in Single and Workflow modes');
  // manager mode (panel + continue): the files go in front of the manager's goal
  const rawGoal = params.goal;
  const mAtt = mode === 'manager' ? attachBlock([], projFiles) : { files: [], text: '' };
  if (mAtt.files.length) params.goal = mAtt.text + 'GOAL:\n' + (params.goal || '');
  const attNote = [...att.files, ...mAtt.files].map(f => `Attached: ${f.name} (${f.size >= 1048576 ? (f.size / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(f.size / 1024)) + ' KB'})`).join('\n');
  const title = params.title || params.input || (att.files[0] && att.files[0].name) || rawGoal || params.topic || mode;
  const run = newRun({ mode, title, source, useMemory: params.useMemory, projectId: pid });
  if (params.resume) run.continuationOf = params.resume.rootRunId || params.resume.runId || null;
  if (params.auxiliary) run.auxiliary = true;
  // repo structure: the active project's own repo + any project named in the request -> every step's prompt
  const reqText = String(params.request || params.userMessage || params.input || rawGoal || params.topic || '');
  // noContext (auxiliary requests): no repo structure, no target workspace, no chat files
  const sNames = params.noContext ? [] : [...new Set([...workspaceRepoNames(run.projectId), ...(Array.isArray(params.projectNames) ? params.projectNames : projectNames(reqText))])];
  const sRefresh = params.refreshStructure ?? REFRESH_STRUCT_RE.test(reqText);
  // target workspace (where the files live), resolved independently of the run's project id: the panel project's own
  // repo, then a project named in the request. None (or files on the editor's machine) -> the project's agent folder.
  run.workspace = params.resume ? params.resume.workspace
    : wf.resolveWorkspace({ candidates: sNames, repoDirFor: localRepoDir, clientTools: !!params.clientTools });
  Object.defineProperty(run, 'structure', { value: '', enumerable: false, writable: true });
  Object.defineProperty(run, 'structureNames', { value: [], enumerable: false, writable: true });
  const userText = [params.input || rawGoal || params.topic || '', attNote].filter(Boolean).join('\n\n');
  params.userMessage = params.input || '';
  // workflow: the files are delivered per step (step option "attachments"), not inside the input every step gets;
  // a resumed workflow keeps the snapshot it started with. Single: prepended to the input, as before.
  if (mode === 'workflow') params.attachedFiles = params.resume ? (params.resume.attachedFiles || []) : att.files.map(({ name, text, size, chars, truncated, source }) => ({ name, text, size, chars, truncated,
    ...(source === 'external' ? { completeness: externalFileInfo({ text, truncated }).completeness } : {}) }));
  else if (att.files.length) params.input = att.text + (params.input ? `USER MESSAGE:\n${params.input}` : 'USER MESSAGE: (none — work with the attached file(s) above)');
  if (mode === 'workflow' && !params.input && att.files.length) params.input = 'USER MESSAGE: (none — work with the attached file(s))';
  // attached pictures (active chat files) are shown in the user's bubble
  const userImages = sess.filter(f => f.kind === 'image' && f.url).map(f => f.url);
  if (!params.resume && (userText || userImages.length)) { const m = addMsg(run, { kind: 'user', text: String(userText), mode, ...(userImages.length ? { images: userImages } : {}) }); endMsg(run, m); }
  // external context: the policy and every document's freshness / completeness are kept on the run (history) and
  // anything that is not fresh and complete is named in the run - never silent
  if (params.contextInfo && !params.resume) {
    run.externalContext = params.contextInfo;
    const at = (x) => String(x || '').slice(0, 16).replace('T', ' ');
    for (const d of params.contextInfo.documents || []) {
      if (d.refreshed) sysMsg(run, 'sys_ctx_refreshed', { name: d.name });
      if (d.freshness === 'unavailable') sysMsg(run, 'sys_ctx_unavailable', { name: d.name, error: d.error || '' });
      else if (d.freshness === 'stale') sysMsg(run, 'sys_ctx_stale', { name: d.name, at: at(d.fetchedAt) });
      if (d.freshness !== 'unavailable' && d.completeness === 'incomplete') sysMsg(run, 'sys_ctx_incomplete', { name: d.name, detail: d.detail || '' });
      else if (d.freshness !== 'unavailable' && d.completeness === 'unknown') sysMsg(run, 'sys_ctx_unknown', { name: d.name });
    }
  }
  // never silent: a file stored cut (over ATTACH_MAX_CHARS when it was attached) is named in the run
  if (!params.resume) for (const f of [...att.files, ...mAtt.files].filter(x => x.truncated)) sysMsg(run, 'sys_att_truncated', { name: f.name, kept: ATTACH_MAX_CHARS, chars: f.chars });
  if (!params.resume && !params.noContext) for (const f of (['single', 'workflow', 'manager'].includes(mode) ? projFiles : []).filter(x => !fileInfo(x).available)) sysMsg(run, 'sys_att_unavailable', { name: f.name });
  const prep = sNames.length ? structureContext(sNames, run.projectId, sRefresh).then((sItems) => {
    run.structure = sItems.filter(x => x.text).map(x => x.text).join(''); run.structureNames = sItems.filter(x => x.text).map(x => x.name);
    for (const it of sItems) sysMsg(run, 'sys_struct_' + it.status, { name: it.name, files: it.files || 0, root: it.root || '', at: String(it.at || '').slice(0, 16).replace('T', ' '), error: it.error || '',
      added: it.diff ? it.diff.added : 0, changed: it.diff ? it.diff.changed : 0, removed: it.diff ? it.diff.removed : 0 });
  }) : Promise.resolve();
  const done = prep.then(() => MODES[mode](run, params)).then(() => finishRun(run), (e) => finishRun(run, e)).then(() => run);
  return { run, done };
}

// ---------- memory summary ----------
// language of a text: Persian when Arabic-script letters dominate the Latin ones, else English
const langOf = (t) => { const s = String(t || ''); const fa = (s.match(/[\u0600-\u06FF]/g) || []).length, en = (s.match(/[A-Za-z]/g) || []).length; return fa > en ? 'fa' : 'en'; };
async function summarize(text, request) {
  const lang = langOf(request || text) === 'fa' ? 'Persian (Farsi)' : 'English'; // the language of the run's request, not the UI language
  const prompt = `Summarize the following team run in EXACTLY 5 short lines in ${lang}. Lines 1-4: what was asked, what was done, the key result/decisions. Line 5 must start with "${lang.startsWith('P') ? 'قدم بعدی:' : 'Next step:'}". No intro, no markdown headings.\n\n"""\n${text.slice(0, 12000)}\n"""`;
  // the configured summarizer only; none configured (or it fails) -> the first lines of the run, no model call
  const s = state.settings.summarizer || {};
  for (const cand of s.type ? [s] : []) {
    const conn = CONNECTORS[cand.type]; if (!conn) continue;
    try {
      let model = cand.model;
      if (cand.type === 'ollama' && !model) { const ms = await conn.listModels({ settings: state.settings }); model = ms[0] && ms[0].value; if (!model) continue; }
      const r = await conn.run({ prompt, model, cwd: WORKDIR, settings: state.settings, bins: state.settings.bins, outputDir: OUTPUT_DIR, onDelta: () => {}, timeoutMs: 3 * 60 * 1000 });
      const lines = r.text.split('\n').map(l => l.trim()).filter(Boolean);
      if (lines.length) return { text: lines.slice(0, 5).join('\n'), by: `${cand.type}${model ? ':' + model : ''}` };
    } catch (e) { log(`summarizer ${cand.type} failed: ${e.message}`); }
  }
  const lines = text.split('\n').map(l => l.trim()).filter(Boolean);
  return { text: lines.slice(0, 5).join('\n').slice(0, 800), by: 'fallback' };
}
async function commitMemory(run, { messages } = {}) {
  if (!run) throw httpErr(404, 'No run');
  const transcript = (messages || run.messages).filter(m => m.kind !== 'system').map(m => `[${m.name || 'user'}]: ${m.text}`).join('\n\n');
  if (!transcript.trim()) throw httpErr(400, 'Run is empty');
  broadcast('memory.busy', { runId: run.id, projectId: run.projectId });
  const sum = await summarize(`Title: ${run.title}\nMode: ${run.mode}\n\n${transcript}`, (run.messages.find(m => m.kind === 'user') || {}).text || run.title);
  const stamp = new Date().toLocaleString('sv-SE', { hour12: false }).slice(0, 16);
  const entry = `\n### ${stamp} — ${run.title.replace(/\n/g, ' ').slice(0, 80)} (${run.mode})\n${sum.text}\n`;
  fs.appendFileSync(proj(run.projectId).paths.memory, entry, 'utf8');
  run.memorized = true; saveHistory();
  broadcast('memory.updated', { runId: run.id, projectId: run.projectId || DEFAULT_PID, entry, by: sum.by });
  postWebhook({ event: 'memory.updated', runId: run.id, title: run.title, summary: sum.text, summarizer: sum.by, entry });
  return { entry, by: sum.by };
}

// ---------- OpenAI-compatible API (Continue / VS Code) ----------
// Older Continue configs send the previous id "my-ai-team-manager": every model that isn't "chain:<name>"
// goes to the manager, so it keeps working without being listed in /v1/models.
const OAI_MODEL = 'crew-proxy-manager';
function partText(c) {
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map(p => p && (p.type === 'image_url' ? '[image]' : p.text || '')).filter(Boolean).join('\n');
  return c && c.text ? String(c.text) : '';
}
// Manager for Continue manager mode: Settings -> Continue manager, else CONTINUE_MANAGER in .env (id or name).
// Nobody is picked by role, type or position: without one, manager mode answers with a clear configuration error.
function continueManager() { return findEmp(state.settings.continueManager) || findEmp(ENV.CONTINUE_MANAGER) || null; }
// delegation rules: Settings -> manager rules; empty = choose by the roles listed in TEAM (no employee or provider named)
const DEFAULT_MANAGER_RULES = '- Delegate each task to the employee whose role (see TEAM) fits it best.\n' +
  '- The "final" answer goes straight back to a developer in VS Code: make it complete and ready to use (code blocks where relevant), in the user\'s language.';
const managerRules = () => String(state.settings.managerRules || '').trim() || DEFAULT_MANAGER_RULES;
const managerMaxSteps = () => Math.max(1, Math.min(20, Number(state.settings.managerMaxSteps) || 6));
// Continue may send several rounds: tool results arrive as role "tool" or - with system-message tools
// (e.g. MCP servers such as Notion) - as role "user" right after an assistant tool call.
// Classify every user/tool message so the user's real request is never mistaken for a tool result.
const TOOL_CALL_TEXT_RE = /```tool\b|<tool_call>|<tool_use>|<function_calls>|"tool_calls"\s*:/i;
const COMPACTED_REQUEST = 'Continue the task described in the conversation context above (the editor compacted the earlier messages; there is no new user message).';
const TOOL_RESULT_TEXT_RE = /^\s*(<tool_result|<function_results|tool (output|result)s?\b|Tool output for\b|Result of tool\b)/i;
function analyzeConversation(messages) {
  const msgs = (Array.isArray(messages) ? messages : []).filter(Boolean);
  const items = [];
  msgs.forEach((m, i) => {
    const text = partText(m.content);
    if (m.role === 'tool') items.push({ kind: 'tool', i, id: m.tool_call_id || '', text });
    else if (m.role === 'user') {
      const prev = msgs[i - 1];
      const afterCall = prev && prev.role === 'assistant' && ((Array.isArray(prev.tool_calls) && prev.tool_calls.length) || TOOL_CALL_TEXT_RE.test(partText(prev.content)));
      items.push({ kind: afterCall || TOOL_RESULT_TEXT_RE.test(text) ? 'tool' : 'user', i, text });
    } else if (m.role === 'assistant') items.push({ kind: 'assistant', i, text });
  });
  const users = items.filter(x => x.kind === 'user');
  // no user turn (e.g. Continue auto-compacted the chat into system / assistant summaries): continue from that
  // context instead of failing; only a request with no usable message at all is a 400
  const noUser = !users.length;
  if (noUser && !msgs.some(m => (m.role === 'system' || m.role === 'assistant') && partText(m.content).trim()))
    throw httpErr(400, 'messages must contain a user message');
  const current = noUser ? { kind: 'user', i: msgs.length, text: COMPACTED_REQUEST } : users[users.length - 1];
  const lastItem = items[items.length - 1];
  return {
    current: current.text,                                   // the user's real (latest) request
    earlierUsers: users.slice(0, -1).map(x => x.text),       // previous requests in this chat
    tools: items.filter(x => x.kind === 'tool'),             // every tool result (role tool + tool-results-as-user)
    toolsThisTurn: items.filter(x => x.kind === 'tool' && x.i > current.i),
    assistants: items.filter(x => x.kind === 'assistant' && x.text.trim()),
    endsWithToolResult: !!lastItem && lastItem.kind === 'tool' && lastItem.i === msgs.length - 1,
    noUser,
  };
}
function lastUserText(messages) { return analyzeConversation(messages).current; }
// "/chain:<name> rest..." -> { chain, rest }. Longest saved chain name wins; "_" counts as a space.
function parseChainCommand(text) {
  const m = String(text).match(/^\s*\/chain:/i); if (!m) return null;
  const s = String(text).slice(m[0].length);
  const norm = (x) => x.toLowerCase().replace(/_/g, ' ');
  const ns = norm(s);
  for (const c of [...state.chains].sort((a, b) => b.name.length - a.name.length)) {
    const n = norm(c.name);
    if (ns.startsWith(n) && (ns.length === n.length || /\s/.test(ns[n.length]))) return { chain: c, rest: s.slice(n.length).trim() };
  }
  const want = s.split(/\s/)[0].replace(/_/g, ' ');
  throw httpErr(404, `Chain not found: "${want}". Available: ${state.chains.map(c => c.name).join(', ') || '(none)'}`);
}
function continueGoal(messages, overrideLast) {
  const msgs = Array.isArray(messages) ? messages : [];
  const c = analyzeConversation(msgs);
  const last = overrideLast !== undefined ? overrideLast : c.current;
  const clip = (t, n) => (t.length > n ? t.slice(0, n) + `\n…[truncated ${t.length - n} chars]` : t);
  const budget = (arr, total) => { const out = []; let used = 0; for (const x of [...arr].reverse()) { if (used + x.length > total) break; out.unshift(x); used += x.length; } return out; };
  const sys = msgs.filter(m => m && m.role === 'system').map(m => partText(m.content)).filter(Boolean).join('\n\n');
  let ctx = '';
  // the editor's system prompt (rules / restrictions) and the chat's first request are never truncated
  if (sys) ctx += `CONTEXT FROM THE EDITOR (system prompt):\n${sys}\n\n`;
  const firstReq = c.earlierUsers.length ? [`(1, original request) ${c.earlierUsers[0]}`] : [];
  const earlier = [...firstReq, ...budget(c.earlierUsers.slice(1).map((t, i) => `(${i + 2}) ${clip(t, 4000)}`), 12000)];
  if (earlier.length) ctx += `EARLIER USER MESSAGES IN THIS CHAT:\n${earlier.join('\n\n')}\n\n`;
  const asst = budget(c.assistants.slice(-4).map(x => clip(x.text, 2500)), 8000);
  if (asst.length) ctx += `RECENT ASSISTANT REPLIES:\n${asst.join('\n\n---\n\n')}\n\n`;
  const tools = budget(c.tools.map(x => `[tool result${x.id ? ' ' + x.id : ''}${x.i > -1 && c.toolsThisTurn.includes(x) ? ' — current turn' : ''}]:\n${clip(x.text, 8000)}`), 24000);
  if (tools.length) ctx += `TOOL RESULTS (e.g. MCP / Notion / file reads):\n${tools.join('\n\n')}\n\n`;
  // The user's request goes LAST and is never truncated.
  return { last, goal: `${ctx}USER REQUEST (the task to accomplish; may include code/files attached by the editor):\n${last}` };
}
// ----- Agent mode (Continue sends "tools") -----
// The team (chain or manager) does the thinking; then Claude Code (subscription CLI, its own tools disabled)
// turns the team's result into OpenAI-style tool_calls via a strict JSON schema. Continue executes them on its side.
// Team output is cached per user turn so the follow-up requests that only carry tool results don't re-run the team.
const teamCache = new Map(); // sha1(last user text) -> { text, at }
const turnKey = (t) => crypto.createHash('sha1').update(String(t)).digest('hex');
function cacheTeam(key, text) {
  teamCache.set(key, { text, at: Date.now(), rounds: 0 });
  for (const [k, v] of teamCache) if (teamCache.size > 50 || Date.now() - v.at > 3 * 3600e3) teamCache.delete(k);
}
const AGENT_SCHEMA = JSON.stringify({ type: 'object', required: ['content', 'tool_calls'], properties: {
  content: { type: 'string' },
  tool_calls: { type: 'array', items: { type: 'object', required: ['name', 'arguments'], properties: { name: { type: 'string' }, arguments: { type: 'object' } } } } } });
function agentTranscript(messages) {
  const msgs = (Array.isArray(messages) ? messages : []).filter(m => m && m.role !== 'system');
  const out = msgs.map(m => {
    const txt = partText(m.content);
    if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length)
      return `[assistant called tools]:\n${m.tool_calls.map(tc => `- ${tc.function && tc.function.name}(${tc.function && tc.function.arguments}) id=${tc.id}`).join('\n')}${txt ? '\n' + txt : ''}`;
    if (m.role === 'tool') return `[tool result for ${m.tool_call_id || '?'}]:\n${txt}`;
    return `[${m.role}]:\n${txt}`;
  }).join('\n\n');
  return out.slice(-45000);
}
function agentPrompt({ messages, tools, teamText }) {
  const sys = (Array.isArray(messages) ? messages : []).filter(m => m && m.role === 'system').map(m => partText(m.content)).join('\n\n'); // never truncated (rules)
  const toolDefs = tools.map(t => t && t.function ? { name: t.function.name, description: t.function.description || '', parameters: t.function.parameters || {} } : null).filter(Boolean);
  const prompt = `You are the TOOL-CALLING EXECUTOR for an AI team connected to the Continue extension in VS Code (the user's machine may be Windows).
The team has already analysed the request and produced the final solution (below). Your job is to apply it in the user's editor by emitting tool calls, using ONLY the tools listed. The editor executes them and sends back results.

Rules:
- Reply with JSON: {"content": "<short note for the user>", "tool_calls": [{"name": "<tool name>", "arguments": {...}}]}.
- Use exact tool names and argument names from the tool schemas. Use file paths exactly as they appear in the conversation/context (keep Windows paths as given).
- To change an existing file you have not seen, read it first if a read tool exists; prefer the editing tool the schemas provide (e.g. edit/replace tools) over rewriting whole files when possible.
- Emit only the calls needed for the NEXT step (several independent calls are fine). Look at earlier tool results in the conversation: do not repeat work that already succeeded; fix failures.
- When everything is applied (or no file change is needed), return "tool_calls": [] and put the final answer/summary in "content", in the user's language.

EDITOR SYSTEM PROMPT (excerpt):
${sys || '(none)'}

AVAILABLE TOOLS (JSON schemas):
${JSON.stringify(toolDefs).slice(0, 30000)}

TEAM RESULT (analysis + final code to apply):
${teamText || '(no team result available — work from the conversation)'}

CONVERSATION SO FAR:
${agentTranscript(messages)}`;
  return { prompt, toolDefs };
}
// tool_calls from a JSON answer -> OpenAI shape (unknown tool names dropped)
function toOaiCalls(list, toolDefs) {
  const names = new Set(toolDefs.map(t => t.name));
  return (Array.isArray(list) ? list : []).filter(c => c && names.has(c.name))
    .map(c => ({ id: 'call_' + crypto.randomBytes(9).toString('hex'), type: 'function', function: { name: c.name, arguments: typeof c.arguments === 'string' ? c.arguments : JSON.stringify(c.arguments || {}) } }));
}
// Claude Code (subscription CLI, its own tools disabled) with a strict JSON schema
// Claude Code CLI (its own tools disabled) answering with a strict JSON schema: the tool turn of a Claude-type employee.
// Model: the employee's own, else AGENT_TOOL_MODEL from .env, else the CLI's default.
async function agentToolStep({ messages, tools, teamText, signal, model: forceModel }) {
  const model = forceModel || ENV.AGENT_TOOL_MODEL || '';
  const { prompt, toolDefs } = agentPrompt({ messages, tools, teamText });
  let result = null, structured = null, isError = false;
  const r = await runCli({ bin: state.settings.bins.claude, cwd: isolatedDir(), signal, prompt, // files are on the editor's machine
    args: ['-p', '--output-format', 'json', ...(model ? ['--model', model] : []), '--tools', '', '--no-session-persistence', '--json-schema', AGENT_SCHEMA],
    onJson: (ev) => { if (ev.type === 'result') { structured = ev.structured_output; result = ev.result; isError = !!ev.is_error; } } });
  if (!structured && typeof result === 'string') { try { structured = JSON.parse(result); } catch {} }
  if (isError || !structured) throw new Error((typeof result === 'string' && result) || `tool-calling step failed (exit ${r.code})`);
  const calls = toOaiCalls(structured.tool_calls, toolDefs);
  const dropped = (structured.tool_calls || []).length - calls.length;
  log(`agent step (${model || 'default model'}): ${calls.map(c => c.function.name).join(', ') || 'no tool calls'}${dropped ? ` (dropped ${dropped} unknown)` : ''}`);
  return { content: String(structured.content || ''), tool_calls: calls };
}

// ----- Chain called from Continue WITH tools: the chain's tool step uses the client's tools itself -----
// Steps before it are analysis-only (text); the tool step (the one flagged "useClientTools", default: the last one)
// receives Continue's tools + tool_choice and the conversation; its tool_calls go back to Continue unchanged.
// Follow-up rounds (role "tool" results) go straight to that same step - the chain is NOT re-run.
//   Ollama / OpenAI-compatible (NVIDIA...) -> native /v1/chat/completions with tools (real function calling)
//   Claude Code -> CLI with a strict JSON schema; other CLIs / APIs without function calling -> JSON answer parsed
// If the tool step fails (rate limit, outage, empty / blocked answer) the employee's configured backups take over the
// same turn (see fallbackPlan); without one the error is returned.
const CLIENT_TOOL_RULES = `You are the EXECUTION step of an AI team, connected to the Continue extension in the developer's VS Code.
The project files live on the DEVELOPER'S machine (may be Windows) — NOT on the server you run on. Use ONLY the provided tools to read, search and edit files; the editor executes each call and returns the result in the next message.
- Use exact tool and argument names from the tool schemas and file paths exactly as they appear in the conversation.
- Read a file before editing it if you have not seen it; prefer targeted edit tools over rewriting whole files.
- Emit only the calls needed for the next step (several independent calls at once are fine). Check earlier tool results: never repeat work that already succeeded; fix failures.
- When everything is done (or no change is needed), answer without tool calls with a short summary in the user's language.`;
// tool-step sessions: found by the ids of the tool calls the editor answers, else by conversation + request
// (never by the request text alone - a new or compacted chat must not continue another run)
const toolSessions = wf.createSessionRegistry();
function oaiMessages(messages) {
  return (Array.isArray(messages) ? messages : []).filter(m => m && m.role && m.role !== 'system').map(m => {
    const o = { role: m.role, content: m.content == null ? (m.role === 'assistant' ? null : '') : (typeof m.content === 'string' ? m.content : partText(m.content)) };
    if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) o.tool_calls = m.tool_calls.map(tc => ({ id: tc.id, type: 'function',
      function: { name: tc.function && tc.function.name, arguments: typeof (tc.function && tc.function.arguments) === 'string' ? tc.function.arguments : JSON.stringify((tc.function && tc.function.arguments) || {}) } }));
    if (m.role === 'tool') { o.tool_call_id = m.tool_call_id; if (m.name) o.name = m.name; }
    return o;
  });
}
const toolDefsOf = (tools) => tools.map(t => t && t.function ? { name: t.function.name, description: t.function.description || '', parameters: t.function.parameters || {} } : null).filter(Boolean);
// native function calling: the employee's override (Edit employee -> Tool calling), else what the adapter supports
const toolCapable = (emp) => capOverride(emp, 'native_tool_calling') ?? (emp.type === 'ollama' || (emp.type === 'provider' && !!((resolveProvider(emp.providerId) || {}).caps || {}).tools));
// can take a tool turn at all (natively or through a JSON answer); image generators cannot
const canToolTurn = (emp) => !!emp && textCapable(emp) && !!CONNECTORS[emp.type];
async function nativeToolCall(emp, { messages, tools, tool_choice }, context, signal) {
  const P = emp.type === 'provider' ? resolveProvider(emp.providerId) : null;
  if (emp.type === 'provider' && !P) throw new Error('Provider connection not found');
  const base = P ? P.baseUrl : ollamaBase(state.settings, emp.baseUrl);
  const editorSys = (Array.isArray(messages) ? messages : []).filter(m => m && m.role === 'system').map(m => partText(m.content)).join('\n\n'); // never truncated (rules)
  const sys = [CLIENT_TOOL_RULES, masterPrompt(emp), emp.role ? `Your role in the team: ${emp.role}` : '',
    // head (run header, request) and tail (this step's task) are kept; only the middle of a very long context is trimmed
    context ? `TEAM CONTEXT (analysis from the earlier chain steps — apply it with the tools):\n${context}` : '',
    editorSys ? `EDITOR SYSTEM PROMPT:\n${editorSys}` : ''].filter(Boolean).join('\n\n');
  const bodyObj = { model: emp.model, messages: [{ role: 'system', content: sys }, ...oaiMessages(messages)], tools, ...(tool_choice ? { tool_choice } : {}), stream: false, temperature: 0.2, ...samplingOf(emp) };
  const body = JSON.stringify(bodyObj);
  const once = async (key) => {
    const sig = AbortSignal.any([signal || new AbortController().signal, AbortSignal.timeout(OLLAMA_MAX_MS)]);
    if (P) return adapterOf(P).toolCall({ conn: connOf(P), key, body: bodyObj, signal: sig });
    const r = await postNoTimeout(base + '/chat/completions', body, sig, key ? { Authorization: `Bearer ${key}` } : {});
    const t = await r.text(); if (!r.ok) throw Object.assign(new Error(`HTTP ${r.status}: ${t.slice(0, 300)}`), { status: r.status });
    let j; try { j = JSON.parse(t); } catch { throw new Error('invalid JSON from ' + base); }
    const ch = (j.choices || [])[0] || {}; return { msg: ch.message || {}, finish: ch.finish_reason || '' };
  };
  const { msg, finish } = await withKeys(parseKeys(P ? P.apiKey : empKeys(emp)), () => {}, once, (m) => log(`${emp.name}: ${m}`));
  const names = new Set(toolDefsOf(tools).map(t => t.name));
  const calls = (Array.isArray(msg.tool_calls) ? msg.tool_calls : []).filter(tc => tc && tc.function && names.has(tc.function.name)).map(tc => ({
    id: tc.id || 'call_' + crypto.randomBytes(9).toString('hex'), type: 'function',
    function: { name: tc.function.name, arguments: typeof tc.function.arguments === 'string' ? tc.function.arguments : JSON.stringify(tc.function.arguments || {}) } }));
  const content = typeof msg.content === 'string' ? msg.content : partText(msg.content);
  if (finish === 'content_filter') throw Object.assign(new Error(`${emp.model}: answer blocked by the provider (content_filter)`), { code: 'incomplete' });
  if (!calls.length && !String(content || '').trim()) throw Object.assign(new Error(`${emp.model}: empty answer (no text, no tool calls)`), { code: 'incomplete' });
  return { content: content || '', tool_calls: calls };
}
async function jsonToolCall(emp, ct, context, signal) { // CLIs / APIs without function calling: executor prompt, JSON parsed from the answer
  const { prompt, toolDefs } = agentPrompt({ messages: ct.messages, tools: ct.tools, teamText: context });
  const conn = CONNECTORS[emp.type];
  const r = await conn.run({ prompt: prompt + '\n\nReply with ONLY that JSON object — no prose, no code fences. Do not run commands or touch files on this machine.',
    ...empConn(emp), cwd: isolatedDir(), trustCwd: isolatedTrust(ISOLATED_DIR), signal, onDelta: () => {}, bins: state.settings.bins, settings: state.settings, timeoutMs: CLI_STEP_MS, system: isApiEmp(emp) ? masterPrompt(emp) : undefined });
  const txt = String(r.text || '');
  let j = null; for (let i = txt.indexOf('{'); i >= 0 && !j; i = txt.indexOf('{', i + 1)) { const e = txt.lastIndexOf('}'); try { const x = JSON.parse(txt.slice(i, e + 1)); if (x && ('tool_calls' in x || 'content' in x)) j = x; } catch {} }
  if (!j) throw Object.assign(new Error(`${emp.name}: no JSON tool answer`), { code: 'incomplete' });
  return { content: String(j.content || ''), tool_calls: toOaiCalls(j.tool_calls, toolDefs) };
}
// one tool-step turn (initial or follow-up), shown in the panel; on failure the employee's configured backups
async function clientToolTurn(run, emp, ct, context, opts = {}) {
  const ctx = stepKeyCtx(run, emp), t0 = Date.now();
  try { const r = await keyCtx.run(ctx, () => clientToolTurnInner(run, emp, ct, context, opts)); logKeylessStep(ctx, emp, t0); return r; }
  catch (e) { logKeylessStep(ctx, emp, t0, e); throw e; }
}
async function clientToolTurnInner(run, emp, ct, context, { label = 'client tools', signal } = {}) {
  const m = run ? addMsg(run, { kind: 'agent', employeeId: emp.id, name: emp.name, role: emp.role, type: emp.type, model: emp.model || '', label }) : null;
  { const kc = keyCtx.getStore(); if (kc) kc.msg = m; }
  const show = (r, by) => { if (!m) return; const t = (r.content ? r.content.trim() + '\n\n' : '') + (r.tool_calls.length ? `tool_calls → Continue:\n${r.tool_calls.map(c => `- ${c.function.name}(${c.function.arguments.slice(0, 160)})`).join('\n')}` : '✓ done (no tool calls)') + (by ? `\n\n(via ${by})` : '');
    m.text = t; broadcast('msg.delta', { runId: run.id, msgId: m.id, text: t }); endMsg(run, m); };
  setEmpStatus(emp, 'working');
  try {
    const r = await toolCallWith(emp, ct, context, signal);
    log(`client tools [${emp.name}]: ${r.tool_calls.map(c => c.function.name).join(', ') || 'final answer'}`);
    setEmpStatus(emp, 'done'); show(r); return r;
  } catch (e) {
    setEmpStatus(emp, e.code === 'stopped' ? 'idle' : 'error', e.message);
    if (e.code === 'stopped' || (signal && signal.aborted)) { if (m) endMsg(run, m, { status: 'error', error: 'Stopped', errorKey: 'stopped' }); throw e; }
    // only the backups this employee is configured for (employee -> global -> automatic when enabled); none -> the error
    const kind = fallbackKind(e) || 'incomplete', reason = fallbackReason(e, kind), cands = toolFallbackFor(emp);
    if (!cands.length) {
      reqLog(`[fallback] ${empWho(emp)} tool step failed (${reason}) -> no backup configured`, true);
      if (run) sysMsg(run, 'sys_fallback_none', { from: emp.name });
      if (m) endMsg(run, m, { status: 'error', error: e.message }); throw e;
    }
    let lastErr = e, from = emp;
    for (const next of cands) {
      log(`client tools [${from.name}] failed (${lastErr.message}) → ${next.name}`);
      { const kc = keyCtx.getStore();
        reqLog(`[fallback] ${empWho(from)} -> ${empWho(next)} (tool step) reason: ${fallbackReason(lastErr, fallbackKind(lastErr) || 'incomplete')}${kc && kc.last && kc.last.total ? ` (last key ${keyLabel(kc.last)})` : ''}`, true);
        setEmpKey(from, { fallback: { to: next.name, reason, at: now() } });
        if (m) m.backup = { name: next.name, for: emp.name, from: from.name, reason }; }
      if (run) sysMsg(run, 'sys_fallback_' + (fallbackKind(lastErr) || 'incomplete'), { from: from.name, to: next.name, sec: Math.round(OLLAMA_STALL_MS / 1000), min: Math.round(OLLAMA_MAX_MS / 60000) });
      try { const r = await toolCallWith(next, ct, context, signal); r.by = next.name; show(r, next.name); return r; }
      catch (e2) { if (e2.code === 'stopped' || (signal && signal.aborted)) throw e2; lastErr = e2; from = next; }
    }
    if (run) sysMsg(run, 'sys_fallback_none', { from: from.name });
    if (m) endMsg(run, m, { status: 'error', error: lastErr.message }); throw lastErr;
  }
}
// one tool-calling turn with a given employee: native function calling where the API has it, else the CLI paths
async function toolCallWith(emp, ct, context, signal) {
  if (!canToolTurn(emp)) throw Object.assign(new Error(`${emp.name} cannot take a tool-calling turn (type ${emp.type})`), { code: 'incapable' });
  return toolCapable(emp) ? nativeToolCall(emp, ct, context, signal)
    : emp.type === 'claude' ? agentToolStep({ messages: ct.messages, tools: ct.tools, teamText: context, signal, model: emp.model || undefined })
    : jsonToolCall(emp, ct, context, signal);
}
// backups for a failed tool step: exactly the employee's fallback plan (any type), minus employees that cannot call tools
const toolFallbackFor = (emp) => fallbackPlan(emp).list.filter(canToolTurn);
// the employee that turns a team answer into editor tool calls (Continue + tools without a client-tool workflow):
// Settings -> Tool executor. Not configured -> null (the request fails with a clear message, nobody is picked)
const toolExecutor = () => findEmp(state.settings.toolExecutor) || null;
// tool-call rounds one client-tool step may request: the step's own maxToolRounds, else Settings -> maxToolRounds
const toolRoundLimit = (step) => Math.max(1, Math.min(200, Number(step && step.maxToolRounds) || Number(state.settings.maxToolRounds) || 20));
const SESSION_EXPIRED = 'tool session expired: this conversation\'s workflow is no longer active on the server (restarted, or idle too long), ' +
  'so its tool results cannot be continued reliably. Nothing was re-run. Send your request again to start a new run.';
// One workflow can span several history entries (the first run + one continuation per finished tool step). After a
// follow-up, every entry of it describes the same workflow: shared report/status; once it is over, the first run's
// top-level output and finishedAt are the final answer and time (before, they still showed the tool step's preamble).
function syncWorkflowRuns(sess, { cont, final, error }) {
  const ids = [...new Set([sess.rootRunId, sess.runId].filter(Boolean))];
  const runs = ids.map(id => allRuns().find(r => r.id === id)).filter(Boolean);
  const root = runs[0];
  const status = sess.report ? sess.report.status : null;
  for (const r of runs) { r.report = sess.report; r.workflowStatus = status; }
  if (cont) {
    cont.continuationOf = root ? root.id : sess.runId; cont.workflowStatus = status;
    for (const r of runs) r.continuedIn = [...new Set([...(r.continuedIn || []), cont.id])];
  }
  if (status !== 'awaiting_tools' && root) {
    if (final != null) root.output = final;
    if (error) root.workflowError = error;
    root.finishedAt = (sess.report && sess.report.finishedAt) || now();
    completeWorkflow(root, { error });
  }
}
// the whole workflow is over: run.completed / run.failed and the memory summary, once, on its first run, covering the
// messages and images of every continuation
function completeWorkflow(root, { error } = {}) {
  if (!root || root.completionSent) return;
  const all = [root, ...(root.continuedIn || []).map(id => allRuns().find(r => r.id === id)).filter(Boolean)];
  emitCompletion(root, { status: error ? 'error' : 'done', error: error || undefined, output: root.output, images: all.flatMap(r => r.images || []),
    finishedAt: root.finishedAt, err: !!error, messages: all.flatMap(r => r.messages || []) });
}
// a follow-up tool turn failed (after any configured backups): the step and the workflow end with that error
function failToolStage(sess, reason) {
  if (!sess.report || !['awaiting_tools', 'running'].includes(sess.report.status)) return;
  const st = sess.report.stages.find(x => x.index === sess.index);
  if (st) { st.status = 'error'; st.error = reason; st.finishedAt = now(); }
  sess.report.errors.push({ stage: sess.index + 1, error: reason });
  wf.finishReport(sess.report, { status: 'error', reason });
}
// steps that use the editor's tools: every step flagged useClientTools; none flagged -> the last step (as before)
const isToolStepOf = (steps, i) => (steps.some(s => s && s.useClientTools) ? !!(steps[i] && steps[i].useClientTools) : i === steps.length - 1);

// ----- Live Notion report via n8n -----
// GET <NOTION_PROJECT_URL>?name=<project>  (header auth: .env N8N_AUTOMATION_HEADER / N8N_AUTOMATION_TOKEN). Off unless both are set.
// A failure (no token, 401/403/404, timeout) does not stop a request on its own: the document is reported as unavailable,
// and only a workflow / request that requires fresh or complete context is refused (see contextBlockers).
const NOTION_URL = ENV.NOTION_PROJECT_URL || '';
// Known projects (priority 1). Extend with .env: NOTION_PROJECTS=Name A,name-b,...
const KNOWN_PROJECTS = (ENV.NOTION_PROJECTS || '').split(',').map(x => x.trim()).filter(Boolean);
// Words that are never (part of) a project name: Persian verbs, prepositions, question and generic words.
const NAME_STOP = new Set([
  // prepositions / particles / pronouns
  'را', 'رو', 'در', 'از', 'به', 'با', 'و', 'یا', 'که', 'تا', 'برای', 'روی', 'توی', 'داخل', 'بر', 'اساس', 'طبق', 'این', 'اون', 'آن', 'همین', 'همان', 'من', 'ما', 'خود', 'خودم', 'مون', 'رو،', 'را،',
  // verbs / verb parts
  'بررسی', 'ببین', 'ببینم', 'بخوان', 'بخون', 'بخونی', 'بخوانی', 'بگو', 'بده', 'بنویس', 'بساز', 'بکن', 'کن', 'کنید', 'کنی', 'کنم', 'کند', 'کرد', 'شد', 'شود', 'بشه', 'میشه', 'است', 'هست', 'نیست', 'بود',
  'انجام', 'چک', 'نگاه', 'اضافه', 'اصلاح', 'درست', 'شروع', 'ادامه', 'تحلیل', 'آپدیت', 'به‌روز', 'بروز', 'پیدا', 'بیار', 'بیاور', 'ساخت', 'نوشتن', 'خواندن', 'دریافت', 'بفرست', 'کمک',
  // question words
  'کیست', 'چیست', 'چیه', 'چه', 'کدام', 'کدوم', 'کجاست', 'کجا', 'چطور', 'چند', 'آیا',
  // generic nouns
  'وضعیت', 'گزارش', 'ریپورت', 'صفحه', 'تسک', 'تسک‌ها', 'تسکها', 'کار', 'کارها', 'فایل', 'کد', 'جدید', 'فعلی', 'قبلی', 'بعدی', 'اصلی', 'پروژه', 'پروژه‌ی', 'پروژهٔ', 'پروژه‌ها', 'نوشن', 'نوشِن',
  // English
  'notion', 'mcp', 'project', 'projects', 'page', 'report', 'status', 'for', 'in', 'on', 'of', 'with', 'and', 'or', 'the', 'a', 'an', 'my', 'our', 'this', 'that', 'from', 'to', 'is', 'what', 'which',
  'check', 'read', 'review', 'see', 'show', 'get', 'update', 'fix', 'build', 'create', 'please', 'tasks', 'task', 'file', 'code', 'new', 'current',
]);
const normName = wf.projectKey; // one key per project: case, '-', '_' and extra spaces do not matter
const pk = wf.projectKey;
const escRe = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// whole verb forms only (so names like «کنکور» or «میلاد» are not rejected): بکن، ببین، بخونی، میخوام، میشه، نمی‌کنم...
const isVerbish = (w) => /^(ن?می[‌]?|ن?ب)?(کن|بین|خون|خوان|نویس|ساز|گو|ده|فرست)(م|ی|د|یم|ید|ند|ین)?$/.test(w) || /^ن?می[‌]?(خوا|خا|شه|شود|کن|تون|توان|گ|ده|بین|رس|دون|دان)\S*$/.test(w);
// Clean a candidate; return '' if it contains a generic word / verb or is not a plausible name.
function cleanProjectName(raw) {
  const n = String(raw || '').replace(/[«»"“”`'()[\]{}<>]/g, ' ').replace(/[.,،؛:!?؟]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (n.length < 2 || n.length > 60 || /^\d+$/.test(n)) return '';
  for (const w of n.split(' ')) { const lw = w.toLowerCase(); if (NAME_STOP.has(lw) || isVerbish(lw)) return ''; }
  return n;
}
// Paths attached by Continue (C:\...\performance-investigator\src\x.tsx, /home/.../ai-team/...) as plain words.
function pathWords(text) {
  const paths = String(text || '').match(/[A-Za-z]:\\[^\s"'`<>|]+|(?:~|\.{1,2})?\/[\w.\-~]+(?:\/[\w.\-~]+)+/g) || [];
  return paths.map(p => p.split(/[\\/]/).join(' ')).join(' ');
}
// msgsOrText: Continue messages array (request + attached paths) or a plain string.
function projectNames(msgsOrText) {
  let request, everything;
  if (Array.isArray(msgsOrText)) {
    request = analyzeConversation(msgsOrText).current;
    everything = msgsOrText.filter(Boolean).map(m => partText(m.content)).join('\n');
  } else { request = String(msgsOrText || ''); everything = request; }
  // 1) known projects in the request text or in any attached file path (dash/underscore = space)
  const hay = ` ${normName(request)} ${normName(pathWords(everything))} `;
  const known = knownProjects().filter(k => new RegExp(`(?<![\\p{L}\\p{N}])${escRe(normName(k))}(?![\\p{L}\\p{N}])`, 'iu').test(hay));
  if (known.length) return known.slice(0, 3);
  // 2) only the phrase right after "پروژه" / "project" (never after "Notion")
  const out = [];
  // an alias spelling of a configured project ("example-project" for "Example Project") resolves to that project's name
  const canon = (c) => knownProjects().find(k => pk(k) === pk(c)) || projReg.list.find(p => pk(p.name) === pk(c))?.name || c;
  const add = (n) => { const c0 = cleanProjectName(n), c = c0 && canon(c0); if (c && !out.some(o => pk(o) === pk(c))) out.push(c); };
  const KW = '(?:پروژه(?:‌ی|ی|ٔ|‌ٔ)?|project)';
  // quoted: پروژه «X» / project "X"
  for (const m of request.matchAll(new RegExp(KW + '\\s*[:：]?\\s*(?:«([^»\\n]{2,60})»|"([^"\\n]{2,60})"|“([^”\\n]{2,60})”|`([^`\\n]{2,60})`)', 'gi'))) add(m[1] || m[2] || m[3] || m[4]);
  // unquoted: words until a stop-word / verb / punctuation / script change (max 4 words)
  const isLatin = (w) => /^[A-Za-z0-9]/.test(w);
  for (const m of request.matchAll(new RegExp(KW + '\\s*[:：]?\\s+(?=([^\\n«»"“”`]{1,80}))', 'gi'))) {
    const words = [];
    for (const raw of m[1].split(/\s+/)) {
      const w = raw.replace(/^[.,،؛:!?؟()]+|[.,،؛:!?؟()]+$/g, '');
      const lw = w.toLowerCase();
      if (!w || NAME_STOP.has(lw) || isVerbish(lw) || (words.length && isLatin(w) !== isLatin(words[0]))) break;
      words.push(w);
      if (/[.,،؛:!?؟]$/.test(raw) || words.length === 4) break;
    }
    if (words.length) add(words.join(' '));
  }
  return out.slice(0, 3);
}
const notionCache = new Map(); // name(lower) -> { doc, at } - a short reuse window for Continue's agent rounds
// Everything the source returns besides the text is kept as the document's metadata (ids, properties, tasks,
// truncation flags...), so canonical ids reach every step unchanged. Only an oversized value is left out - and named.
const META_MAX_CHARS = 60000;
function docMeta(j) {
  const meta = {}, omitted = [];
  for (const [k, v] of Object.entries(j || {})) { if (k !== 'report') meta[k] = v; }
  let size = JSON.stringify(meta).length;
  for (const k of Object.keys(meta).sort((a, b) => JSON.stringify(meta[b]).length - JSON.stringify(meta[a]).length)) {
    if (size <= META_MAX_CHARS) break;
    const n = JSON.stringify(meta[k]).length; delete meta[k]; size -= n; omitted.push(`${k} (${n} chars)`);
  }
  if (omitted.length) meta.metadataOmitted = omitted;
  return meta;
}
const NOTION_FETCH_MS = (Number(ENV.NOTION_FETCH_TIMEOUT_SEC) || 20) * 1000;
const NOTION_MAX_PAGES = Math.max(1, Math.min(200, Number(ENV.NOTION_MAX_PAGES) || 50));
const nextCursorOf = (j) => { const pg = (j && j.pagination) || {}; return String(pg.nextCursor || pg.next_cursor || (j && (j.nextCursor || j.next_cursor)) || ''); };
// GET <NOTION_PROJECT_URL>?name=<project>[&cursor=<nextCursor>] -> { report, meta, completeness, error? }
//   completeness comes from the source's own flags (wf.sourceCompleteness). When it reports more pages and a cursor,
//   the next pages are requested with ?cursor= and appended; a source that ignores the cursor (returns the same page
//   again) or fails part-way leaves the document marked incomplete, with the reason in meta.paginationNote.
async function fetchNotionReport(name, { force = false } = {}) {
  const key = pk(name); const hit = notionCache.get(key);
  if (!force && hit && Date.now() - hit.at < 2 * 60 * 1000) return hit.doc;
  if (!ENV.N8N_AUTOMATION_TOKEN || !NOTION_URL) return { report: null, error: 'Notion (n8n) is not configured' };
  const H = { [ENV.N8N_AUTOMATION_HEADER || 'Authorization']: ENV.N8N_AUTOMATION_TOKEN, Accept: 'application/json' };
  const get = async (cursor) => {
    const u = new URL(NOTION_URL); u.searchParams.set('name', name); if (cursor) u.searchParams.set('cursor', cursor);
    const r = await fetch(u, { headers: H, signal: AbortSignal.timeout(NOTION_FETCH_MS) });
    if (!r.ok) throw Object.assign(new Error(`HTTP ${r.status}`), { status: r.status });
    return r.json().catch(() => ({}));
  };
  let doc;
  try {
    let j = await get('');
    const first = typeof j.report === 'string' && j.report.trim() ? j.report.trim() : null;
    if (!first) doc = { report: null, notFound: true, error: 'the source returned no report for this name' };
    else {
      const parts = [first], seenKeys = new Set([wf.docKey(first)]), seenCursors = new Set(); let note = '', last = j;
      while (wf.sourceCompleteness(docMeta(last)) === 'incomplete' && nextCursorOf(last) && parts.length < NOTION_MAX_PAGES) {
        const c = nextCursorOf(last);
        if (seenCursors.has(c)) { note = 'the source returned the same cursor twice; pagination stopped'; break; }
        seenCursors.add(c);
        let k; try { k = await get(c); } catch (e) { note = `page ${parts.length + 1} could not be fetched (${e.name === 'TimeoutError' ? 'timeout' : e.message})`; break; }
        const more = typeof k.report === 'string' ? k.report.trim() : '';
        if (!more || seenKeys.has(wf.docKey(more))) { note = 'the source does not support the cursor parameter (it returned the first page again), so only the first page is available'; break; }
        seenKeys.add(wf.docKey(more)); parts.push(more); last = k;
      }
      if (parts.length >= NOTION_MAX_PAGES && wf.sourceCompleteness(docMeta(last)) === 'incomplete' && !note) note = `stopped after ${NOTION_MAX_PAGES} pages (NOTION_MAX_PAGES)`;
      // the first page's metadata (ids, title, properties) with the LAST page's truncation / pagination state
      const meta = { ...docMeta(j), ...(parts.length > 1 ? { truncated: last.truncated, pagination: last.pagination, pagesFetched: parts.length } : {}), ...(note ? { paginationNote: note } : {}) };
      if (parts.length > 1 && last.truncated === undefined) delete meta.truncated;
      doc = { report: parts.join('\n\n'), meta, completeness: wf.sourceCompleteness(meta) };
    }
  } catch (e) { doc = { report: null, ...(e.status === 404 ? { notFound: true } : {}), error: e.name === 'TimeoutError' ? `timeout after ${NOTION_FETCH_MS / 1000} s` : e.message }; }
  log(`notion "${name}": ${doc.report ? `${doc.report.length} chars, ${doc.completeness}${doc.meta.paginationNote ? ' (' + doc.meta.paginationNote + ')' : ''}` : doc.error}`);
  notionCache.set(key, { doc, at: Date.now() });
  return doc;
}
// ----- Per-project Notion cache (local cache first) -----
// A project's Notion report is cached in TWO places that are always written together:
//   panel storage  data/notion-cache/<slug>.json
//   project repo   docs/notion_cache.json  ({ projects: { "<Name>": {...} } }; the employees' workspace, ~/crew-proxy)
//                  + <dir>/docs/notion_cache.json for repos mapped in .env: NOTION_REPO_DIRS=Name=/path;Other=/path2
// With a cache, Notion is NOT queried. "Sync Notion" / "Update Notion" re-fetches and overwrites both copies.
// First time (no cache): fetched once, used for that request, summarized, and saved only after the user confirms
// ("Save Notion cache" in the next message, or the Save button in the panel).
const NOTION_CACHE_DIR = path.join(DATA_DIR, 'notion-cache');
// NOTION_SELF_CACHE_FILE (optional) moves this panel's own copy, e.g. so an isolated instance or a test never touches the real one
const REPO_NOTION_FILE = ENV.NOTION_SELF_CACHE_FILE ? path.resolve(expandHome(ENV.NOTION_SELF_CACHE_FILE)) : path.join(ROOT, 'docs', 'notion_cache.json');
// project -> repo path: NOTION_REPO_DIRS in .env (editable in Settings) - "Name=/abs/path;Other=/path2".
// Built-in: SELF_REPO ("crew-proxy", or "ai-team" on older installs) = this panel's own folder. A name without a mapping that matches ~/<name>/ (a git or
// package repo in the home folder) is used too.
const parseRepoDirs = (v) => String(v || '').split(/[;\n]/).map(x => x.split('=')).filter(x => x.length >= 2 && x[0].trim())
  .map(([n, ...d]) => [n.trim(), d.join('=').trim().replace(/^~(?=\/|$)/, os.homedir())]).filter(([, d]) => d);
const repoDirsList = () => parseRepoDirs(ENV.NOTION_REPO_DIRS);
const NOTION_REPO_DIRS = { filter: (f) => repoDirsList().map(([n, d]) => [pk(n), d]).filter(f) }; // legacy shape used below
function repoDirFor(name) {
  const k = pk(name); if (!k) return null;
  const local = (d) => { try { return structure.assertLocalDir(d); } catch (e) { log(`repo path refused for "${name}": ${e.message}`); return null; } };
  const ws = projReg.list.find(p => p.repo && pk(p.name) === k); if (ws) return local(ws.repo);
  const m = repoDirsList().find(([n]) => pk(n) === k); if (m) return local(m[1]);
  if (k === pk(SELF_REPO) || ['crew proxy', 'crewproxy', 'ai team'].includes(k)) return ROOT;
  const guess = path.join(os.homedir(), String(name).trim());
  try { if (path.dirname(guess) === os.homedir() && !structure.IGNORE_DIRS.has(path.basename(guess)) && fs.lstatSync(guess).isDirectory()
    && ['.git', 'package.json', 'pyproject.toml', 'go.mod', 'Cargo.toml'].some(f => fs.existsSync(path.join(guess, f)))) return local(guess); } catch {}
  return null;
}
function repoErr(name) { const m = repoDirsList().find(([n]) => pk(n) === pk(name)); if (!m) return ''; try { structure.assertLocalDir(m[1]); return ''; } catch (e) { return e.message; } }
const workspaceRepoNames = (pid) => { const p = projReg.list.find(x => x.id === pid); return p && p.repo ? [p.name] : []; };
const knownProjects = () => [...new Set([...KNOWN_PROJECTS, ...repoDirsList().map(([n]) => n), ...projReg.list.filter(p => p.repo).map(p => p.name)])];
const SYNC_NOTION_RE = /\b(?:sync|update|refresh)\s+notion\b|(?:همگام[\s‌]*سازی|به[\s‌]*روز[\s‌]*رسانی|آپدیت|بروزرسانی)\s*(?:ی\s*)?(?:کش\s*)?(?:نوشن|notion)/i;
const SAVE_NOTION_RE = /\bsave\s+(?:the\s+)?notion\s+cache\b|ذخیره(?:\s*ی)?\s*(?:کش|کَش)\s*(?:نوشن|notion)|(?:کش|کَش)\s*(?:نوشن|notion)\s*(?:را|رو)?\s*ذخیره/i;
const notionSlug = (n) => String(n).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'project';
const notionPending = new Map(); // name(lower) -> { name, report, fetchedAt } - fetched, waiting for the user's OK
// internal caches stay out of target repos: the copies in mapped repos are written only with REPO_CACHE_COPIES=1
// (REPO_NOTION_FILE is this panel's own git-ignored docs/ folder)
const REPO_CACHE_COPIES = ENV.REPO_CACHE_COPIES === '1';
const repoNotionFiles = (name, { write = false } = {}) => [REPO_NOTION_FILE, ...(write && !REPO_CACHE_COPIES ? [] : NOTION_REPO_DIRS).filter(([n]) => n === pk(name)).map(([, d]) => path.join(d, 'docs', 'notion_cache.json'))];
const notionSummary = (report) => String(report || '').split('\n').map(l => l.replace(/^[#>*\-\s]+/, '').trim()).filter(Boolean).slice(0, 4).join(' · ').slice(0, 320);
function readNotionCache(name) {
  const j = readJson(path.join(NOTION_CACHE_DIR, notionSlug(name) + '.json'), null);
  // an entry written before completeness was recorded reads as "unknown" (its source's flags were not kept)
  if (j && j.report) return { ...j, completeness: j.completeness || wf.sourceCompleteness(j.meta), source: `data/notion-cache/${notionSlug(name)}.json` };
  for (const f of repoNotionFiles(name)) {
    const d = readJson(f, null), ps = (d && d.projects) || {};
    const k = Object.keys(ps).find(x => pk(x) === pk(name));
    if (k && ps[k] && ps[k].report) return { project: k, ...ps[k], completeness: ps[k].completeness || wf.sourceCompleteness(ps[k].meta), source: path.relative(ROOT, f) || f };
  }
  return null;
}
// doc: { report, meta, completeness } from fetchNotionReport (a plain string = a report without metadata)
function writeNotionCache(name, doc, fetchedAt = now()) {
  const d0 = typeof doc === 'string' ? { report: doc } : doc || {};
  const entry = { project: name, report: d0.report, fetchedAt, savedAt: now(), via: 'n8n notion-project',
    ...(d0.meta ? { meta: d0.meta } : {}), completeness: d0.completeness || wf.sourceCompleteness(d0.meta) };
  fs.mkdirSync(NOTION_CACHE_DIR, { recursive: true });
  writeJson(path.join(NOTION_CACHE_DIR, notionSlug(name) + '.json'), entry);
  const written = [`data/notion-cache/${notionSlug(name)}.json`];
  for (const f of repoNotionFiles(name, { write: true })) {
    try {
      const d = readJson(f, null) || {}; d.version = 1; d.note = 'Notion cache written by the CrewProxy panel — local source of truth; refresh with "Sync Notion".';
      const ps = d.projects && typeof d.projects === 'object' ? d.projects : {};
      for (const k of Object.keys(ps)) if (pk(k) === pk(name)) delete ps[k];
      ps[name] = entry; d.projects = ps; d.updatedAt = now();
      fs.mkdirSync(path.dirname(f), { recursive: true }); writeJson(f, d); written.push(path.relative(ROOT, f) || f);
    } catch (e) { log(`notion cache: cannot write ${f}: ${e.message}`); }
  }
  notionPending.delete(pk(name));
  log(`notion cache saved: ${name} → ${written.join(', ')}`);
  broadcast('notion.cache', {});
  return written;
}
function listNotionCache() {
  const out = new Map();
  try { for (const f of fs.readdirSync(NOTION_CACHE_DIR).filter(f => f.endsWith('.json'))) { const j = readJson(path.join(NOTION_CACHE_DIR, f), null);
    if (j && j.project) out.set(j.project.toLowerCase(), { name: j.project, fetchedAt: j.fetchedAt, savedAt: j.savedAt, chars: String(j.report || '').length, summary: notionSummary(j.report), status: 'cached',
      completeness: j.completeness || wf.sourceCompleteness(j.meta), detail: wf.completenessDetail(j.meta) }); } } catch {}
  for (const p of notionPending.values()) if (!out.has(p.name.toLowerCase())) out.set(p.name.toLowerCase(), { name: p.name, fetchedAt: p.fetchedAt, chars: p.report.length, summary: notionSummary(p.report), status: 'pending',
    completeness: p.completeness || 'unknown', detail: wf.completenessDetail(p.meta) });
  for (const n of [SELF_REPO, ...repoDirsList().map(([x]) => x)]) if (!out.has(n.toLowerCase())) out.set(n.toLowerCase(), { name: n, status: 'none' });
  for (const st of listStructures()) if (!out.has(st.name.toLowerCase())) out.set(st.name.toLowerCase(), { name: st.name, status: 'none' });
  for (const it of out.values()) {
    it.repo = repoDirFor(it.name) || '';
    const c = readStructure(it.name); it.structure = c ? { at: c.data.scannedAt, files: c.data.stats.files, root: c.data.root } : null; it.repoError = it.repo ? '' : repoErr(it.name);
  }
  return [...out.values()];
}
// What the Settings page shows about Notion: is the n8n endpoint set up (host only, never the URL or token), is it switched off, how many caches exist.
// ----- "Notion -> Attach" (panel button): pull Notion data as JSON into a project's active chat files -----
// Sources, first one configured wins:
//   1) n8n webhook: GET <NOTION_PULL_URL or NOTION_PROJECT_URL>?name=<name>  (header N8N_AUTOMATION_HEADER: N8N_AUTOMATION_TOKEN
//      when set); the whole JSON response is saved.
//   2) Notion API: NOTION_TOKEN + NOTION_PAGE_ID (page properties + blocks) or NOTION_DATABASE_ID (rows, filtered by name if given).
const notionPullUrl = () => ENV.NOTION_PULL_URL || NOTION_URL;
const notionDirectId = () => String(ENV.NOTION_PAGE_ID || ENV.NOTION_DATABASE_ID || '').trim();
const notionPullInfo = () => ({ n8n: !!notionPullUrl(), direct: !!(ENV.NOTION_TOKEN && notionDirectId()) });
async function pullJson(url, opt, what) {
  let r; try { r = await fetch(url, { ...opt, signal: AbortSignal.timeout(30000) }); }
  catch (e) { throw httpErr(502, `${what}: ${e.name === 'TimeoutError' ? 'timeout after 30 s' : e.message}`); }
  const txt = await r.text();
  if (!r.ok) throw httpErr(502, `${what}: HTTP ${r.status}${txt ? ' - ' + txt.slice(0, 200) : ''}`);
  try { return JSON.parse(txt); } catch { if (txt.trim()) return { text: txt }; throw httpErr(502, `${what}: empty response`); }
}
// Notion property / block -> plain values (far fewer tokens than the raw API shape)
const nText = (rt) => (Array.isArray(rt) ? rt : []).map(x => x.plain_text || '').join('');
function nProp(v) {
  if (!v || typeof v !== 'object') return v;
  switch (v.type) {
    case 'title': case 'rich_text': return nText(v[v.type]);
    case 'select': case 'status': return v[v.type] ? v[v.type].name : null;
    case 'multi_select': return (v.multi_select || []).map(x => x.name);
    case 'date': return v.date ? (v.date.end ? { start: v.date.start, end: v.date.end } : v.date.start) : null;
    case 'people': return (v.people || []).map(x => x.name || x.id);
    case 'relation': return (v.relation || []).map(x => x.id);
    case 'formula': return v.formula ? v.formula[v.formula.type] : null;
    case 'rollup': return v.rollup ? (v.rollup.type === 'array' ? (v.rollup.array || []).map(nProp) : v.rollup[v.rollup.type]) : null;
    case 'files': return (v.files || []).map(x => x.name);
    case 'unique_id': return v.unique_id ? `${v.unique_id.prefix ? v.unique_id.prefix + '-' : ''}${v.unique_id.number}` : null;
    case 'created_by': case 'last_edited_by': return v[v.type] && (v[v.type].name || v[v.type].id);
    default: return v[v.type] ?? null; // number, checkbox, url, email, phone_number, created_time, last_edited_time
  }
}
const nProps = (props) => Object.fromEntries(Object.entries(props || {}).map(([k, v]) => [k, nProp(v)]));
const nTitle = (props) => { const t = Object.values(props || {}).find(v => v && v.type === 'title'); return t ? nText(t.title) : ''; };
const NOTION_API = 'https://api.notion.com/v1';
const notionHeaders = () => ({ Authorization: `Bearer ${ENV.NOTION_TOKEN}`, 'Notion-Version': '2022-06-28', 'Content-Type': 'application/json' });
const notionIdOf = (v) => String(v || '').trim().replace(/^.*([0-9a-f]{32}).*$/i, '$1'); // a full Notion URL works too
const notionIsDb = () => !!ENV.NOTION_DATABASE_ID && !ENV.NOTION_PAGE_ID;
// status-like value of a Notion page / an n8n item: a "status" property, else the first status / select property
function nStatus(x) {
  if (!x || typeof x !== 'object') return '';
  const direct = x.status ?? x.Status; if (direct != null) return String(typeof direct === 'object' ? direct.name || '' : direct);
  const props = Object.entries(x.properties || {});
  const hit = props.find(([k, v]) => /status/i.test(k) && v && ['status', 'select'].includes(v.type)) || props.find(([, v]) => v && v.type === 'status');
  return hit ? String(nProp(hit[1]) || '') : '';
}
async function notionDbRows(dbId, max = 500) {
  const rows = []; let cursor;
  do { // pages of 100 rows
    const j = await pullJson(`${NOTION_API}/databases/${dbId}/query`, { method: 'POST', headers: notionHeaders(), body: JSON.stringify({ page_size: 100, ...(cursor ? { start_cursor: cursor } : {}) }) }, 'Notion API');
    rows.push(...(j.results || [])); cursor = j.has_more ? j.next_cursor : null;
  } while (cursor && rows.length < max);
  return rows;
}
async function notionBlocks(pageId, max = 500) {
  const out = []; let cursor;
  do { // top-level blocks only
    const j = await pullJson(`${NOTION_API}/blocks/${pageId}/children?page_size=100${cursor ? '&start_cursor=' + encodeURIComponent(cursor) : ''}`, { headers: notionHeaders() }, 'Notion API');
    out.push(...(j.results || [])); cursor = j.has_more ? j.next_cursor : null;
  } while (cursor && out.length < max);
  return out;
}
async function notionPage(id) {
  const page = await pullJson(`${NOTION_API}/pages/${id}`, { headers: notionHeaders() }, 'Notion API');
  const blocks = (await notionBlocks(id)).map(b => { const v = b[b.type] || {};
    return { type: b.type, text: nText(v.rich_text) || v.title || '', ...(b.type === 'to_do' ? { checked: !!v.checked } : {}), ...(b.has_children ? { hasChildren: true } : {}) }; });
  return { page: { id: page.id, url: page.url, title: nTitle(page.properties), status: nStatus(page) || undefined, lastEdited: page.last_edited_time, properties: nProps(page.properties) }, blocks };
}
// notionId: an exact page (picked from the list); else the database rows (filtered by name) or the configured page
async function notionApiPull(name, notionId) {
  if (notionId) return notionPage(notionIdOf(notionId));
  const id = notionIdOf(notionDirectId());
  if (notionIsDb()) {
    const rows = (await notionDbRows(id)).map(pg => ({ id: pg.id, url: pg.url, title: nTitle(pg.properties), status: nStatus(pg) || undefined, lastEdited: pg.last_edited_time, properties: nProps(pg.properties) }));
    const want = normName(name), hits = want ? rows.filter(r => normName(r.title).includes(want)) : [];
    return { database: id, ...(want ? { name, matched: hits.length } : {}), rows: hits.length ? hits : rows };
  }
  return notionPage(id);
}
// ----- list of Notion projects for the panel's picker -> { projects: [{ id, name, status }], source, note? } -----
function normProjectList(j) {
  const arr = Array.isArray(j) ? j : ['projects', 'items', 'results', 'data', 'pages', 'rows'].map(k => j && j[k]).find(Array.isArray);
  if (!arr) return null;
  const seen = new Set();
  return arr.map(x => {
    if (typeof x === 'string') return { id: x, name: x, status: '' };
    if (!x || typeof x !== 'object') return null;
    const name = String(x.name || x.title || x.Name || x.Title || (x.properties ? nTitle(x.properties) : '') || '').trim();
    return { id: String(x.id || x.pageId || x.page_id || name), name, status: nStatus(x) };
  }).filter(x => x && x.name && !seen.has(x.name.toLowerCase()) && seen.add(x.name.toLowerCase())).slice(0, 500);
}
// unconfigured -> the .env names still missing per route (names only, never values)
const notionMissing = () => ({
  n8n: notionPullUrl() ? [] : ['NOTION_PULL_URL', 'NOTION_PROJECT_URL'],
  direct: [...(ENV.NOTION_TOKEN ? [] : ['NOTION_TOKEN']), ...(notionDirectId() ? [] : ['NOTION_DATABASE_ID', 'NOTION_PAGE_ID'])] });
let notionListCache = null; // { at, value } - 60 s, so reopening the picker is instant
async function notionProjects({ force = false } = {}) {
  if (!force && notionListCache && Date.now() - notionListCache.at < 60000) return notionListCache.value;
  let value = null, note = '';
  const url = notionPullUrl();
  if (url) {
    const H = { Accept: 'application/json' }; if (ENV.N8N_AUTOMATION_TOKEN) H[ENV.N8N_AUTOMATION_HEADER || 'Authorization'] = ENV.N8N_AUTOMATION_TOKEN;
    const u = new URL(url); u.searchParams.set('list', '1');
    try { const list = normProjectList(await pullJson(u, { headers: H }, 'n8n Notion webhook'));
      if (list && list.length) value = { projects: list, source: 'n8n' }; else note = 'The n8n webhook returned no project list for ?list=1.'; }
    catch (e) { note = `The n8n webhook cannot list projects (${e.message.slice(0, 120)}). Add a ?list=1 branch to it that returns [{ id, name, status }].`; }
  }
  if (!value && ENV.NOTION_TOKEN && notionDirectId()) {
    const id = notionIdOf(notionDirectId());
    const projects = notionIsDb()
      ? (await notionDbRows(id)).map(pg => ({ id: pg.id, name: nTitle(pg.properties), status: nStatus(pg) })).filter(x => x.name)
      : (await notionBlocks(id)).filter(b => b.type === 'child_page' || b.type === 'child_database').map(b => ({ id: b.id, name: (b[b.type] || {}).title || '', status: b.type === 'child_database' ? 'database' : '' })).filter(x => x.name);
    value = { projects, source: 'notion-api' };
  }
  if (!value) {
    if (!url) return { projects: [], source: 'none', configured: false, missing: notionMissing() }; // the picker shows a setup notice
    // the webhook only answers per name: offer the names this panel already knows
    const names = [...new Set([...knownProjects(), ...listNotionCache().filter(x => x.status !== 'none').map(x => x.name)].map(n => String(n).trim()).filter(Boolean))];
    value = { projects: names.map(n => ({ id: n, name: n, status: '' })), source: 'known', note };
  }
  notionListCache = { at: Date.now(), value };
  return value;
}
async function notionPull(name, notionId) {
  const url = notionPullUrl();
  if (url) {
    const H = { Accept: 'application/json' }; if (ENV.N8N_AUTOMATION_TOKEN) H[ENV.N8N_AUTOMATION_HEADER || 'Authorization'] = ENV.N8N_AUTOMATION_TOKEN;
    const one = (n) => { const u = new URL(url); if (n) u.searchParams.set('name', n); return pullJson(u, { headers: H }, 'n8n Notion webhook'); };
    if (name) return { source: 'n8n', data: await one(name) };
    // "All / Full Workspace": the webhook's own answer if it has one, else every listed project (max 25, 4 at a time)
    try { return { source: 'n8n', data: await one('') }; } catch (e) { if (e.status !== 502) throw e; }
    const list = (await notionProjects()).projects.slice(0, 25), projects = new Array(list.length); let next = 0;
    await Promise.all(Array.from({ length: Math.min(4, list.length) }, async () => { for (let i; (i = next++) < list.length;) {
      try { projects[i] = { name: list[i].name, data: await one(list[i].name) }; } catch (e) { projects[i] = { name: list[i].name, error: e.message }; } } }));
    if (!projects.some(x => x && x.data)) throw httpErr(502, 'n8n Notion webhook: no project could be fetched');
    return { source: 'n8n', data: { workspace: true, projects } };
  }
  if (ENV.NOTION_TOKEN && notionDirectId()) return { source: 'notion-api', data: await notionApiPull(name, notionId) };
  throw httpErr(400, 'Notion pull is not configured. Set NOTION_PULL_URL (or NOTION_PROJECT_URL) to an n8n webhook, or NOTION_TOKEN plus NOTION_PAGE_ID / NOTION_DATABASE_ID, in .env and restart.');
}
// ----- "Push to Notion" (panel button only; never automatic): project's notion-context.json + summary -> Notion -----
//   1) n8n: POST <NOTION_PUSH_URL>, else POST <NOTION_PROJECT_URL>?action=push  (body action: "push", same header auth as the pull)
//   2) Notion API: NOTION_TOKEN + the page id in the attached context file (data.page.id / data.pageId) or NOTION_PAGE_ID
//      -> appends a short timestamped "CrewProxy update" (project, run, latest output) to that page.
// Payload: { project, contextFile, latestSummary, pushedAt }; latestSummary = the latest finished run's output.
const pushUrl = () => { if (ENV.NOTION_PUSH_URL) return new URL(ENV.NOTION_PUSH_URL);
  if (!NOTION_URL) return null; const u = new URL(NOTION_URL); u.searchParams.set('action', 'push'); return u; };
const PUSH_MAX = 20000; // summary chars
const ctxPageId = (ctx) => { const d = ctx && typeof ctx === 'object' ? (ctx.data || ctx) : null; if (!d) return '';
  return String((d.page && d.page.id) || d.pageId || d.page_id || '').trim(); };
const nRich = (txt) => { const out = []; for (let i = 0; i < txt.length && out.length < 90; i += 1900) out.push({ type: 'text', text: { content: txt.slice(i, i + 1900) } }); return out; };
// the project's context file: the newest attached JSON that carries a Notion page id, else the newest attached JSON
function contextFileOf(P) {
  const xs = P.sessionFiles.filter(f => f.kind !== 'image').map(f => { let j = null; try { j = JSON.parse(f.text); } catch {} return { f, j }; }).reverse();
  const x = xs.find(y => ctxPageId(y.j)) || xs.find(y => y.j && typeof y.j === 'object'); return x || null;
}
// the latest finished run's output (else its last reply)
function latestOutputOf(P) {
  for (let i = P.history.length - 1; i >= 0; i--) { const r = P.history[i]; if (r.status !== 'done') continue;
    const last = [...(r.messages || [])].reverse().find(m => m.kind !== 'user' && m.kind !== 'system' && String(m.text || '').trim());
    const text = String(r.output || '').trim() || (last ? String(last.text).trim() : '');
    if (text) return { runId: r.id, title: r.title, mode: r.mode, finishedAt: r.finishedAt || r.startedAt, text: text.slice(0, PUSH_MAX) }; }
  return null;
}
// which .env names a push still needs ([] = a target is configured)
function pushMissing(P) {
  if (pushUrl()) return [];
  if (ENV.NOTION_TOKEN) { const c = contextFileOf(P); return ctxPageId(c && c.j) || ENV.NOTION_PAGE_ID ? [] : ['NOTION_PAGE_ID']; }
  return ['NOTION_PUSH_URL', 'NOTION_TOKEN'];
}
async function notionPush(P, { summary }) {
  const c = contextFileOf(P), latest = latestOutputOf(P), pushedAt = new Date().toISOString(), name = projName(P.id);
  const latestSummary = summary ? { text: summary, source: 'request' } : latest;
  if (!c && !latestSummary) throw httpErr(400, 'Nothing to push: this project has no attached context file and no finished run yet');
  const pageId = notionIdOf(ctxPageId(c && c.j) || ENV.NOTION_PAGE_ID || '');
  const url = pushUrl();
  if (url) {
    const H = { 'Content-Type': 'application/json', Accept: 'application/json' }; if (ENV.N8N_AUTOMATION_TOKEN) H[ENV.N8N_AUTOMATION_HEADER || 'Authorization'] = ENV.N8N_AUTOMATION_TOKEN;
    const reply = await pullJson(url, { method: 'POST', headers: H, body: JSON.stringify({ action: 'push', project: { id: P.id, name },
      contextFile: c ? { name: c.f.name, attachedAt: new Date(c.f.at || Date.now()).toISOString(), pageId: pageId || undefined, content: c.j } : null,
      latestSummary, pushedAt }) }, 'n8n Notion push webhook');
    return { destination: 'n8n', pushedAt, contextFile: c ? c.f.name : null, runId: latestSummary && latestSummary.runId, reply };
  }
  if (ENV.NOTION_TOKEN && pageId) {
    if (!latestSummary) throw httpErr(400, 'Nothing to push to the Notion page: no finished run in this project yet');
    let txt = latestSummary.text; if (txt.length > 3800) txt = txt.slice(0, 3800).replace(/\s+\S*$/, '') + ' …'; // concise
    const children = [
      { object: 'block', type: 'heading_3', heading_3: { rich_text: nRich(`CrewProxy update — ${pushedAt.slice(0, 16).replace('T', ' ')} UTC`) } },
      { object: 'block', type: 'paragraph', paragraph: { rich_text: nRich(`Project: ${name}${latestSummary.title ? ' · Run: ' + String(latestSummary.title).slice(0, 120) : ''}${c ? ' · Context: ' + c.f.name : ''}`) } },
      ...txt.split(/\n{2,}/).filter(x => x.trim()).slice(0, 20).map(par => ({ object: 'block', type: 'paragraph', paragraph: { rich_text: nRich(par.trim()) } })),
    ];
    await pullJson(`${NOTION_API}/blocks/${pageId}/children`, { method: 'PATCH', headers: notionHeaders(), body: JSON.stringify({ children }) }, 'Notion API');
    return { destination: 'notion-api', pushedAt, pageId, contextFile: c ? c.f.name : null, runId: latestSummary.runId, blocks: children.length };
  }
  throw httpErr(400, 'Notion push is not configured'); // the route reports the missing names first
}
function notionInfo() {
  let host = ''; try { host = NOTION_URL ? new URL(NOTION_URL).host : ''; } catch {}
  let cached = 0; try { cached = fs.readdirSync(NOTION_CACHE_DIR).filter(f => f.endsWith('.json')).length; } catch {}
  return { configured: !!(NOTION_URL && ENV.N8N_AUTOMATION_TOKEN), urlSet: !!NOTION_URL, tokenSet: !!ENV.N8N_AUTOMATION_TOKEN, host, knownProjects: KNOWN_PROJECTS.length, cached, off: !!state.settings.notionOff, pull: notionPullInfo() };
}
function deleteNotionCache(name) {
  try { fs.unlinkSync(path.join(NOTION_CACHE_DIR, notionSlug(name) + '.json')); } catch {}
  for (const f of repoNotionFiles(name, { write: true })) {
    const d = readJson(f, null); if (!d || !d.projects) continue;
    let ch = false; for (const k of Object.keys(d.projects)) if (pk(k) === pk(name)) { delete d.projects[k]; ch = true; }
    if (ch) { d.updatedAt = now(); writeJson(f, d); }
  }
  notionPending.delete(pk(name)); broadcast('notion.cache', {});
}
const notionTag = (name, body, attrs) => `<live_notion_status project="${attrEsc(name)}"${attrs}>\n${String(body).trim()}\n</live_notion_status>\n\n`;
// a copy older than this is labelled "stale" (it is still delivered unless the policy requires a re-fetch)
const NOTION_STALE_MS = (Number(ENV.NOTION_STALE_HOURS) > 0 ? Number(ENV.NOTION_STALE_HOURS) : 24) * 3600e3;
const ageMs = (at) => Date.now() - Date.parse(at || '');
// policy: wf.mergeContextPolicy(...) - freshness 'fresh' re-fetches every document (a failed fetch is reported, the
// cache is never used in its place); maxAgeHours re-fetches only copies older than that. "Sync Notion" = fresh.
// -> { names, text, docs, items: [{ name, report, meta, status: cache|synced|saved|new|pending|sync_failed|unavailable,
//      freshness: fresh|cached|stale|unavailable, completeness: complete|incomplete|unknown, detail, error, summary, source, fetchedAt }] }
async function notionContext(msgs, policy = {}) {
  const none = { text: '', names: [], items: [], docs: [] };
  if (state.settings.notionOff) return none; // Settings -> "Use Notion reports" unticked
  const last = lastUserText(msgs);
  const sync = SYNC_NOTION_RE.test(last), save = SAVE_NOTION_RE.test(last);
  const fresh = sync || policy.freshness === 'fresh', maxAgeMs = (Number(policy.maxAgeHours) || 0) * 3600e3;
  let names = projectNames(msgs);
  if (save) for (const p of notionPending.values()) if (!names.some(n => pk(n) === pk(p.name))) names.push(p.name); // "Save Notion cache" alone
  if (!names.length) return none;
  const known = (name) => knownProjects().some(k => pk(k) === pk(name));
  const items = await Promise.all(names.map(async (name) => {
    const key = pk(name), c = readNotionCache(name);
    const tooOld = !!(c && maxAgeMs && !(ageMs(c.fetchedAt) <= maxAgeMs));
    const doc = (r, extra) => ({ name, report: r.report, meta: r.meta || null, completeness: r.completeness || wf.sourceCompleteness(r.meta), ...extra });
    if (fresh || tooOld) {
      const r = await fetchNotionReport(name, { force: true });
      if (r.report) {
        const fetchedAt = now();
        if (c || sync) { const written = writeNotionCache(name, r, fetchedAt); return doc(r, { status: 'synced', source: written.join(' + '), fetchedAt, freshness: 'fresh' }); }
        // not cached yet: used for this run and kept for the user's OK to save, like a first fetch
        const p = { name, report: r.report, meta: r.meta, completeness: r.completeness, fetchedAt }; notionPending.set(key, p);
        return doc(r, { status: 'new', source: 'Notion (live, not cached yet)', fetchedAt, freshness: 'fresh', _p: p });
      }
      if (r.notFound && !c) return null; // the source has no document under this name
      // fresh context was asked for: the stale cache is NOT used in its place (the caller stops the run)
      return { name, report: null, status: 'sync_failed', source: 'Notion (live fetch failed)', fetchedAt: c ? c.fetchedAt : '', freshness: 'unavailable', completeness: 'unknown', error: r.error || 'no report', required: tooOld && !fresh };
    }
    if (c) return doc(c, { status: 'cache', source: c.source, fetchedAt: c.fetchedAt, freshness: wf.contextFreshness({ fetchedAt: c.fetchedAt, maxAgeMs: NOTION_STALE_MS }) });
    let p = notionPending.get(key), fetchedNow = false;
    if (!p) {
      const r = await fetchNotionReport(name);
      if (!r.report) return r.notFound || !known(name) ? null // a guessed name without a document is not context
        : { name, report: null, status: 'unavailable', source: 'Notion (live fetch failed)', fetchedAt: '', freshness: 'unavailable', completeness: 'unknown', error: r.error || 'no report' };
      p = { name, report: r.report, meta: r.meta, completeness: r.completeness, fetchedAt: now() }; notionPending.set(key, p); fetchedNow = true;
    }
    const freshness = fetchedNow ? 'fresh' : wf.contextFreshness({ fetchedAt: p.fetchedAt, maxAgeMs: NOTION_STALE_MS });
    if (save) { const written = writeNotionCache(name, p, p.fetchedAt); return doc(p, { status: 'saved', source: written.join(' + '), fetchedAt: p.fetchedAt, freshness }); }
    return doc(p, { status: notionPending.get(key) === p && p.asked ? 'pending' : 'new', source: 'Notion (live, not cached yet)', fetchedAt: p.fetchedAt, freshness, _p: p });
  }));
  const found = items.filter(Boolean);
  for (const it of found) { it.summary = it.report ? notionSummary(it.report) : ''; it.detail = wf.completenessDetail(it.meta); if (it._p) { it._p.asked = true; delete it._p; } }
  const delivered = wf.dedupeDocuments(found.filter(x => x.report), (x) => x.report);
  const docs = delivered.map(({ first: x, all }) => ({ label: all.map(y => y.name).join(', '), key: wf.docKey(x.report), chars: x.report.trim().length,
    freshness: x.freshness, completeness: x.completeness, fetchedAt: x.fetchedAt || '', ...(docId(x.meta) ? { id: docId(x.meta) } : {}) }));
  return { names: found.filter(x => x.report).map(x => x.name), items: found, docs, text: notionText(found) };
}
// one block per distinct document: aliases of one project ("Example", "example project", ...) that returned the very same
// report are injected once, with every alias and its source kept in the tag's attributes
const attrEsc = (v) => String(v).replace(/[&"<>]/g, c => ({ '&': '&amp;', '"': '&quot;', '<': '&lt;', '>': '&gt;' })[c]);
const docId = (meta) => { const m = meta || {}; return String(m.pageId || m.page_id || m.id || ''); };
function cacheAge(at) { const ms = Date.now() - Date.parse(at || ''); if (!Number.isFinite(ms) || ms < 0) return 'unknown'; const h = ms / 3600e3; return h < 1 ? `${Math.round(ms / 60000)} min` : h < 48 ? `${h.toFixed(1)} h` : `${Math.round(h / 24)} days`; }
// every document says what it is: freshness (fresh / cached / stale) and completeness (complete / incomplete / unknown,
// as its source reports it), in the tag and as a plain warning line; the source's metadata (ids, properties, flags)
// follows verbatim; the document text itself is never altered. A document that could not be fetched is named too.
function notionText(items) {
  const blocks = wf.dedupeDocuments(items.filter(x => x.report), (x) => x.report).map(({ first: x, all }) => {
    const notes = [];
    if (x.completeness === 'incomplete') notes.push(`CONTEXT WARNING - INCOMPLETE DOCUMENT: its source reports that this copy is cut${x.detail ? ` (${x.detail})` : ''}. ` +
      'Sections, tasks, requirements or conditions that are not shown here may still exist at the source: do not treat their absence as evidence, ' +
      'and ask for a complete fetch before relying on anything that may be in the missing part.');
    else if (x.completeness === 'unknown') notes.push('CONTEXT NOTE: the source did not report whether this document is complete.');
    if (x.freshness === 'stale') notes.push(`CONTEXT WARNING - STALE COPY: cached ${cacheAge(x.fetchedAt)} ago and not fetched for this run; it may be out of date.`);
    else if (x.freshness === 'cached') notes.push(`CONTEXT NOTE: cached copy (age ${cacheAge(x.fetchedAt)}), not fetched for this run; it may be out of date.`);
    const meta = x.meta && Object.keys(x.meta).length ? `<source_metadata>\n${JSON.stringify(x.meta)}\n</source_metadata>\n` : '';
    const id = docId(x.meta);
    return notionTag(x.name, `${notes.length ? notes.join('\n') + '\n' : ''}${meta}${String(x.report).trim()}`,
      ` source="${x.status === 'cache' ? 'local-cache' : 'notion-live'}" freshness="${x.freshness}" completeness="${x.completeness}" fetched_at="${x.fetchedAt || ''}"` +
      (id ? ` id="${attrEsc(id)}"` : '') +
      (all.length > 1 ? ` aliases="${attrEsc(all.map(y => y.name).join(', '))}" sources="${attrEsc([...new Set(all.map(y => y.source).filter(Boolean))].join(' | '))}"` : ''));
  });
  const missing = items.filter(x => !x.report && x.freshness === 'unavailable').map(x => notionTag(x.name,
    `CONTEXT UNAVAILABLE: this project's document could not be fetched (${x.error || 'unknown error'}) and no copy is included. Do not assume its current status, requirements or restrictions.`,
    ' freshness="unavailable" completeness="unknown"'));
  return [...blocks, ...missing].join('');
}
// ----- Repo structure snapshots, stored in Project Memory -----
// The snapshot (JSON) lives in the ACTIVE panel project's memory folder: data/projects/<id>/structure/<slug>.json
// (+ a copy at <repo>/docs/project_structure.json). The scan runs lib/structure.js in a child Node process
// (30 s timeout; secrets, node_modules, .git, build artifacts skipped; network shares / other mounts refused).
// Every run: a cheap size/mtime check (no contents) -> full re-scan only when files were added / changed / removed,
// or on "Refresh Structure" (message, Project Memory tab or Settings). After each run the check repeats, so
// files the employees created are picked up. A compact version is prepended to EVERY step of the run.
const REFRESH_STRUCT_RE = /\b(?:refresh|rescan|re-scan|update)\s+(?:the\s+)?(?:project\s+)?structure\b|(?:به[\s‌]*روز[\s‌]*رسانی|بروزرسانی|اسکن\s*مجدد|رفرش)\s*(?:ی\s*)?ساختار/i;
const SCANNER = path.join(ROOT, 'lib', 'structure.js');
const structDir = (pid) => path.join(proj(pid).paths.dir, 'structure');
const structFile = (pid, name) => path.join(structDir(pid), notionSlug(name) + '.json');
const structLocks = new Map(); // one scan per (project, name) at a time
function runScanner(root, { project = '', indexOnly = false } = {}) {
  return new Promise((resolve, reject) => {
    const args = [SCANNER, root, ...(indexOnly ? ['--index-only'] : ['--project', project])];
    execFile(process.execPath, args, { timeout: 30000, maxBuffer: 64 * 1024 * 1024, env: { PATH: process.env.PATH, HOME: os.homedir() } }, (err, stdout) => {
      let j = null; try { j = JSON.parse(stdout || 'null'); } catch {}
      if (j && j.error) return reject(new Error(j.error));
      if (err || !j) return reject(new Error(err && err.killed ? 'structure scan timed out (30 s)' : `structure scan failed: ${(err && err.message) || 'no output'}`));
      resolve(j);
    });
  });
}
function readStructure(name, pid = projReg.active) {
  const j = readJson(structFile(pid, name), null);
  if (j && j.root && j.tree !== undefined) return { data: j, source: path.relative(ROOT, structFile(pid, name)) };
  return null;
}
async function scanAndSaveStructure(name, pid = projReg.active) {
  const dir = repoDirFor(name); if (!dir) throw httpErr(404, `No repo path for "${name}" — add it under Settings → Project repos (Name=/path)`);
  const data = await runScanner(dir, { project: name });
  fs.mkdirSync(structDir(pid), { recursive: true }); writeJson(structFile(pid, name), data);
  const written = [path.relative(ROOT, structFile(pid, name))];
  // scanning is read-only for the target repo: the docs/ copy is written only when REPO_CACHE_COPIES=1 allows it
  if (REPO_CACHE_COPIES) {
    try { fs.mkdirSync(path.join(data.root, 'docs'), { recursive: true }); writeJson(path.join(data.root, 'docs', 'project_structure.json'), data); written.push(path.join(data.root, 'docs', 'project_structure.json')); }
    catch (e) { log(`structure: cannot write ${data.root}/docs/project_structure.json: ${e.message}`); }
  }
  log(`structure scanned: ${name} [${projName(pid)}] (${data.stats.files} files, ${data.scanMs} ms) → ${written.join(', ')}`);
  broadcast('structure', { projectId: pid }); broadcast('notion.cache', {});
  return { data, written };
}
// -> { data, status: scanned | refreshed | updated | cache, diff? }
async function ensureStructure(name, pid, { refresh = false } = {}) {
  const key = pid + '|' + pk(name);
  while (structLocks.has(key)) await structLocks.get(key).catch(() => {});
  const job = (async () => {
    const c = readStructure(name, pid);
    // first time in this project: take the repo's docs/ copy if it is current, else scan
    if (!c && !refresh) {
      const dir = repoDirFor(name), d = dir && readJson(path.join(dir, 'docs', 'project_structure.json'), null);
      if (d && d.fingerprint && d.root) { const q = await runScanner(d.root, { indexOnly: true }); if (q.fingerprint === d.fingerprint) {
        fs.mkdirSync(structDir(pid), { recursive: true }); writeJson(structFile(pid, name), d); return { data: d, status: 'cache' }; } }
    }
    if (!c || refresh) return { data: (await scanAndSaveStructure(name, pid)).data, status: refresh ? 'refreshed' : 'scanned' };
    const q = await runScanner(c.data.root, { indexOnly: true });
    if (q.fingerprint === c.data.fingerprint) return { data: c.data, status: 'cache' };
    const diff = structure.diffIndex(c.data.index, q.index);
    const r = await scanAndSaveStructure(name, pid);
    return { data: r.data, status: 'updated', diff: { added: diff.added.length, changed: diff.changed.length, removed: diff.removed.length, sample: [...diff.added, ...diff.changed].slice(0, 5) } };
  })();
  structLocks.set(key, job);
  try { return await job; } finally { structLocks.delete(key); }
}
function deleteStructure(name, pid = projReg.active) {
  try { fs.unlinkSync(structFile(pid, name)); } catch {}
  broadcast('structure', { projectId: pid }); broadcast('notion.cache', {});
}
const structTag = (name, data, status, pid) => `<project_structure project="${String(name).replace(/[&"<>]/g, '')}" root="${data.root}" source="${status === 'cache' ? 'project-memory' : 'fresh-scan'}" scanned_at="${data.scannedAt}">\n` +
  `Use this map instead of exploratory ls/find commands (full snapshot: ${structFile(pid, name)}).\n${structure.compactStructure(data)}\n</project_structure>\n\n`;
// -> [{ name, status, text, files, root, at, diff, error }]
async function structureContext(names, pid, refresh) {
  const out = [];
  for (const name of names) {
    if (!repoDirFor(name)) continue;
    try { const r = await ensureStructure(name, pid, { refresh });
      out.push({ name, status: r.status, diff: r.diff, root: r.data.root, files: r.data.stats.files, at: r.data.scannedAt, text: structTag(name, r.data, r.status, pid) }); }
    catch (e) { out.push({ name, status: 'error', error: e.message }); }
  }
  return out;
}
// snapshots stored in a project's memory (for the Project Memory tab)
function listStructures(pid = projReg.active) {
  let files = []; try { files = fs.readdirSync(structDir(pid)).filter(f => f.endsWith('.json')); } catch {}
  const out = files.map(f => { const j = readJson(path.join(structDir(pid), f), null); return j && { name: j.project || f.replace(/\.json$/, ''), root: j.root, files: j.stats && j.stats.files, dirs: j.stats && j.stats.dirs,
    scannedAt: j.scannedAt, scanMs: j.scanMs, skipped: j.skipped, file: path.relative(ROOT, path.join(structDir(pid), f)) }; }).filter(Boolean);
  // repos known to this project that have no snapshot yet
  for (const n of [...workspaceRepoNames(pid), ...repoDirsList().map(([x]) => x), SELF_REPO]) if (!out.some(o => o.name.toLowerCase() === n.toLowerCase())) out.push({ name: n, root: repoDirFor(n) || '', missing: true });
  return out;
}
// the question / confirmation appended to the answer Continue receives
// ----- external context policy, checked before a run starts -----
// The workflow's saved contextPolicy, the caller's own contextPolicy (API body), the request header
// X-Crew-Context ("fresh", "complete", "max-age=<hours>", comma separated) and "Sync Notion" in the message;
// the strictest wins (wf.mergeContextPolicy).
function headerContextPolicy(req) {
  const h = String((req && req.headers && req.headers['x-crew-context']) || '').toLowerCase(), o = {};
  for (const tok of h.split(/[\s,;]+/).filter(Boolean)) {
    if (tok === 'fresh') o.freshness = 'fresh';
    else if (tok === 'complete') o.requireComplete = true;
    else { const m = tok.match(/^max-?age=(\d+(?:\.\d+)?)$/); if (m) o.maxAgeHours = Number(m[1]); }
  }
  return wf.cleanContextPolicy(o);
}
function runContextPolicy(params, { req = null, text = '' } = {}) {
  const ch = params.chain ? findChain(params.chain) : null;
  return wf.mergeContextPolicy(ch && ch.contextPolicy, wf.cleanContextPolicy(params.contextPolicy), headerContextPolicy(req),
    SYNC_NOTION_RE.test(String(text || '')) ? { freshness: 'fresh' } : null);
}
// an active chat file that holds external context (attached by "Notion -> Attach": source 'external', CrewProxy's own
// envelope { source, name, notionId?, fetchedAt, data }) -> when it was fetched, what its source reported about its
// completeness, and how to fetch it again. A file CrewProxy itself stored cut (ATTACH_MAX_CHARS) is incomplete too.
function externalFileInfo(f) {
  let env = null; try { env = JSON.parse(String(f.text || '')); } catch {}
  if (!env || typeof env !== 'object' || Array.isArray(env) || !('data' in env)) return { completeness: f.truncated ? 'incomplete' : 'unknown', detail: f.truncated ? 'stored cut by CrewProxy (ATTACH_MAX_CHARS)' : '', fetchedAt: '', pull: null };
  const d = env.data, parts = Array.isArray(d && d.projects) ? d.projects.map(x => x && x.data).filter(Boolean) : [d];
  const each = parts.map(x => wf.sourceCompleteness(x));
  let completeness = each.includes('incomplete') ? 'incomplete' : each.length && each.every(x => x === 'complete') ? 'complete' : 'unknown';
  const details = parts.map(x => wf.completenessDetail(x)).filter(Boolean);
  if (f.truncated) { completeness = 'incomplete'; details.push('stored cut by CrewProxy (ATTACH_MAX_CHARS)'); }
  const pull = ['n8n', 'notion-api'].includes(env.source) ? { name: String(env.name || ''), notionId: String(env.notionId || '') } : null;
  return { completeness, detail: [...new Set(details)].join('; '), fetchedAt: String(env.fetchedAt || ''), pull };
}
// -> { policy, docs: [{ name, kind: 'file', freshness, completeness, detail, error, required, refreshed }] }
// re-pulls the project's external files first when the policy asks for fresh context (or a copy is older than maxAgeHours)
async function prepareExternalFiles(P, policy) {
  const docs = [];
  for (const f of [...P.sessionFiles].filter(x => x.source === 'external' && typeof x.text === 'string')) {
    let info = externalFileInfo(f), error = '', refreshed = false;
    const tooOld = policy.maxAgeHours > 0 && !(ageMs(info.fetchedAt) <= policy.maxAgeHours * 3600e3);
    let freshness = wf.contextFreshness({ fetchedAt: info.fetchedAt, maxAgeMs: NOTION_STALE_MS });
    if (policy.freshness === 'fresh' || tooOld) {
      if (!info.pull) { freshness = 'unavailable'; error = 'it cannot be fetched again automatically (its source is not recorded); attach it again'; }
      else {
        try {
          const r = await notionPull(info.pull.name, info.pull.notionId);
          putSessionText(P, { filename: f.name, content: { source: r.source, name: info.pull.name || undefined, ...(info.pull.notionId ? { notionId: info.pull.notionId } : {}), fetchedAt: new Date().toISOString(), data: r.data } },
            { source: 'external', origin: r.source });
          info = externalFileInfo(P.sessionFiles.find(x => x.name === f.name)); freshness = 'fresh'; refreshed = true;
          log(`context: ${projName(P.id)}/${f.name} re-fetched (${r.source}, ${info.completeness})`);
        } catch (e) { freshness = 'unavailable'; error = e.message; }
      }
    }
    docs.push({ name: f.name, kind: 'file', freshness, completeness: info.completeness, detail: info.detail, fetchedAt: info.fetchedAt, error, required: tooOld && policy.freshness !== 'fresh', refreshed });
  }
  return { policy, docs };
}
// the project a run will use (same rule as startRun) -> its active chat files' external context, prepared
async function prepareRunFiles(params, source, policy) {
  if (!['panel', 'continue'].includes(source) || params.noContext || params.resume) return { policy, docs: [] };
  const ip = wf.resolveInvocationProject({ source, explicit: params.project, panelProjectId: params.projectId, activeId: projReg.active, defaultId: DEFAULT_PID, findProject: findProj });
  if (ip.error) return { policy, docs: [] }; // startRun reports it
  return prepareExternalFiles(proj(ip.id), policy);
}
const policyText = (p) => [p.freshness === 'fresh' ? 'fresh context' : '', p.requireComplete ? 'complete context' : '', p.maxAgeHours ? `copies at most ${p.maxAgeHours} h old` : ''].filter(Boolean).join(', ') || 'cached context allowed';
function contextBlockedText(blockers, policy) {
  return `⚠ The run was not started: this run requires ${policyText(policy)}, and that could not be provided.\n` +
    blockers.map(b => `- "${b.name}": ${b.reason}`).join('\n') +
    '\nNothing was substituted: a cached, stale or incomplete copy is never used in place of required context. ' +
    'Fix the source (for a document its source reports as cut, the source must return the complete document), try again, or relax the workflow\'s context policy.';
}
function notionNote(items) {
  const lines = [];
  for (const it of items || []) {
    if (it.status === 'new' || it.status === 'pending') lines.push(`📋 **Notion — ${it.name}** (first fetch, not cached yet): ${it.summary}\n` +
      `Do you want me to save this Notion cache to the project so I reuse it from now on? Reply **Save Notion cache** (or press Save in the panel). Until then each new request reuses this fetched copy.`);
    else if (it.status === 'saved') lines.push(`✓ Notion cache for **${it.name}** saved (${it.source}). From now on it is reused without querying Notion; say **Sync Notion** to refresh it.`);
    else if (it.status === 'synced') lines.push(`🔄 Notion re-fetched for **${it.name}**; both cache copies overwritten (${it.source}).`);
    else if (it.status === 'sync_failed') lines.push(`⚠ Sync Notion failed for **${it.name}** (Notion/n8n unreachable) — the cached copy was not used.`);
  }
  return lines.length ? '\n\n---\n' + lines.join('\n\n') : '';
}

// projectRef: the explicit project (id or name) or '' -> Default
function teamParams(b, reqModel, projectRef = '') {
  if (/^chain:/i.test(reqModel)) {
    // 1) model "chain:<name>" -> run that saved workflow
    const name = reqModel.slice(6).trim();
    const ch = findChain(name);
    if (!ch) throw httpErr(404, `Chain not found: "${name}". Available: ${state.chains.map(c => c.name).join(', ') || '(none)'}`);
    const { last, goal } = continueGoal(b.messages);
    return { mode: 'workflow', chain: ch.id, input: goal, request: last, title: `Continue ⛓ ${ch.name}: ${last.slice(0, 100)}` };
  }
  const cmd = parseChainCommand(lastUserText(b.messages));
  if (cmd) {
    // 2) message starts with "/chain:<name> ..." -> run that workflow with the rest of the message
    const { goal } = continueGoal(b.messages, cmd.rest);
    return { mode: 'workflow', chain: cmd.chain.id, input: goal, request: cmd.rest, title: `Continue ⛓ ${cmd.chain.name}: ${cmd.rest.slice(0, 100)}` };
  }
  // 3) no chain asked: Settings -> Continue workflow when set ('manager' = manager mode, else that chain - a deleted
  //    chain is an error, never silently replaced); not set = the target project's panel selection (as before)
  const cc = String(state.settings.continueChain || '');
  let pch = null;
  if (cc && cc !== 'manager') {
    pch = findChain(cc);
    if (!pch) throw httpErr(409, `The Continue workflow configured in Settings no longer exists (${cc}). Choose another one in Settings -> Routing.`);
  } else if (!cc) {
    const P = projectRef ? findProj(projectRef) : projReg.list.find(p => p.id === DEFAULT_PID);
    const us = P && P.uiState; pch = us && us.mode === 'workflow' ? findChain(us.selectedChainId) : null;
  }
  if (pch) {
    const { last, goal } = continueGoal(b.messages);
    return { mode: 'workflow', chain: pch.id, input: goal, request: last, title: `Continue ⛓ ${pch.name}: ${last.slice(0, 100)}` };
  }
  // 4) otherwise -> manager mode with the configured manager (never one picked by role or type)
  const mgr = continueManager();
  if (!mgr) throw httpErr(409, 'No Continue manager configured: choose one in Settings -> Routing (or set CONTINUE_MANAGER), or configure a Continue workflow.');
  const { last, goal } = continueGoal(b.messages);
  return { mode: 'manager', manager: mgr.id, goal, input: last, maxSteps: managerMaxSteps(), rules: managerRules(), title: 'Continue: ' + last.slice(0, 120) };
}

// auxiliary request? -> { aux: bool, why } from the request shape and the configured rules only (see auxRouting)
function auxRoute(b, req, { agent, lastTxt }) {
  const cfg = state.settings.auxRouting || {};
  const forced = String(req.headers['x-crew-route'] || b.crew_route || '').trim().toLowerCase();
  if (forced === 'team') return { aux: false, why: 'X-Crew-Route: team' };
  if (forced === 'auxiliary') return { aux: true, why: 'X-Crew-Route: auxiliary' };
  if (agent) return { aux: false, why: 'the request carries tools' }; // a request that carries tools is real editor work
  const max = Number(b.max_tokens ?? b.max_completion_tokens), lim = Number(cfg.maxTokens) || 0;
  const pats = Array.isArray(cfg.patterns) ? cfg.patterns : [];
  if (!lim && !pats.length) return { aux: false, why: 'auxiliary routing is off (Settings -> Routing: no max_tokens limit, no patterns)' };
  if (lim > 0 && Number.isFinite(max) && max > 0 && max <= lim) return { aux: true, why: `no tools and max_tokens ${max} <= ${lim}` };
  for (const src of pats) {
    let re; try { re = new RegExp(src, 'i'); } catch { continue; }
    if (re.test(lastTxt)) return { aux: true, why: `matches the configured pattern /${src}/` };
  }
  return { aux: false, why: `no rule matched (max_tokens ${Number.isFinite(max) ? max : 'not set'}${lim ? `, limit ${lim}` : ''}, ${pats.length} pattern(s))` };
}
// what the client sent (kept on the run, so a run shows the request it answered; no message text, no keys)
function clientRequestInfo(b, reqModel, msgs, tools, route) {
  const roles = {}; for (const m of msgs) if (m && m.role) roles[m.role] = (roles[m.role] || 0) + 1;
  const max = b.max_tokens ?? b.max_completion_tokens;
  return { model: reqModel, route, messages: msgs.length, roles, tools: tools.length, ...(b.tool_choice ? { toolChoice: typeof b.tool_choice === 'string' ? b.tool_choice : 'object' } : {}),
    ...(max != null ? { maxTokens: max } : {}), stream: !!b.stream };
}
async function oaiChat(req, res) {
  const b = await readBody(req);
  const reqModel = String(b.model || OAI_MODEL);
  const tools = Array.isArray(b.tools) ? b.tools.filter(t => t && t.type === 'function' && t.function && t.function.name) : [];
  const agent = tools.length > 0;
  const msgs = Array.isArray(b.messages) ? b.messages : [];
  const lastRole = msgs.length ? msgs[msgs.length - 1].role : '';
  lastUserText(msgs); // validates there is a user message
  // Agent follow-up (last message is a tool result): skip the team, reuse its cached result.
  const conv = analyzeConversation(msgs);
  // a compacted chat (no user turn) is a fresh request, not a tool follow-up, unless it ends with a tool result
  const followUp = agent && (conv.endsWithToolResult || (!conv.noUser && lastRole !== 'user'));
  let run = null, done = Promise.resolve(), notionNoteText = '', direct = null;
  // a bare "Save Notion cache" (confirmation) is answered by the panel itself - no team run
  const lastTxt = lastUserText(msgs);
  // this conversation's turn: first message + current request (the request text alone collides across chats)
  const sKey = turnKey(wf.conversationKey(reqModel, msgs) + '\n' + lastTxt), key = sKey;
  if (!followUp && SAVE_NOTION_RE.test(lastTxt) && lastTxt.replace(SAVE_NOTION_RE, '').replace(/[\s.!,،؛:]|please|plz|yes|ok|بله|آره|لطفا|لطفاً/gi, '').length < 4) {
    const notion = await notionContext(msgs);
    direct = notion.items.length ? notionNote(notion.items).replace(/^\n\n---\n/, '') : 'Nothing to save: no Notion report has been fetched yet in this session.';
  }
  // auxiliary request (configured shape / patterns): one direct answer, never the team (no workflow, no context)
  const aux = !followUp && direct === null ? auxRoute(b, req, { agent, lastTxt }) : { aux: false };
  if (aux.aux) {
    const ae = findEmp((state.settings.auxRouting || {}).employee);
    if (!ae || !textCapable(ae)) return send(res, 409, { error: { type: 'auxiliary_not_routed', message: `Auxiliary request (${aux.why}) was not run: ` +
      'no employee is configured for auxiliary requests (Settings -> Routing -> Auxiliary requests). It was not sent to the workflow.' } });
    const projectRef = String(b.project || req.headers['x-crew-project'] || '').trim();
    ({ run, done } = startRun({ mode: 'single', employee: ae.id, input: continueGoal(msgs).goal, project: projectRef, useMemory: false, noContext: true, auxiliary: true,
      title: `Continue · auxiliary: ${lastTxt.slice(0, 100)}` }, 'continue'));
    run.clientRequest = { ...clientRequestInfo(b, reqModel, msgs, tools, 'auxiliary'), why: aux.why, employee: ae.id };
  }
  if (!followUp && direct === null && !aux.aux) {
    // project: only an explicit one (header X-Crew-Project or body.project, id or name); else Default - never the panel's open project
    const projectRef = String(b.project || req.headers['x-crew-project'] || '').trim();
    const params = teamParams(b, reqModel, projectRef);
    params.project = projectRef;
    // external context policy (workflow + X-Crew-Context header + "Sync Notion"), then the live Notion report for any
    // project named in the request and the project's attached external files, each with its freshness / completeness
    const policy = runContextPolicy(params, { req, text: lastTxt });
    const notion = await notionContext(msgs, policy);
    params.projectNames = projectNames(msgs); params.refreshStructure = REFRESH_STRUCT_RE.test(lastTxt);
    const files = await prepareRunFiles(params, 'continue', policy);
    const documents = [...notion.items.map(it => ({ name: it.name, kind: 'notion', freshness: it.freshness, completeness: it.completeness, detail: it.detail || '',
      fetchedAt: it.fetchedAt || '', error: it.error || '', required: !!it.required, ...(docId(it.meta) ? { id: docId(it.meta) } : {}), ...(it.report ? { chars: it.report.trim().length } : {}) })), ...files.docs];
    // required context that cannot be provided: the run does not start on a stale / cut / missing copy
    const blockers = wf.contextBlockers(documents, policy);
    if (blockers.length) { direct = contextBlockedText(blockers, policy); reqLog(`[context] ${reqModel}: run not started - ${blockers.map(x => `${x.name}: ${x.reason}`).join('; ')}`, true); }
    else {
      params.contextDocs = notion.docs; params.contextInfo = { policy, documents };
      // workflow: Notion goes to every step (lib/workflow-engine.js); manager: prepended to the manager's goal
      if (notion.text) { if (params.mode === 'manager') params.goal = notion.text + params.goal; else if (params.mode === 'workflow') params.context = notion.text; else params.input = notion.text + params.input; }
      if (agent && params.mode === 'workflow') params.clientTools = { messages: msgs, tools, tool_choice: b.tool_choice };
      if (agent && params.mode !== 'workflow' && !toolExecutor()) throw httpErr(409, 'No tool executor configured: choose one in Settings -> Routing, or use a workflow with a >_ tool step.');
      ({ run, done } = startRun(params, 'continue'));
      run.clientRequest = { ...clientRequestInfo(b, reqModel, msgs, tools, params.mode === 'workflow' ? 'workflow' : params.mode), ...(params.chain ? { chainId: params.chain } : {}), ...(aux.why ? { notAuxiliary: aux.why } : {}) };
      log(`[route] ${reqModel}: tools=${tools.length} max_tokens=${b.max_tokens ?? b.max_completion_tokens ?? '-'} stream=${!!b.stream} -> ${run.clientRequest.route}${aux.why ? ` (not auxiliary: ${aux.why})` : ''}`);
      for (const it of notion.items) {
        if (it.status === 'cache') sysMsg(run, 'sys_notion_cache', { name: it.name, at: String(it.fetchedAt || '').slice(0, 16).replace('T', ' '), src: it.source });
        else if (it.status === 'new' || it.status === 'pending') sysMsg(run, 'sys_notion_ask', { name: it.name, summary: it.summary });
        else if (it.status !== 'unavailable') sysMsg(run, 'sys_notion_' + it.status, { name: it.name, src: it.source, at: String(it.fetchedAt || '').slice(0, 16).replace('T', ' ') });
      }
      notionNoteText = notionNote(notion.items);
    }
  }
  const agentCtrl = new AbortController();
  const id = 'chatcmpl-' + crypto.randomBytes(12).toString('hex'); const created = Math.floor(Date.now() / 1000);
  let finished = false;
  res.on('close', () => { if (!finished) { if (run) run.ctrl.abort(); agentCtrl.abort(); } }); // client cancelled -> stop everything
  const alive = () => !res.destroyed && !res.writableEnded;
  let chunk = null, ka = null;
  if (b.stream) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    chunk = (delta, finish = null) => { if (alive()) res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model: reqModel, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`); };
    chunk({ role: 'assistant', content: '' });
    ka = setInterval(() => { if (alive()) res.write(': keepalive\n\n'); }, 15000);
  }
  // ---- produce { content, tool_calls, error } ----
  let out = { content: '', tool_calls: [], error: '' };
  // Continue + tools without a client-tool workflow: the configured tool executor applies the team's answer, round by round
  const executorTurn = async (entry) => {
    const ex = toolExecutor();
    if (!ex) { out.error = 'No tool executor configured: choose one in Settings -> Routing, or use a workflow with a >_ tool step.'; return; }
    try {
      const a = await clientToolTurn(null, ex, { messages: msgs, tools, tool_choice: b.tool_choice }, entry.text, { signal: agentCtrl.signal });
      const lim = toolRoundLimit(null);
      if (a.tool_calls.length && (entry.rounds || 0) >= lim) { out.content = (a.content ? a.content + '\n\n---\n' : '') + `Stopped: the tool executor reached the tool round limit (${lim}); its next tool calls were not sent.`; return; }
      if (a.tool_calls.length) entry.rounds = (entry.rounds || 0) + 1;
      out.content = a.content; out.tool_calls = a.tool_calls;
    } catch (e) { out.error = e.code === 'stopped' ? 'stopped' : `tool executor: ${e.message}`; }
  };
  await done;
  if (direct !== null) out.content = direct;
  else if (run && run.status !== 'done') out.error = run.error || run.status;
  else if (run && run.toolResult) { // chain with a tool step: its own answer / tool_calls
    out.content = run.toolResult.content; out.tool_calls = run.toolResult.tool_calls;
    if (run.toolSession) toolSessions.register(run.toolSession, out.tool_calls, sKey);
  }
  else if (followUp) {
    // tool results came back: continue exactly the tool step they belong to (no chain re-run). A session that is gone
    // (server restart, idle timeout) is an error - never a guess at the step, never a silent re-run.
    const sess = toolSessions.lookup(msgs, sKey), cached = !sess && teamCache.get(key);
    const emp = sess && findEmp(sess.empId);
    if (sess && !emp) out.error = 'tool step employee not found';
    else if (sess) {
      const prevRun = sess.runId ? allRuns().find(r => r.id === sess.runId) : null;
      toolSessions.recordResults(sess, msgs); // what the editor actually executed (ok / error + the result, redacted)
      // the same input policy as the step's first call (wf.stepMessages), so continuations see what the first call saw
      const ct = { messages: wf.stepMessages(msgs, sess.msgStart, sess.steps[sess.index]), tools, tool_choice: b.tool_choice };
      try {
        const r = await clientToolTurn(prevRun, emp, ct, sess.context, { label: '↻ tool results', signal: agentCtrl.signal });
        const lim = toolRoundLimit(sess.steps[sess.index]);
        if (r.tool_calls.length && (sess.rounds || 1) >= lim) { // round limit: the calls are not sent, the workflow stops
          const reason = `step ${sess.index + 1} (${emp.name}) reached its tool round limit (${lim}); its next tool calls were not sent`;
          wf.stopToolStage(sess.report, sess.index, reason);
          reqLog(`[tools] ${reason}`, true);
          out.content = (String(r.content || '').trim() ? r.content + '\n\n---\n' : '') + `Workflow stopped: ${reason}.`;
          syncWorkflowRuns(sess, { final: out.content }); saveHistory();
        } else if (r.tool_calls.length) {
          sess.rounds = (sess.rounds || 1) + 1;
          out.content = r.content; out.tool_calls = r.tool_calls;
          toolSessions.register(sess, r.tool_calls, sKey);
          for (const c of r.tool_calls) sess.report.tools.push({ stage: sess.index + 1, source: 'client', id: c.id, name: c.function.name, status: 'requested', detail: wf.redactSecrets(c.function.arguments || '').slice(0, 300) });
        } else { // the tool step is finished: the workflow goes on with the configured steps after it
          const d = wf.completeToolStage({ report: sess.report, index: sess.index, total: sess.steps.length, text: r.content, step: sess.steps[sess.index] });
          const outputs = sess.outputs || []; outputs[sess.index] = { name: emp.name, text: r.content };
          let final = r.content, cont = null;
          if (d.action === 'next') {
            // later steps keep the editor's tools: a later >_ step can request its own tool calls (multi-round, same run id)
            cont = startRun({ mode: 'workflow', steps: sess.steps, input: sess.input, request: sess.request, context: sess.extContext, project: sess.projectId,
              title: `${sess.title} (continued after step ${sess.index + 1})`, clientTools: { messages: msgs, tools, tool_choice: b.tool_choice },
              resume: { ...sess, outputs, prev: r.content, prevName: emp.name } }, 'continue');
            await cont.done;
            if (cont.run.status !== 'done') out.error = cont.run.error || cont.run.status;
            else if (cont.run.toolSession) { // a later step asked the editor for tools
              out.content = [r.content, cont.run.toolResult.content].filter(x => String(x || '').trim()).join('\n\n---\n\n');
              out.tool_calls = cont.run.toolResult.tool_calls;
              toolSessions.register(cont.run.toolSession, out.tool_calls, sKey);
            }
            else final = out.content = [r.content, cont.run.output].filter(x => String(x || '').trim()).join('\n\n---\n\n');
          } else {
            wf.finishReport(sess.report, { status: d.workflowStatus, reason: d.reason });
            final = out.content = r.content + (d.workflowStatus === 'complete' ? '' : `\n\n---\nWorkflow stopped after step ${sess.index + 1} (${d.workflowStatus}): ${d.reason}`);
          }
          syncWorkflowRuns(sess, { cont: cont && cont.run, final: out.error ? null : out.tool_calls.length ? null : final, error: out.error });
          saveHistory();
        }
      }
      catch (e) {
        out.error = e.code === 'stopped' ? 'stopped' : `tool step: ${e.message}`;
        failToolStage(sess, out.error); syncWorkflowRuns(sess, { error: out.error }); saveHistory();
      }
    }
    else if (cached) await executorTurn(cached);
    else out.error = SESSION_EXPIRED;
  }
  else {
    const teamText = run ? (run.output || '') : '';
    if (!agent || aux.aux) out.content = teamText; // an auxiliary answer is plain text, never applied with tools
    else { cacheTeam(key, teamText); await executorTurn(teamCache.get(key)); }
  }
  finished = true; if (ka) clearInterval(ka);
  if (notionNoteText && !out.error && !out.tool_calls.length) out.content = (out.content || '') + notionNoteText;
  const finish = out.tool_calls.length ? 'tool_calls' : 'stop';
  if (b.stream) {
    const text = out.error ? `⚠ ${out.error}` : out.content;
    for (let i = 0; i < text.length; i += 400) chunk({ content: text.slice(i, i + 400) });
    out.tool_calls.forEach((tc, i) => chunk({ tool_calls: [{ index: i, id: tc.id, type: 'function', function: tc.function }] }));
    chunk({}, finish);
    if (alive()) { res.write('data: [DONE]\n\n'); res.end(); }
    return;
  }
  if (!alive()) return;
  if (out.error) return send(res, 500, { error: { message: out.error, type: 'server_error' } });
  const message = { role: 'assistant', content: out.content || (out.tool_calls.length ? null : '') };
  if (out.tool_calls.length) message.tool_calls = out.tool_calls;
  send(res, 200, { id, object: 'chat.completion', created, model: reqModel,
    choices: [{ index: 0, message, finish_reason: finish }], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } });
}

// ---------- HTTP ----------
function httpErr(status, message) { const e = new Error(message); e.status = status; return e; }
// decodeURIComponent for request paths: malformed %-encoding is a 400, not an uncaught URIError (500)
function decodePath(s) { try { return decodeURIComponent(s); } catch { throw httpErr(400, 'Bad Request: malformed URL encoding'); } }
function send(res, status, body, type = 'application/json; charset=utf-8') {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', (c) => { size += c.length; if (size > 5e6) { reject(httpErr(413, 'Body too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { const s = Buffer.concat(chunks).toString('utf8'); if (!s) return resolve({}); try { resolve(JSON.parse(s)); } catch { reject(httpErr(400, 'Invalid JSON')); } });
    req.on('error', reject);
  });
}
// ---------- file attachments (.docx / .txt / .md / .json) ----------
// POST /api/extract - raw file body (max 20 MB), file name in X-File-Name (URI-encoded).
// The extracted text is kept in memory (2 h) and referenced by id from /api/run { attachments: [id] }.
const ATTACH_MAX_BYTES = 20 * 1024 * 1024;
const ATTACH_MAX_CHARS = Number(ENV.ATTACH_MAX_CHARS) || 200000; // per file, injected into the prompt
const ATTACH_EXT = ['.docx', '.txt', '.md', '.json'];
const IMAGE_EXT = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' }; // reference images (Image Generator)
const attachments = new Map(); // id -> { name, size, chars, text, truncated, at }
function readRaw(req, max) {
  return new Promise((resolve, reject) => {
    const tooBig = () => httpErr(413, `File is too large (max ${Math.round(max / 1048576)} MB)`);
    if (Number(req.headers['content-length']) > max) { req.resume(); return reject(tooBig()); } // answer at once, discard the upload
    const chunks = []; let size = 0;
    // over the limit: keep draining (no destroy) so the client still receives the 413 message
    req.on('data', (c) => { size += c.length; if (size <= max) chunks.push(c); });
    req.on('end', () => (size > max ? reject(tooBig()) : resolve(Buffer.concat(chunks))));
    req.on('error', reject);
  });
}
const decodeEntities = (t) => t.replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n)).replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16))).replace(/&amp;/g, '&');
// mammoth HTML -> plain text that keeps the heading structure (# ... ######), lists and table rows
function docxHtmlToText(html) {
  return decodeEntities(String(html)
    .replace(/<img[^>]*>/gi, '')
    .replace(/<(td|th)[^>]*>([\s\S]*?)<\/\1>/gi, (_, tg, c) => c.replace(/<\/p>\s*<p[^>]*>/gi, ' / ').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim() + ' | ')
    .replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, (_, n, t) => `\n\n${'#'.repeat(+n)} ${t.replace(/<[^>]+>/g, '').trim()}\n\n`)
    .replace(/<li[^>]*>/gi, '\n- ').replace(/<tr[^>]*>/gi, '\n| ').replace(/<\/li>/gi, '').replace(/<table[^>]*>/gi, '\n\n').replace(/(<\/?(ul|ol)[^>]*>)/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|table|tr)>/gi, '\n')
    .replace(/<[^>]+>/g, ''))
    .replace(/[ \t]+\n/g, '\n').replace(/\n\n+(?=(- |\| ))/g, (m, k, i, all) => (new RegExp('(^|\\n)' + (k === '- ' ? '- ' : '\\| ') + '[^\\n]*$').test(all.slice(0, i)) ? '\n' : m)).replace(/\n{3,}/g, '\n\n').trim();
}
async function extractFile(name, buf) {
  const ext = path.extname(name).toLowerCase();
  if (!ATTACH_EXT.includes(ext)) throw httpErr(415, `Unsupported file type "${ext || name}". Allowed: ${ATTACH_EXT.join(', ')}`);
  if (ext === '.docx') {
    const mammoth = require('mammoth');
    try {
      const r = await mammoth.convertToHtml({ buffer: buf }, { convertImage: mammoth.images.imgElement(() => ({ src: '' })) });
      return docxHtmlToText(r.value);
    } catch (e) { throw httpErr(400, `Could not read the .docx file — it may be damaged or not a real Word document (${String(e.message).replace(/\s+/g, ' ').slice(0, 120)})`); }
  }
  const text = buf.toString('utf8').replace(/^﻿/, '');
  if (text.includes('�') && (text.match(/�/g) || []).length > text.length / 100) throw httpErr(400, 'The file is not valid UTF-8 text');
  return text;
}
async function handleExtract(req, res) {
  let name = String(req.headers['x-file-name'] || ''); try { name = decodeURIComponent(name); } catch {}
  name = path.basename(name).slice(0, 200);
  if (!name) throw httpErr(400, 'Missing file name');
  const ext = path.extname(name).toLowerCase();
  if (!ATTACH_EXT.includes(ext) && !IMAGE_EXT[ext]) throw httpErr(415, `Unsupported file type "${ext || name}". Allowed: ${[...ATTACH_EXT, ...Object.keys(IMAGE_EXT)].join(', ')}`);
  const buf = await readRaw(req, ATTACH_MAX_BYTES);
  if (!buf.length) throw httpErr(400, 'The file is empty');
  if (IMAGE_EXT[ext]) { // reference image: kept as base64, sent to the Image Generator, never pasted into text prompts
    const sig = buf.subarray(0, 12).toString('latin1');
    if (!(/^\x89PNG/.test(sig) || /^\xFF\xD8\xFF/.test(sig) || (sig.startsWith('RIFF') && sig.slice(8, 12) === 'WEBP'))) throw httpErr(400, 'The file is not a valid PNG / JPEG / WebP image');
    // keep a web copy so the chat can show the attached picture (public/storyboards/uploads/)
    const h = crypto.createHash('sha1').update(buf).digest('hex'), up = path.join(STORY_DIR, 'uploads'); fs.mkdirSync(up, { recursive: true });
    const fname = `${h.slice(0, 10)}-${name.replace(/\.[^.]+$/, '').replace(/[^\w.\-]+/g, '_').slice(0, 60)}${ext}`;
    if (!fs.existsSync(path.join(up, fname))) fs.writeFileSync(path.join(up, fname), buf);
    const url = `/storyboards/uploads/${fname}`;
    const id = uid('att'); attachments.set(id, { kind: 'image', name, size: buf.length, chars: 0, mime: IMAGE_EXT[ext], data: buf.toString('base64'), url, text: '', truncated: false, at: Date.now() });
    return send(res, 200, { id, name, size: buf.length, kind: 'image', chars: 0, truncated: false, url });
  }
  let text = (await extractFile(name, buf)).trim();
  if (!text) throw httpErr(400, 'No text could be extracted from the file');
  const chars = text.length, truncated = chars > ATTACH_MAX_CHARS;
  if (truncated) text = text.slice(0, ATTACH_MAX_CHARS) + `\n\n[… truncated: first ${ATTACH_MAX_CHARS} of ${chars} characters]`;
  const now = Date.now(); for (const [k, v] of attachments) if (now - v.at > 2 * 3600e3) attachments.delete(k);
  const id = uid('att'); attachments.set(id, { name, size: buf.length, chars, text, truncated, at: now });
  return send(res, 200, { id, name, size: buf.length, chars, truncated });
}
// ---- active chat files: attached once, sent with EVERY later panel message (single + workflow)
// until the chat is cleared or the file is removed from the bar. Persisted across restarts.
// Per project (each project keeps its own files while you switch between projects).
const sessionMeta = (P = cur()) => P.sessionFiles.map(({ text, data, ...m }) => ({ ...m, ...fileInfo({ text, data, ...m }),
  ...(m.source === 'external' ? (({ completeness, detail, fetchedAt }) => ({ completeness, completenessDetail: detail, fetchedAtSource: fetchedAt }))(externalFileInfo({ text, ...m })) : {}) }));
// how an active chat file is shown and downloaded, from its stored content only (any file name, any source):
//   preview  'json' (valid JSON text, shown formatted), 'text', 'image' (stored image bytes) or 'none' (download only)
//   mime     what the download is served as; downloadName: the file name the download gets
//   extracted: the stored content is text extracted from the uploaded file (e.g. .docx), not its original bytes
const TEXT_MIME = { '.json': 'application/json', '.md': 'text/markdown', '.txt': 'text/plain', '.csv': 'text/csv' };
const EXTRACTED_EXT = new Set(['.docx']);
// available: false = the entry is listed but its content was never stored (nothing can be shown or downloaded)
function fileInfo(f) {
  if (f.kind === 'image') {
    const has = typeof f.data === 'string' && f.data.length > 0, ok = has && Object.values(IMAGE_EXT).includes(f.mime);
    return { mime: ok ? f.mime : 'application/octet-stream', preview: ok ? 'image' : 'none', downloadName: f.name, extracted: false, available: has };
  }
  if (typeof f.text !== 'string') return { mime: 'text/plain', preview: 'none', downloadName: f.name, extracted: false, available: false };
  const ext = path.extname(String(f.name || '')).toLowerCase(), text = String(f.text ?? '');
  const extracted = EXTRACTED_EXT.has(ext);
  let preview = /[\x00-\x08\x0e-\x1f]/.test(text) ? 'none' : 'text';
  if (preview === 'text' && (ext === '.json' || /^\s*[[{]/.test(text))) { try { JSON.parse(text); preview = 'json'; } catch {} }
  return { mime: extracted ? 'text/plain' : (TEXT_MIME[ext] || 'text/plain'), preview, downloadName: extracted ? f.name + '.txt' : f.name, extracted, available: true };
}
// the stored content of one active chat file - exactly what runs receive (attachBlock: f.text; image runs: f.data)
function sessionFileOf(projectRef, id) {
  const P = projectRef ? findProj(projectRef) : cur(); if (!P) throw httpErr(404, 'Project not found');
  const file = proj(P.id).sessionFiles.find(x => x.id === id);
  if (!file) throw httpErr(404, 'File not found in this project (it was removed or replaced by a newer version)');
  if (!fileInfo(file).available) throw httpErr(410, `The content of "${file.name}" was not stored, so it cannot be shown or downloaded. Remove it and attach it again.`);
  return { P, file };
}
// Content-Disposition with an ASCII fallback and the exact UTF-8 name (RFC 6266 / 5987)
const dispositionOf = (type, name) => `${type}; filename="${String(name).replace(/[^\x20-\x7e]|["\\]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name)}`;
function sessionChanged(P = cur()) { writeJson(P.paths.files, P.sessionFiles); broadcast('session.files', { projectId: P.id, files: sessionMeta(P) }); }
function addSessionFile(attId, P = cur()) {
  const a = attachments.get(String(attId)); if (!a) throw httpErr(410, 'Attached file expired — please attach it again');
  P.sessionFiles = P.sessionFiles.filter(f => f.name !== a.name); // same name -> newer version replaces it
  P.sessionFiles.push({ id: String(attId), kind: a.kind || 'text', source: 'upload', name: a.name, size: a.size, chars: a.chars, truncated: a.truncated, text: a.text, ...(a.kind === 'image' ? { mime: a.mime, data: a.data, url: a.url } : {}), at: Date.now() });
  sessionChanged(P);
}
// text pushed straight into a project's active chat files (n8n "attach_file", the panel's "Attach as JSON").
// content: string, or any JSON value (pretty-printed). replace=false keeps an existing file of that name (409).
// source: 'api' (API / automation callers, the panel's JSON attach) or 'external' (pulled external context); origin: free text from the caller
function putSessionText(P, { filename, content, replace = true }, { source = 'api', origin = '' } = {}) {
  const name = path.basename(String(filename || '').replace(/\\/g, '/')).replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 120);
  if (!name || name === '.' || name === '..') throw httpErr(400, 'filename required');
  if (content === undefined || content === null) throw httpErr(400, 'content required');
  let text = typeof content === 'string' ? content : JSON.stringify(content, null, 2);
  if (!text.trim()) throw httpErr(400, 'content is empty');
  const old = P.sessionFiles.find(f => f.name === name);
  if (old && replace === false) throw httpErr(409, `"${name}" is already attached to this project (send replace: true to overwrite)`);
  const size = Buffer.byteLength(text), chars = text.length, truncated = chars > ATTACH_MAX_CHARS;
  if (truncated) text = text.slice(0, ATTACH_MAX_CHARS) + `\n\n[… truncated: first ${ATTACH_MAX_CHARS} of ${chars} characters]`;
  P.sessionFiles = P.sessionFiles.filter(f => f.name !== name);
  const f = { id: uid('att'), kind: 'text', source, ...(origin ? { origin: String(origin).slice(0, 80) } : {}), name, size, chars, truncated, text, at: Date.now() };
  P.sessionFiles.push(f); sessionChanged(P);
  return { id: f.id, name, size, chars, truncated, replaced: !!old };
}
// prepend attached files to the user's text (the format every employee sees)
function attachBlock(ids, extra = []) {
  // images -> Image Generator only; an entry whose content was never stored is not sent (startRun names it in the run)
  const files = [...extra, ...(Array.isArray(ids) ? ids : []).map(id => attachments.get(String(id))).filter(Boolean)].filter(f => f.kind !== 'image' && typeof f.text === 'string');
  if (!files.length) return { files, text: '' };
  const esc = (v) => String(v).replace(/[&"<>]/g, c => ({ '&': '&amp;', '"': '&quot;', '<': '&lt;', '>': '&gt;' })[c]);
  // an external-context file (Notion -> Attach) whose source reports a cut is marked and carries a warning; its content is unchanged
  const block = (f) => {
    const x = f.source === 'external' || f.completeness ? externalFileInfo(f) : null, c = f.completeness || (x && x.completeness) || '';
    const warn = c === 'incomplete' ? `ATTACHMENT WARNING - INCOMPLETE: the source of this file reports that its content is cut${x && x.detail ? ` (${x.detail})` : ''}. ` +
      'Information that is not shown may still exist at the source; do not treat its absence as evidence.\n' : '';
    return `<attached_file name="${esc(f.name)}"${c === 'incomplete' ? ' source_completeness="incomplete"' : ''}>\n${warn}${f.text}\n</attached_file>`;
  };
  return { files, text: `<project_context>\n${PROJECT_CONTEXT_NOTE}\n\n` + files.map(block).join('\n\n') + '\n</project_context>\n\n' };
}
// the header every run step sees in front of attached / active chat files (any file name, any mode)
const PROJECT_CONTEXT_NOTE = 'The files below are attached to this project. Treat them as authoritative project context, together with the user\'s request: ' +
  'rely on their facts, tasks, statuses and decisions instead of guessing, and do not contradict them unless the request asks for a change. ' +
  'If your work completes or advances tasks described in them, end your final output with a short "Progress" list (done / in progress / blocked) so the project record can be updated.';

// ---- web UI sessions: HttpOnly cookie, HMAC-signed (stateless; changing ADMIN_PASSWORD signs everyone out) ----
const SESSION_COOKIE = 'myteam_session';
const SESSION_DAYS = Number(ENV.SESSION_DAYS) > 0 ? Number(ENV.SESSION_DAYS) : 30;
const sessKey = () => crypto.createHash('sha256').update('myteam-session\0' + ENV.ADMIN_PASSWORD).digest();
const sign = (body) => crypto.createHmac('sha256', sessKey()).update(body).digest('base64url');
function makeSession() { const body = `${Date.now() + SESSION_DAYS * 864e5}.${crypto.randomBytes(9).toString('base64url')}`; return `${body}.${sign(body)}`; }
const safeEq = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
function validSession(tok) { const m = String(tok || '').match(/^(\d+)\.([\w-]+)\.([\w-]+)$/); return !!m && Number(m[1]) > Date.now() && safeEq(m[3], sign(`${m[1]}.${m[2]}`)); }
function cookieOf(req, name) { for (const c of String(req.headers.cookie || '').split(';')) { const i = c.indexOf('='); if (i > 0 && c.slice(0, i).trim() === name) { try { return decodeURIComponent(c.slice(i + 1).trim()); } catch { return ''; } } } return ''; } // malformed %-encoding = no cookie
function hasApiKey(req) { const h = req.headers['x-api-key'] || (req.headers.authorization || '').replace(/^Bearer\s+/i, ''); return !!h && safeEq(h, API_KEY); }
const authed = (req) => validSession(cookieOf(req, SESSION_COOKIE)) || hasApiKey(req);
const sessionCookie = (tok, maxAge) => `${SESSION_COOKIE}=${tok}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}`;
// login throttle: 8 wrong passwords per IP -> locked for 15 minutes
const loginFails = new Map();
function loginBlocked(ip) { const f = loginFails.get(ip); if (f && Date.now() - f.at > 15 * 60e3) { loginFails.delete(ip); return false; } return !!f && f.n >= 8; }
// CORS: same origin, plus CORS_ORIGINS=https://a.example,https://b.example in .env
const CORS_ORIGINS = String(ENV.CORS_ORIGINS || '').split(',').map(x => x.trim().replace(/\/+$/, '')).filter(Boolean);
function originAllowed(req) {
  const o = req.headers.origin; if (!o) return true;
  try { if (new URL(o).host === req.headers.host) return true; } catch {}
  return CORS_ORIGINS.includes(o.replace(/\/+$/, ''));
}
function checkKey(req) {
  const h = req.headers['x-api-key'] || (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const a = Buffer.from(String(h)), b = Buffer.from(API_KEY);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw httpErr(401, 'Invalid or missing X-API-Key');
}
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.svg': 'image/svg+xml' };
function serveFile(res, dir, rel) {
  const p = workspace.safeJoin(dir, rel); // no "../", no symlink out of dir
  if (!p || p === workspace.realish(dir)) return send(res, 403, { error: 'forbidden' });
  fs.readFile(p, (err, data) => { if (err) return send(res, 404, { error: 'not found' }); send(res, 200, data, MIME[path.extname(p).toLowerCase()] || 'application/octet-stream'); });
}
// ---- provider API keys (Gemini / OpenAI-compatible e.g. NVIDIA): "k1, k2, ..." -> round-robin + 429 retry ----
// Stored in data/state.json (gitignored); never sent back to the browser in full - only "••••abcd".
const KEY_TYPES = ['gemini', 'ollama', 'gemini-image'];
// NVIDIA NIM (integrate.api.nvidia.com ...): employees with an empty "API Keys" field use NVIDIA_API_KEY from .env (editable in Settings)
const isNvidiaUrl = (u) => { try { return /(^|\.)nvidia\.com$/i.test(new URL(String(u || '')).hostname); } catch { return false; } };
const empKeys = (emp) => emp.apiKey || (emp.type === 'gemini' ? ENV.GEMINI_API_KEYS || '' : '')
  || (emp.type === 'ollama' && isNvidiaUrl(emp.baseUrl) ? ENV.NVIDIA_API_KEY || '' : '');
// write one KEY=value line into .env (replace or append; the file stays private)
const nvidiaInfo = () => ({ nvidiaHasKey: !!ENV.NVIDIA_API_KEY, nvidiaKey: maskKeys(ENV.NVIDIA_API_KEY || ''), nvidiaKeyCount: parseKeys(ENV.NVIDIA_API_KEY || '').length,
  repoDirs: repoDirsList().map(([n, d]) => `${n}=${d}`).join('\n') });
const setEnvVar = (name, value) => setVar(name, value);
const maskKeys = (v) => parseKeys(v).map(k => '••••' + k.slice(-4)).join(', ');
// ↻ Test connection (sidebar): ready + latency / rate_limited / error. Never returns keys.
async function testEmployee(emp) {
  const t0 = Date.now(), ms = () => Date.now() - t0;
  const ok = (detail) => ({ status: 'ready', ms: ms(), detail });
  const httpFail = (status, body, what) => { let m = body; try { const j = JSON.parse(body); m = (j.error && (j.error.message || j.error.status || j.error)) || j.detail || j.message || body; } catch {}
    return Object.assign(new Error(`${what} HTTP ${status}: ${String(typeof m === 'string' ? m : JSON.stringify(m)).slice(0, 240)}`), { status }); };
  try {
    if (emp.type === 'provider') {
      const P = resolveProvider(emp.providerId); if (!P) throw new Error('Provider connection not found');
      if (!emp.model) throw new Error('No model selected');
      await adapterOf(P).ping({ conn: connOf(P), key: parseKeys(P.apiKey)[0], model: emp.model });
      return ok(`${emp.model} @ ${P.name}`);
    }
    if (emp.type === 'ollama') {
      const base = ollamaBase(state.settings, emp.baseUrl), host = (() => { try { return new URL(base).host; } catch { return base; } })();
      const key = parseKeys(empKeys(emp))[0];
      if (key) { // cloud OpenAI-compatible (NVIDIA...): a 1-token request checks key, model and quota
        const r = await fetch(base + '/chat/completions', { method: 'POST', signal: AbortSignal.timeout(25000),
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
          body: JSON.stringify({ model: emp.model, messages: [{ role: 'user', content: 'ping' }], max_tokens: 1, stream: false }) });
        const t = await r.text(); if (!r.ok) throw httpFail(r.status, t, host);
        return ok(`${emp.model} @ ${host}`);
      }
      const root = base.replace(/\/v1$/, '');
      const r = await fetch(root + '/api/tags', { signal: AbortSignal.timeout(8000) });
      if (!r.ok) throw httpFail(r.status, await r.text(), host);
      const names = ((await r.json()).models || []).map(m => m.name);
      if (emp.model && !names.some(n => n === emp.model || n === emp.model + ':latest')) throw new Error(`model "${emp.model}" is not installed on ${host}`);
      return ok(`${emp.model || '(no model)'} @ ${host}`);
    }
    if (emp.type === 'gemini-image') {
      const key = parseKeys(emp.apiKey || ENV.GEMINI_API_KEYS || ENV.GEMINI_API_KEY)[0];
      if (!key) throw new Error('No Gemini API key');
      const model = emp.model || CONNECTORS['gemini-image'].defaultModel;
      const api = imagegen.API_BASE;
      const r = await fetch(`${api}/models/${encodeURIComponent(model)}`, { headers: { 'x-goog-api-key': key }, signal: AbortSignal.timeout(15000) });
      if (!r.ok) throw httpFail(r.status, await r.text(), 'Gemini');
      return ok(`${model} (Gemini API)`);
    }
    const bin = state.settings.bins && state.settings.bins[emp.type];
    if (!bin) throw new Error(`${emp.type} CLI not found`);
    const v = await new Promise((res, rej) => execFile(bin, ['--version'], { timeout: 15000, env: childEnv() }, (e, out, err) => e ? rej(new Error(String(err || e.message).trim().slice(0, 240))) : res(String(out || err).trim().split('\n')[0])));
    return ok(`${v} · ${emp.model || 'default model'}`);
  } catch (e) {
    const msg = e.name === 'TimeoutError' ? 'timeout (no answer)' : (e.cause && e.cause.code) ? `${e.message} (${e.cause.code})` : e.message;
    return { status: e.status === 429 || /\b429\b|rate.?limit|too many requests|quota|resource.?exhausted/i.test(msg) ? 'rate_limited' : 'error', ms: ms(), detail: redactKeys(msg, parseKeys(emp.type === 'provider' ? (resolveProvider(emp.providerId) || {}).apiKey : empKeys(emp))).slice(0, 300) };
  }
}
function publicEmp(e) {
  if (!e) return e; const ki = empKeyInfo.get(e.id); if (ki) e = { ...e, keyInfo: ki }; // keyInfo: runtime only, never saved
  if (!e.apiKey) return e; const { apiKey, ...rest } = e; return { ...rest, apiKey: maskKeys(apiKey), apiKeyCount: parseKeys(apiKey).length }; }
function mergeKeys(input, oldVal) {
  const old = parseKeys(oldVal);
  return parseKeys(input).map(k => (k.startsWith('••••') ? old.find(o => o.endsWith(k.slice(4))) : k)).filter(Boolean).join(',');
}
function cleanEmp(b, old = {}) {
  const type = b.type || old.type;
  if (!CONNECTORS[type]) throw httpErr(400, 'Unknown type');
  const name = String(b.name ?? old.name ?? '').trim(); if (!name) throw httpErr(400, 'Name required');
  const out = { ...old, type, model: String(b.model ?? old.model ?? '').trim(), name, role: String(b.role ?? old.role ?? '').trim() };
  // optional per-employee System / Master Prompt (any type)
  const sp = String(b.systemPrompt ?? old.systemPrompt ?? '').trim();
  if (sp.length > 20000) throw httpErr(400, 'System prompt is too long (max 20000 chars)');
  if (sp) out.systemPrompt = sp; else delete out.systemPrompt;
  // optional per-employee server address (Ollama only); empty = panel default
  const bu = type === 'ollama' ? String(b.baseUrl ?? old.baseUrl ?? '').trim().replace(/\/+$/, '') : '';
  if (bu && !/^https?:\/\/[^\s/]+/i.test(bu)) throw httpErr(400, 'Base URL must start with http:// or https://');
  if (bu) out.baseUrl = bu; else delete out.baseUrl;
  // optional API keys, comma-separated (masked "••••abcd" entries keep the stored key)
  const ak = KEY_TYPES.includes(type) && b.apiKey !== undefined ? mergeKeys(b.apiKey, old.apiKey) : (KEY_TYPES.includes(type) ? old.apiKey || '' : '');
  if (ak.length > 5000) throw httpErr(400, 'Too many API keys');
  if (ak) out.apiKey = ak; else delete out.apiKey;
  // provider employees: a provider connection from Settings -> Providers (its key lives with the provider)
  if (type === 'provider') {
    const pid = String(b.providerId ?? old.providerId ?? ''); if (!findProvider(pid)) throw httpErr(400, 'Choose a provider');
    out.providerId = pid;
  } else delete out.providerId;
  // optional sampling settings (API employees only; empty = the provider's default). Agent CLIs ignore them: dropped, no error
  for (const [k, [lo, hi]] of Object.entries(SAMPLING_RANGES)) {
    const v = isApiEmp({ type }) ? samplingValue(k, b[k] !== undefined ? b[k] : old[k]) : undefined;
    if (Number.isNaN(v)) throw httpErr(400, `${k} must be a number from ${lo} to ${hi}`);
    if (v === undefined) delete out[k]; else out[k] = v;
  }
  // backups: undefined = keep, 'auto' / null = automatic, 'none' = never, [ids] = this order
  if (b.fallback !== undefined) {
    if (b.fallback === 'none') out.fallback = 'none';
    else if (Array.isArray(b.fallback) && b.fallback.length) out.fallback = [...new Set(b.fallback.map(String))].filter(id => id !== old.id && state.employees.some(e => e.id === id)).slice(0, 20);
    else delete out.fallback;
    if (Array.isArray(out.fallback) && !out.fallback.length) delete out.fallback;
  }
  // capability overrides: { native_tool_calling, agent_tools } true / false; null / '' / absent key = detected
  if (b.caps !== undefined) {
    const c = {};
    for (const k of ['native_tool_calling', 'agent_tools']) if (b.caps && typeof b.caps[k] === 'boolean') c[k] = b.caps[k];
    if (Object.keys(c).length) out.caps = c; else delete out.caps;
  }
  return out;
}
function runSummary(run) { return { runId: run.id, status: run.status, mode: run.mode, title: run.title, output: run.output, error: run.error, images: run.images.map(u => baseUrl() + u), messages: run.messages.filter(m => m.kind !== 'system').map(m => ({ name: m.name || 'user', type: m.type, text: m.text, images: (m.images || []).map(u => baseUrl() + u), status: m.status })) }; }

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname; const M = req.method;
  try {
    const origin = req.headers.origin, okOrigin = originAllowed(req);
    if (origin && okOrigin) { res.setHeader('Access-Control-Allow-Origin', origin); res.setHeader('Vary', 'Origin'); }
    if (M === 'OPTIONS') { if (okOrigin && origin) res.writeHead(204, { 'Access-Control-Allow-Headers': 'Content-Type, X-API-Key, Authorization', 'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,DELETE', 'Access-Control-Max-Age': '600' }); else res.writeHead(204); return res.end(); }
    // ---- auth: open = the login page shell + health + login/logout; /v1 and /api/n8n check the API key below; everything else needs a session (or the API key)
    if (p === '/api/health') return send(res, 200, { ok: true });
    if (p === '/api/session') return send(res, 200, { authenticated: authed(req), lang: state.settings.lang || 'en' });
    if (M === 'POST' && p === '/api/login') {
      const ip = req.socket.remoteAddress || '?';
      if (loginBlocked(ip)) throw httpErr(429, 'Too many attempts — try again in 15 minutes');
      const b = await readBody(req);
      if (!safeEq(crypto.createHash('sha256').update(String(b.password || '')).digest('hex'), crypto.createHash('sha256').update(ENV.ADMIN_PASSWORD).digest('hex'))) {
        const f = loginFails.get(ip) || { n: 0, at: Date.now() }; f.n++; f.at = Date.now(); loginFails.set(ip, f);
        log(`login failed from ${ip}`); throw httpErr(401, 'Wrong password');
      }
      loginFails.delete(ip); log(`login ok from ${ip}`);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Set-Cookie': sessionCookie(makeSession(), SESSION_DAYS * 86400) });
      return res.end('{"ok":true}');
    }
    if (M === 'POST' && p === '/api/logout') { res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Set-Cookie': sessionCookie('', 0) }); return res.end('{"ok":true}'); }
    const keyRoute = p.startsWith('/v1/') || p.startsWith('/api/n8n/');
    if (!keyRoute && !(M === 'GET' && (p === '/' || p === '/index.html'))) {
      if (!authed(req)) throw httpErr(401, 'Login required');
      if (M !== 'GET' && !okOrigin) throw httpErr(403, 'Cross-origin request refused');
    }
    if (M === 'GET' && (p === '/' || p === '/index.html')) return serveFile(res, PUBLIC_DIR, 'index.html');
    if (M === 'GET' && p.startsWith('/output/')) return serveFile(res, OUTPUT_DIR, decodePath(p.slice(8)));
    if (M === 'GET' && p.startsWith('/storyboards/')) return serveFile(res, STORY_DIR, decodePath(p.slice(13)));
    { const mz = M === 'GET' && p.match(/^\/api\/msg-zip\/([\w-]+)\.zip$/); // ZIP of exactly one message's (unique) images
      if (mz) {
        let msg = null; const runs = allRuns(); for (let i = runs.length - 1; i >= 0 && !msg; i--) msg = runs[i].messages.find(x => x.id === mz[1]) || null;
        if (!msg || !(msg.images || []).length) throw httpErr(404, 'No images for this message');
        const files = [], hs = new Set(), names = new Set();
        for (const u of msg.images) {
          const w = String(u).match(/^\/(storyboards|output)\/(.+)$/); if (!w) continue;
          let rel; try { rel = decodeURIComponent(w[2]); } catch { continue; }
          const base = w[1] === 'output' ? OUTPUT_DIR : STORY_DIR, f = path.normalize(path.join(base, rel));
          if (!f.startsWith(base + path.sep)) continue;
          let data; try { data = fs.readFileSync(f); } catch { continue; }
          const h = sha256(data); if (hs.has(h)) continue; hs.add(h);
          let name = path.basename(f); for (let k = 2; names.has(name); k++) name = path.basename(f, path.extname(f)) + `_${k}` + path.extname(f);
          names.add(name); files.push({ name, data });
        }
        if (!files.length) throw httpErr(404, 'Image files not found');
        const zip = imagegen.zipStore(files);
        res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename="images-${mz[1]}.zip"`, 'Content-Length': zip.length });
        return res.end(zip);
      } }
    { const zm = M === 'GET' && p.match(/^\/api\/storyboards\/([\w-]+)\.zip$/); // download a whole storyboard (chapter) as ZIP
      if (zm) {
        const dir = path.join(STORY_DIR, zm[1]); let names = [];
        try { names = fs.readdirSync(dir).filter(f => /^scene_\d+\.(png|jpe?g|webp)$/i.test(f)).sort(); } catch {}
        if (!names.length) throw httpErr(404, 'Storyboard not found');
        const zip = imagegen.zipStore(names.map(n => ({ name: `${zm[1]}/${n}`, data: fs.readFileSync(path.join(dir, n)) })));
        res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename="storyboard-${zm[1]}.zip"`, 'Content-Length': zip.length });
        return res.end(zip);
      } }

    // ---- n8n / external API (requires key) ----
    if (p.startsWith('/api/n8n/')) {
      checkKey(req);
      if (M === 'GET' && p === '/api/n8n/status') return send(res, 200, {
        ok: true, server: baseUrl(), employees: state.employees.map(e => ({ id: e.id, name: e.name, role: e.role, type: e.type, model: e.model, status: e.status })),
        chains: state.chains.map(c => ({ id: c.id, name: c.name, steps: c.steps.length })), running: [...active.values()].map(r => ({ runId: r.id, mode: r.mode, title: r.title })) });
      if (M === 'POST' && p === '/api/n8n/trigger') {
        const b = await readBody(req);
        const action = b.action || b.mode;
        if (action === 'attach_file') { // no LLM run: store the content in the project's active chat files
          const ref = b.project === undefined || b.project === '' ? DEFAULT_PID : b.project;
          const P = findProj(ref); if (!P) throw httpErr(404, 'Project not found: ' + ref);
          const file = putSessionText(proj(P.id), b);
          return send(res, 200, { ok: true, project: { id: P.id, name: P.name }, file });
        }
        const map = { employee: 'single', single: 'single', workflow: 'workflow', chain: 'workflow', manager: 'manager', debate: 'debate' };
        const mode = map[action]; if (!mode) throw httpErr(400, 'action must be one of: employee, workflow, manager, debate, attach_file');
        const params = { ...b, mode, employee: b.employee || b.employeeId || b.employeeName, chain: b.chain || b.chainId, manager: b.manager || b.managerId, input: b.input ?? b.text ?? b.prompt };
        delete params.contextDocs; delete params.contextInfo; // set by the server only
        if (mode === 'manager') params.goal = b.goal || params.input;
        if (mode === 'workflow' && !params.chain) throw httpErr(400, 'chain (id or name) required');
        const { run, done } = startRun(params, 'n8n');
        if (b.wait === false) return send(res, 202, { runId: run.id, status: 'running', poll: `${baseUrl()}/api/n8n/runs/${run.id}` });
        await done; return send(res, run.status === 'done' ? 200 : 500, runSummary(run));
      }
      const mr = p.match(/^\/api\/n8n\/runs\/([\w-]+)$/);
      if (M === 'GET' && mr) { const run = allRuns().find(r => r.id === mr[1]); if (!run) throw httpErr(404, 'run not found'); return send(res, 200, runSummary(run)); }
      throw httpErr(404, 'not found');
    }

    // ---- OpenAI-compatible API (requires key: Authorization: Bearer or X-API-Key) ----
    if (p === '/v1/models' || p === '/v1/chat/completions') {
      checkKey(req);
      if (M === 'GET' && p === '/v1/models') return send(res, 200, { object: 'list', data: [
        { id: OAI_MODEL, object: 'model', created: 1764806400, owned_by: 'crew-proxy' },
        ...state.chains.map(c => ({ id: `chain:${c.name}`, object: 'model', created: 1764806400, owned_by: 'crew-proxy' })),
      ] });
      if (M === 'POST' && p === '/v1/chat/completions') return await oaiChat(req, res);
      throw httpErr(405, 'method not allowed');
    }

    // ---- panel API ----
    if (M === 'GET' && p === '/api/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
      res.write('retry: 2000\n\n'); clients.add(res); req.on('close', () => clients.delete(res)); return;
    }
    if (M === 'GET' && p === '/api/state') return send(res, 200, {
      employees: state.employees.map(publicEmp), ...nvidiaInfo(), projects: projectsInfo(), sessionFiles: sessionMeta(), chains: state.chains, settings: state.settings, providers: state.providers.map(publicProvider), providerCatalog: catalog.publicCatalog(), webhookSecretSet: !!ENV.WEBHOOK_SECRET, notion: notionInfo(), selfRepo: SELF_REPO, setupCompleted: state.setupCompleted !== false, apiKeySet: !!API_KEY, apiKey: '••••••••', host: HOST, baseUrl: baseUrl(), lanIp: LOCAL_ONLY ? '' : lanIp(), port: PORT,
      warnings: costWarnings(), types: Object.values(CONNECTORS).map(c => ({ type: c.type, label: c.label, defaultModel: c.defaultModel })), running: [...active.keys()] });
    // ---- provider connections ----
    if (M === 'GET' && p === '/api/providers/catalog') return send(res, 200, { presets: catalog.publicCatalog() });
    if (p === '/api/providers') {
      if (M === 'GET') return send(res, 200, { providers: state.providers.map(publicProvider) });
      if (M === 'POST') {
        const b = await readBody(req), pv = cleanProvider(b);
        state.providers.push(pv); if (typeof b.apiKey === 'string' && b.apiKey.trim()) provKeys.set(pv.id, mergeKeys(b.apiKey, ''));
        saveState(); broadcast('state', {}); log(`provider added: ${pv.name} (${pv.preset})`); return send(res, 200, publicProvider(pv));
      }
    }
    if (M === 'POST' && p === '/api/providers/models') { // unsaved form: models for the entered URL / key
      const P = draftProvider(await readBody(req));
      return send(res, 200, await discoverModels(CONNECTORS.provider, { provider: P }, true)); // an explicit button: always asks
    }
    if (M === 'POST' && p === '/api/providers/test') return send(res, 200, await testProvider(draftProvider(await readBody(req))));
    { const pm = p.match(/^\/api\/providers\/([\w-]+)(\/models|\/test)?$/);
      if (pm) {
        const i = state.providers.findIndex(x => x.id === pm[1]); if (i < 0) throw httpErr(404, 'provider not found');
        if (M === 'GET' && pm[2] === '/models') return send(res, 200, await discoverModels(CONNECTORS.provider, { provider: resolveProvider(pm[1]) }, url.searchParams.get('refresh') === '1'));
        if (M === 'POST' && pm[2] === '/test') return send(res, 200, await testProvider(resolveProvider(pm[1])));
        if (M === 'PUT' && !pm[2]) {
          const b = await readBody(req), old = state.providers[i], pv = cleanProvider(b, old);
          if (resetConnection(old, pv.preset)) provKeys.set(pv.id, mergeKeys(typeof b.apiKey === 'string' ? b.apiKey : '', ''));
          else if (typeof b.apiKey === 'string') provKeys.set(pv.id, mergeKeys(b.apiKey, provKeys.get(pv.id)));
          state.providers[i] = pv;
          saveState(); broadcast('state', {}); log(`provider updated: ${pv.name}`); return send(res, 200, publicProvider(pv));
        }
        if (M === 'DELETE' && !pm[2]) {
          const users = state.employees.filter(e => e.providerId === pm[1]).map(e => e.name);
          if (users.length) throw httpErr(409, `In use by: ${users.join(', ')} — change those employees first`);
          provKeys.del(pm[1]); const [gone] = state.providers.splice(i, 1); saveState(); broadcast('state', {}); log(`provider removed: ${gone.name}`); return send(res, 200, { ok: true });
        }
      } }
    // models of an employee form. GET: cached list (?refresh=1 asks the provider again); POST .../verify: one tiny
    // generation request per key for { model }, the only proof that a key may run it
    if ((M === 'GET' && p === '/api/models') || (M === 'POST' && p === '/api/models/verify')) {
      const b = M === 'POST' ? await readBody(req) : Object.fromEntries(url.searchParams);
      const c = CONNECTORS[b.type]; if (!c) throw httpErr(400, 'Unknown type');
      const ctx = { settings: state.settings };
      if (c.type === 'provider') { ctx.provider = resolveProvider(b.provider); if (!ctx.provider) return send(res, 200, { models: [], error: 'Choose a provider' }); }
      else {
        const bu = String(b.baseUrl || '').trim();
        if (bu && !/^https?:\/\//i.test(bu)) return send(res, 200, { models: [], error: 'Base URL must start with http:// or https://' });
        // keys for the model list: newly typed ones (X-Provider-Key header) or the stored ones of emp=<id>
        const se = findEmp(b.emp || ''); let hk = String(req.headers['x-provider-key'] || ''); try { hk = decodeURIComponent(hk); } catch {}
        ctx.baseUrl = bu; ctx.apiKey = (hk ? mergeKeys(hk, se && se.apiKey) : (se ? se.apiKey || '' : '')) || (isNvidiaUrl(bu) ? ENV.NVIDIA_API_KEY || '' : '');
      }
      if (M === 'GET') return send(res, 200, await discoverModels(c, ctx, b.refresh === '1'));
      const model = String(b.model || '').trim(), spec = c.discovery && c.discovery(ctx);
      if (!model || !spec || spec.canVerify === false || (spec.aliases || []).includes(model)) throw httpErr(400, 'Access to this model cannot be verified');
      return send(res, 200, await discovery.verify(spec, model));
    }
    if (M === 'POST' && p === '/api/employees') { const e = { id: uid('emp'), status: 'idle', note: '', ...cleanEmp(await readBody(req)) }; state.employees.push(e); saveState(); broadcast('state', {}); return send(res, 200, publicEmp(e)); }
    let m;
    if (M === 'GET' && (m = p.match(/^\/api\/employees\/([\w-]+)\/fallback$/))) { // resolved backup order (preview / check)
      const emp = findEmp(m[1]); if (!emp) throw httpErr(404, 'not found');
      const plan = fallbackPlan(emp); return send(res, 200, { mode: plan.mode, order: plan.list.map(e => ({ id: e.id, name: e.name, type: e.type })) });
    }
    if (M === 'POST' && (m = p.match(/^\/api\/employees\/([\w-]+)\/test$/))) {
      const emp = findEmp(m[1]); if (!emp) throw httpErr(404, 'not found');
      const r = await testEmployee(emp); log(`test ${emp.name}: ${r.status} ${r.ms}ms`); return send(res, 200, r);
    }
    if ((m = p.match(/^\/api\/employees\/([\w-]+)$/))) {
      const i = state.employees.findIndex(e => e.id === m[1]); if (i < 0) throw httpErr(404, 'not found');
      if (M === 'PUT') { state.employees[i] = cleanEmp(await readBody(req), state.employees[i]); saveState(); broadcast('state', {}); return send(res, 200, publicEmp(state.employees[i])); }
      if (M === 'DELETE') { state.employees.splice(i, 1); saveState(); broadcast('state', {}); return send(res, 200, { ok: true }); }
    }
    if (M === 'POST' && p === '/api/chains') {
      const b = await readBody(req); const name = String(b.name || '').trim(); if (!name) throw httpErr(400, 'Name required');
      const steps = (b.steps || []).filter(s => s.employeeId).map(s => ({ employeeId: s.employeeId, instruction: String(s.instruction || ''), ...(s.useClientTools ? { useClientTools: true } : {}), ...wf.cleanStepOptions(s) }));
      let ch = b.id && state.chains.find(c => c.id === b.id);
      if (ch) { Object.assign(ch, { name, steps }); delete ch.template; } else { ch = { id: uid('chain'), name, steps }; state.chains.push(ch); }
      // the workflow's external-context policy: kept when the caller does not send the field (older panels / API callers)
      if (b.contextPolicy !== undefined) { const cp = wf.cleanContextPolicy(b.contextPolicy); if (cp) ch.contextPolicy = cp; else delete ch.contextPolicy; }
      saveState(); broadcast('state', {}); return send(res, 200, ch);
    }
    if (M === 'POST' && p === '/api/chains/import') {
      // a workflow JSON (the export format, or the older { name, steps: [{ employeeName | employee | employeeId, instruction }] })
      // -> saved; the same name replaces the existing chain. Fields that cannot be kept are returned as warnings.
      const r = importChainDoc(await readBody(req));
      return send(res, 200, { ...r.chain, warnings: r.warnings });
    }
    if ((m = p.match(/^\/api\/chains\/([\w-]+)\/export$/)) && M === 'GET') {
      const ch = state.chains.find(c => c.id === m[1]); if (!ch) throw httpErr(404, 'Chain not found');
      const doc = exportChainDoc(ch), body = Buffer.from(JSON.stringify(doc, null, 2) + '\n', 'utf8');
      const fname = (String(ch.name).replace(/[\\/:*?"<>|\x00-\x1f]+/g, ' ').trim().slice(0, 80) || 'workflow') + '.workflow.json';
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': body.length, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
        ...(url.searchParams.get('download') === '1' ? { 'Content-Disposition': dispositionOf('attachment', fname) } : {}) });
      return res.end(body);
    }
    if ((m = p.match(/^\/api\/chains\/([\w-]+)$/)) && M === 'DELETE') { state.chains = state.chains.filter(c => c.id !== m[1]); saveState(); broadcast('state', {}); return send(res, 200, { ok: true }); }
    if (M === 'PUT' && p === '/api/settings') {
      const b = await readBody(req);
      const oldLang = state.settings.lang;
      for (const k of ['lang', 'ollamaUrl', 'webhookUrl']) if (typeof b[k] === 'string') state.settings[k] = b[k].trim();
      if (state.settings.lang !== oldLang) relocalizeBlankMemories(state.settings.lang);
      if (typeof b.globalPrompt === 'string') { if (b.globalPrompt.length > 20000) throw httpErr(400, 'Global prompt is too long (max 20000 chars)'); state.settings.globalPrompt = b.globalPrompt.trim(); }
      for (const k of ['useMemory', 'autoMemory', 'localFallback', 'autoFallback', 'webhookLegacyFailed', 'notionOff']) if (typeof b[k] === 'boolean') state.settings[k] = b[k];
      // routing: employees / workflows by id ('' = not configured); an unknown id is refused, never replaced
      const idOf = (k, ok) => { if (typeof b[k] !== 'string') return; const v = b[k].trim(); if (v && !ok(v)) throw httpErr(400, `${k}: not found`); state.settings[k] = v; };
      idOf('toolExecutor', (v) => canToolTurn(state.employees.find(e => e.id === v)));
      idOf('continueManager', (v) => state.employees.some(e => e.id === v && textCapable(e)));
      idOf('continueChain', (v) => v === 'manager' || state.chains.some(c => c.id === v));
      if (typeof b.managerRules === 'string') { if (b.managerRules.length > 20000) throw httpErr(400, 'Manager rules are too long (max 20000 chars)'); state.settings.managerRules = b.managerRules.trim(); }
      const int = (k, lo, hi) => { if (b[k] === undefined) return; const n = Number(b[k]); if (!Number.isInteger(n) || n < lo || n > hi) throw httpErr(400, `${k}: ${lo}-${hi}`); state.settings[k] = n; };
      int('managerMaxSteps', 1, 20); int('maxToolRounds', 1, 200);
      if (b.auxRouting && typeof b.auxRouting === 'object') { // auxiliary requests (see DEFAULT_SETTINGS.auxRouting)
        const x = b.auxRouting, cur = { ...DEFAULT_SETTINGS.auxRouting, ...(state.settings.auxRouting || {}) };
        if (typeof x.employee === 'string') { const v = x.employee.trim(); if (v && !state.employees.some(e => e.id === v && textCapable(e))) throw httpErr(400, 'auxRouting.employee: not found'); cur.employee = v; }
        if (x.maxTokens !== undefined) { const n = Number(x.maxTokens); if (!Number.isInteger(n) || n < 0 || n > 4096) throw httpErr(400, 'auxRouting.maxTokens: 0-4096'); cur.maxTokens = n; }
        if (x.patterns !== undefined) {
          const list = (Array.isArray(x.patterns) ? x.patterns : String(x.patterns).split('\n')).map(v => String(v).trim()).filter(Boolean).slice(0, 20);
          for (const v of list) { if (v.length > 300) throw httpErr(400, 'auxRouting.patterns: max 300 chars each'); try { new RegExp(v, 'i'); } catch { throw httpErr(400, `auxRouting.patterns: invalid regular expression: ${v}`); } }
          cur.patterns = list;
        }
        state.settings.auxRouting = cur;
      }
      if (Array.isArray(b.webhookEvents)) state.settings.webhookEvents = WEBHOOK_EVENTS.filter(e => b.webhookEvents.includes(e));
      if (Array.isArray(b.fallbackOrder)) state.settings.fallbackOrder = [...new Set(b.fallbackOrder.map(String))].filter(id => state.employees.some(e => e.id === id)).slice(0, 20);
      let newSecret; // signing secret: "generate" -> new random secret (returned once), "" -> signing off
      if (typeof b.webhookSecret === 'string') {
        const v = b.webhookSecret === 'generate' ? (newSecret = crypto.randomBytes(24).toString('base64url')) : b.webhookSecret.trim();
        if (v && v.length < 16) throw httpErr(400, 'Signing secret: at least 16 characters');
        if (v !== (ENV.WEBHOOK_SECRET || '')) { setVar('WEBHOOK_SECRET', v); log(`webhook signing ${v ? 'secret set' : 'turned off'}`); }
      }
      res.newWebhookSecret = newSecret;
      if (b.summarizer && (b.summarizer.type === '' || CONNECTORS[b.summarizer.type])) state.settings.summarizer = { type: b.summarizer.type, model: b.summarizer.type ? String(b.summarizer.model || '') : '' };
      if (b.redetect) state.settings.bins = detectBins();
      if (typeof b.repoDirs === 'string') { // "Name=/abs/path" per line -> NOTION_REPO_DIRS in .env
        const pairs = parseRepoDirs(b.repoDirs);
        for (const [n, d] of pairs) { try { structure.assertLocalDir(d); } catch (e) { throw httpErr(400, `${n}: ${e.message}`); } }
        const v = pairs.map(([n, d]) => `${n.replace(/[=;]/g, '')}=${d}`).join(';');
        if (v !== (ENV.NOTION_REPO_DIRS || '')) { setEnvVar('NOTION_REPO_DIRS', v); log(`project repos updated: ${pairs.length}`); }
      }
      if (typeof b.nvidiaKey === 'string') { // ••••abcd entries keep the stored key; empty = remove from .env
        const v = mergeKeys(b.nvidiaKey, ENV.NVIDIA_API_KEY || '');
        if (v !== (ENV.NVIDIA_API_KEY || '')) { setEnvVar('NVIDIA_API_KEY', v); log(`NVIDIA_API_KEY ${v ? 'updated (' + parseKeys(v).length + ' key(s))' : 'removed'} via Settings`); }
      }
      saveState(); return send(res, 200, { ...state.settings, ...nvidiaInfo(), webhookSecretSet: !!ENV.WEBHOOK_SECRET, ...(res.newWebhookSecret ? { webhookSecret: res.newWebhookSecret } : {}) });
    }
    if (p === '/api/memory') {
      if (M === 'GET') return send(res, 200, { project: projReg.active, content: readMemory() });
      if (M === 'PUT') { const b = await readBody(req); const pid = b.project && projReg.list.some(x => x.id === b.project) ? b.project : projReg.active;
        fs.writeFileSync(proj(pid).paths.memory, String(b.content ?? ''), 'utf8'); broadcast('memory.updated', { projectId: pid }); return send(res, 200, { ok: true }); }
    }
    if (M === 'POST' && p === '/api/memory/commit') {
      const b = await readBody(req);
      const run = b.runId ? allRuns().find(r => r.id === b.runId) : [...cur().history].reverse().find(r => r.status !== 'running');
      return send(res, 200, await commitMemory(run));
    }
    if (M === 'POST' && p === '/api/extract') return await handleExtract(req, res);
    if (p === '/api/session-files') {
      if (M === 'GET') { const ref = url.searchParams.get('project'), P = ref ? findProj(ref) : cur(); if (!P) throw httpErr(404, 'Project not found');
        return send(res, 200, { projectId: P.id, files: sessionMeta(proj(P.id)) }); }
      if (M === 'POST') { const b = await readBody(req); // projectId: the project the upload started in (a switch mid-upload must not move it)
        const P = b.projectId ? findProj(b.projectId) : cur(); if (!P) throw httpErr(404, 'Project not found');
        const Q = proj(P.id);
        if (b.filename !== undefined) { const file = putSessionText(Q, b); return send(res, 200, { projectId: Q.id, file, files: sessionMeta(Q) }); }
        addSessionFile(b.id, Q); return send(res, 200, { projectId: Q.id, files: sessionMeta(Q) }); }
      if (M === 'DELETE') { cur().sessionFiles = []; sessionChanged(); return send(res, 200, { files: [] }); }
    }
    // one active chat file: metadata + its stored content (preview), or the content itself (download / inline image).
    // Same access as the rest of /api (session or API key); the file must belong to the given project (default: the open one).
    { const fm = p.match(/^\/api\/session-files\/([\w-]+)(\/content)?$/);
      if (fm && M === 'GET') {
        const { P, file } = sessionFileOf(url.searchParams.get('project'), fm[1]);
        const info = fileInfo(file), { text, data, ...meta } = file;
        if (!fm[2]) return send(res, 200, { projectId: P.id, file: { ...meta, ...info }, content: file.kind === 'image' ? null : String(text ?? '') });
        const body = file.kind === 'image' ? Buffer.from(String(data || ''), 'base64') : Buffer.from(String(text ?? ''), 'utf8');
        const inline = url.searchParams.get('download') !== '1' && info.preview === 'image';
        res.writeHead(200, { 'Content-Type': info.mime + (file.kind === 'image' ? '' : '; charset=utf-8'), 'Content-Length': body.length,
          'Content-Disposition': dispositionOf(inline ? 'inline' : 'attachment', info.downloadName), 'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'none'; sandbox", 'Cache-Control': 'no-store' });
        return res.end(body);
      } }
    { const sm = p.match(/^\/api\/session-files\/([\w-]+)$/);
      if (sm && M === 'DELETE') { const P = cur(); P.sessionFiles = P.sessionFiles.filter(f => f.id !== sm[1]); sessionChanged(P); return send(res, 200, { files: sessionMeta() }); } } // await: errors must reach the catch below
    if (M === 'POST' && p === '/api/run') {
      const b = await readBody(req); delete b.contextDocs; delete b.contextInfo; // set by the server only
      // the workflow's context policy (the editor sends it with the steps) -> the project's attached external files
      const policy = runContextPolicy(b, { text: b.input });
      const files = await prepareRunFiles(b, 'panel', policy);
      const blockers = wf.contextBlockers(files.docs, policy);
      if (blockers.length) throw httpErr(409, contextBlockedText(blockers, policy));
      if (files.docs.length || policy.freshness !== 'cache' || policy.requireComplete || policy.maxAgeHours) b.contextInfo = { policy, documents: files.docs };
      const { run } = startRun(b, 'panel'); return send(res, 200, { runId: run.id });
    }
    if (M === 'POST' && p === '/api/stop') {
      const b = await readBody(req); let n = 0;
      for (const r of active.values()) if (!b.runId || r.id === b.runId) { r.ctrl.abort(); n++; }
      return send(res, 200, { stopped: n });
    }
    if (p === '/api/history') {
      if (M === 'GET') return send(res, 200, cur().history.slice(-30));
      if (M === 'DELETE') { const P = cur(); P.history = P.history.filter(r => active.has(r.id)); saveHistory(); P.sessionFiles = []; sessionChanged(P); broadcast('history.cleared', { projectId: P.id }); return send(res, 200, { ok: true }); }
    }
    // ---- Notion cache (Settings + the "save?" button in the chat) ----
    if (M === 'POST' && p === '/api/notion/push') { // manual only (panel button / API); runs never push on their own
      const b = await readBody(req);
      const P = b.projectId ? findProj(b.projectId) : projReg.list.find(x => x.id === projReg.active); if (!P) throw httpErr(404, 'Project not found');
      if (b.summary != null && typeof b.summary !== 'string') throw httpErr(400, 'summary must be a string'); // optional override of the latest output
      const summary = String(b.summary || '').trim();
      if (summary.length > PUSH_MAX) throw httpErr(400, `summary is too long (max ${PUSH_MAX} characters)`);
      const Q = proj(P.id), missing = pushMissing(Q);
      if (missing.length) return send(res, 400, { error: missing.includes('NOTION_PAGE_ID')
        ? 'Notion push has no target page: attach a context file that holds a Notion page id, or set NOTION_PAGE_ID (or NOTION_PUSH_URL) in .env and restart.'
        : 'Notion push is not configured: set NOTION_PUSH_URL (n8n webhook) or NOTION_TOKEN (+ NOTION_PAGE_ID) in .env and restart.', missing, configured: false });
      const r = await notionPush(Q, { summary });
      log(`notion push <- ${P.name} (${r.destination})`);
      return send(res, 200, { ok: true, projectId: P.id, ...r });
    }
    if (M === 'GET' && p === '/api/notion/projects') return send(res, 200, await notionProjects({ force: url.searchParams.get('refresh') === '1' }));
    if (M === 'POST' && p === '/api/notion/attach') { // pull Notion -> <project>/notion-context.json (active chat files)
      const b = await readBody(req);
      const P = b.projectId ? findProj(b.projectId) : projReg.list.find(x => x.id === projReg.active); if (!P) throw httpErr(404, 'Project not found');
      const name = String(b.name || '').trim().slice(0, 120);
      const r = await notionPull(name, b.notionId ? String(b.notionId).slice(0, 200) : '');
      const file = putSessionText(proj(P.id), { filename: b.filename || 'notion-context.json', replace: b.replace !== false,
        content: { source: r.source, name: name || undefined, ...(b.notionId ? { notionId: String(b.notionId).slice(0, 200) } : {}), fetchedAt: new Date().toISOString(), data: r.data } }, { source: 'external', origin: r.source });
      const info = externalFileInfo(proj(P.id).sessionFiles.find(f => f.name === file.name) || {});
      log(`notion attach -> ${P.name}/${file.name} (${r.source}, ${file.chars} chars, ${info.completeness}${info.detail ? ': ' + info.detail : ''})`);
      return send(res, 200, { projectId: P.id, source: r.source, file: { ...file, completeness: info.completeness, detail: info.detail }, files: sessionMeta(proj(P.id)) });
    }
    if (p === '/api/notion-cache' && M === 'GET') return send(res, 200, { items: listNotionCache(), repoFile: path.relative(ROOT, REPO_NOTION_FILE) });
    if (M === 'POST' && (p === '/api/notion-cache/save' || p === '/api/notion-cache/sync')) {
      const name = String((await readBody(req)).name || '').trim(); if (!name) throw httpErr(400, 'name required');
      if (p.endsWith('/save')) {
        const pd = notionPending.get(pk(name)); if (!pd) { if (readNotionCache(name)) return send(res, 200, { ok: true, already: true }); throw httpErr(404, 'Nothing fetched for this project yet — ask about it again'); }
        return send(res, 200, { ok: true, written: writeNotionCache(pd.name, pd, pd.fetchedAt), completeness: pd.completeness || 'unknown' });
      }
      const r = await fetchNotionReport(name, { force: true }); if (!r.report) throw httpErr(502, `Notion (n8n) did not return a report for this project${r.error ? ': ' + r.error : ''}`);
      return send(res, 200, { ok: true, written: writeNotionCache(name, r), completeness: r.completeness, detail: wf.completenessDetail(r.meta) });
    }
    if (M === 'GET' && p === '/api/structure') return send(res, 200, { project: projReg.active, items: listStructures() });
    if (M === 'GET' && p === '/api/structure/view') { const r = readStructure(String(url.searchParams.get('name') || '')); if (!r) throw httpErr(404, 'No snapshot'); const { index, ...rest } = r.data; return send(res, 200, rest); }
    if (M === 'POST' && (p === '/api/structure/refresh' || p === '/api/structure/check')) {
      const name = String((await readBody(req)).name || '').trim(); if (!name) throw httpErr(400, 'name required');
      const r = await ensureStructure(name, projReg.active, { refresh: p.endsWith('/refresh') });
      return send(res, 200, { ok: true, status: r.status, diff: r.diff, files: r.data.stats.files, ms: r.data.scanMs });
    }
    if (M === 'DELETE' && p === '/api/structure') { const name = String((await readBody(req)).name || '').trim(); if (!name) throw httpErr(400, 'name required'); deleteStructure(name); return send(res, 200, { ok: true }); }
    if (M === 'DELETE' && p === '/api/notion-cache/all') { // "Clear all Notion caches": panel copies + docs/notion_cache.json entries; repo structure snapshots stay
      const names = listNotionCache().filter(it => it.status === 'cached' || it.status === 'pending').map(it => it.name);
      for (const n of names) deleteNotionCache(n);
      return send(res, 200, { cleared: names.length, notion: notionInfo() });
    }
    if (M === 'DELETE' && p === '/api/notion-cache') { const name = String((await readBody(req)).name || '').trim(); if (!name) throw httpErr(400, 'name required'); deleteNotionCache(name); return send(res, 200, { ok: true }); }
    // ---- projects / workspaces ----
    if (p === '/api/projects' && M === 'GET') return send(res, 200, projectsInfo());
    if (p === '/api/projects' && M === 'POST') {
      const _pb = await readBody(req); const name = String(_pb.name || '').replace(/\s+/g, ' ').trim().slice(0, 60); if (!name) throw httpErr(400, 'Project name is empty');
      const repo = await validRepo(_pb.repo);
      const id = uid('prj'); projReg.list.push({ id, name, createdAt: now(), ...(repo ? { repo } : {}), uiState: migrations.uiStateFrom({ mode: 'single' }) }); projReg.active = id; proj(id); saveProjects();
      log(`project created: ${name} (${id})`); broadcast('project', projectsInfo()); return send(res, 200, projectsInfo());
    }
    if (p === '/api/projects/switch' && M === 'POST') {
      const id = String((await readBody(req)).id || ''); if (!projReg.list.some(x => x.id === id)) throw httpErr(404, 'Project not found');
      projReg.active = id; proj(id); saveProjects(); broadcast('project', projectsInfo()); return send(res, 200, projectsInfo());
    }
    { const pm = p.match(/^\/api\/projects\/([\w-]+)(\/ui)?$/);
      if (pm && pm[1] !== 'switch') {
        const meta = projReg.list.find(x => x.id === pm[1]); if (!meta) throw httpErr(404, 'Project not found');
        if (pm[2]) { // the composer's saved inputs / last workflow for this project
          const f = proj(meta.id).paths.ui;
          // no ui.json yet (new project): only its uiState (mode 'single'), never another project's leftovers
          if (M === 'GET') { const u = readJson(f, null), us = meta.uiState || migrations.uiStateFrom({});
            return send(res, 200, { ...(u || { sEmp: us.selectedEmployeeId, chainSel: us.selectedChainId, mEmp: us.managerEmployeeId, dA: us.debateEmployeeIds[0], dB: us.debateEmployeeIds[1], dJ: us.debateJudgeId }), mode: (u && u.mode) || us.mode }); }
          if (M === 'PUT') { const b = await readBody(req); const txt = JSON.stringify(b || {}); if (txt.length > 400000) throw httpErr(413, 'UI state too large');
            fs.mkdirSync(path.dirname(f), { recursive: true }); writeJson(f, b || {});
            const us = migrations.uiStateFrom(b); if (JSON.stringify(us) !== JSON.stringify(meta.uiState)) { meta.uiState = us; saveProjects(); }
            return send(res, 200, { ok: true }); }
        } else if (M === 'PATCH') {
          const pb = await readBody(req); const name = String(pb.name || '').replace(/\s+/g, ' ').trim().slice(0, 60); if (!name) throw httpErr(400, 'Project name is empty');
          if (typeof pb.repo === 'string') { const repo = await validRepo(pb.repo); if (repo) meta.repo = repo; else delete meta.repo; }
          meta.name = name; saveProjects(); broadcast('project', projectsInfo()); return send(res, 200, projectsInfo());
        } else if (M === 'DELETE') {
          if (meta.id === DEFAULT_PID) throw httpErr(400, 'The default project cannot be deleted');
          if ([...active.values()].some(r => r.projectId === meta.id)) throw httpErr(409, 'This project has a running task — stop it first');
          // not erased: its data folder moves to data/projects/_deleted/ (restorable); generated images / outputs stay on disk
          const P = proj(meta.id); clearTimeout(histTimer); for (const Q of loadedProjects.values()) { try { writeJson(Q.paths.history, Q.history.slice(-60)); } catch {} }
          const trash = path.join(PROJ_DIR, '_deleted'); fs.mkdirSync(trash, { recursive: true });
          try { fs.renameSync(P.paths.dir, path.join(trash, `${meta.id}-${Date.now()}`)); } catch (e) { log('project archive failed: ' + e.message); }
          fs.writeFileSync(path.join(trash, `${meta.id}.name.txt`), meta.name, 'utf8');
          loadedProjects.delete(meta.id); projReg.list = projReg.list.filter(x => x.id !== meta.id);
          if (projReg.active === meta.id) projReg.active = DEFAULT_PID;
          saveProjects(); log(`project deleted (archived): ${meta.name} (${meta.id})`); broadcast('project', projectsInfo()); return send(res, 200, projectsInfo());
        }
      } }
    if (M === 'POST' && p === '/api/setup/complete') { state.setupCompleted = true; saveState(); broadcast('state', {}); return send(res, 200, { ok: true }); }
    if (M === 'POST' && p === '/api/templates/reset') { // "Reset to Demo Templates": replaces only template items
      if (active.size) throw httpErr(409, 'A run is in progress — stop it first');
      const usedByUser = new Set(state.chains.filter(c => !c.template).flatMap(c => c.steps.map(st => st.employeeId)));
      const keep = state.employees.filter(e => !e.template || usedByUser.has(e.id));
      for (const e of keep) if (e.template) delete e.template; // a template employee used in your own workflow becomes yours
      const st = templates.buildStarter({ bins: state.settings.bins, ENV, skipCliTypes: [...new Set(keep.map(e => e.type))] });
      const uniq = (list, taken) => { const names = new Set(taken.map(x => x.name.toLowerCase()));
        for (const x of list) { let n = x.name, k = 2; while (names.has(n.toLowerCase())) n = `${x.name} ${k++}`; x.name = n; names.add(n.toLowerCase()); } };
      const userChains = state.chains.filter(c => !c.template);
      uniq(st.employees, keep); uniq(st.chains, userChains);
      state.employees = [...keep, ...st.employees]; state.chains = [...userChains, ...st.chains];
      saveState(); broadcast('state', {}); log(`templates reset: ${st.employees.length} employees, ${st.chains.length} workflows`);
      if (st.endpoint === 'ollama') refineStarterModels(st.employees);
      return send(res, 200, { employees: st.employees.map(e => e.name), chains: st.chains.map(c => c.name), endpoint: st.endpoint });
    }
    if (M === 'POST' && p === '/api/key/rotate') { // new LOCAL_API_KEY -> returned ONCE; old key stops working immediately
      const k = crypto.randomBytes(24).toString('hex'); setEnvVar('LOCAL_API_KEY', k); API_KEY = k; log('LOCAL_API_KEY rotated');
      return send(res, 200, { apiKey: k });
    }
    if (M === 'POST' && p === '/api/webhook/test') return send(res, 200, await postWebhook({ event: 'test', message: 'Hello from CrewProxy' }));
    throw httpErr(404, 'not found');
  } catch (e) {
    if (!res.headersSent) send(res, e.status || 500, { error: e.message });
    if (!e.status) log('error', p, e.stack || e.message);
  }
});
server.requestTimeout = 0; // long n8n waits
server.headersTimeout = 60000;
// safety net: a stray rejected promise must never take the whole panel down
process.on('unhandledRejection', (e) => log('unhandledRejection: ' + ((e && e.stack) || e)));
// starter Ollama employees: if the default model is not installed, use one that is
async function refineStarterModels(list) {
  for (const e of list.filter(x => x.type === 'ollama' && !x.baseUrl && x.model === templates.DEFAULT_OLLAMA_MODEL)) {
    const m = await templates.pickOllamaModel(state.settings.ollamaUrl, e.model);
    if (m !== e.model) { log(`starter ${e.name}: ${e.model} not installed → ${m}`); e.model = m; }
  }
  saveState(); broadcast('state', {});
}
server.listen(PORT, HOST, () => {
  if (SEEDED && SEEDED.endpoint === 'ollama') refineStarterModels(SEEDED.employees);
  log(`CrewProxy panel on ${HOST}:${PORT} → ${baseUrl()}${LOCAL_ONLY ? ' (local only; set HOST=0.0.0.0 for LAN access)' : ''}`);
  if (ADMIN_GENERATED) log(`\n==================================================\n  First boot: web UI password generated\n  ADMIN_PASSWORD=${ENV.ADMIN_PASSWORD}\n  (stored in ${ADMIN_WHERE}; set ADMIN_PASSWORD in .env and restart to change it)\n==================================================`);
  log(`data: ${DATA_DIR} · agents work in: ${WORKDIR}`);
  { const leak = instructionSources(isolatedDir()); log(`client-workspace runs work in: ${ISOLATED_DIR}${leak.length ? ` — WARNING: instructions would load from ${leak.join(', ')} (set CLIENT_ISOLATED_DIR)` : ''}`); }
  log('bins', JSON.stringify(state.settings.bins));
  const w = costWarnings(); if (w.length) log('WARNING: paid API keys found in environment:', w.join(', '));
});
