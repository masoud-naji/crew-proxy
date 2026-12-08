'use strict';
// ---------- configuration: one loaded object for the whole app ----------
// Sources, lowest → highest precedence:
//   1. <repo>/.env                      (optional; your hand-written settings)
//   2. the real process environment      (systemd Environment=, docker -e / env_file, shell exports)
//   3. DATA_DIR/secrets.json             (values the app generated or changed: LOCAL_API_KEY, ADMIN_PASSWORD,
//                                         keys saved from Settings — only used when .env is missing or read-only)
// Every module reads ENV from here; nothing else reads process.env for settings.
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const ENV_FILE = path.join(ROOT, '.env');
const KEY_RE = /^[A-Z][A-Z0-9_]*$/;

function parseEnvFile(file) {
  const out = {};
  let txt = ''; try { txt = fs.readFileSync(file, 'utf8'); } catch { return out; }
  for (const line of txt.split('\n')) {
    const m = line.match(/^\s*(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (m) out[m[1]] = m[2].replace(/^(["'])(.*)\1$/, '$2');
  }
  return out;
}
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const expandHome = (p) => String(p).replace(/^~(?=\/|$)/, os.homedir());

const ENV = {};
Object.assign(ENV, parseEnvFile(ENV_FILE));
for (const [k, v] of Object.entries(process.env)) if (KEY_RE.test(k) && v !== undefined && v !== '') ENV[k] = v;

// DATA_DIR: everything the app writes (state, history, projects, memory, secrets, default workspace)
const DATA_DIR = path.resolve(ROOT, expandHome(ENV.DATA_DIR || 'data'));
fs.mkdirSync(DATA_DIR, { recursive: true });
const SECRETS_FILE = path.join(DATA_DIR, 'secrets.json');
const secrets = readJson(SECRETS_FILE) || {};
for (const [k, v] of Object.entries(secrets)) if (KEY_RE.test(k) && typeof v === 'string') ENV[k] = v;

function envWritable() {
  try { fs.accessSync(ENV_FILE, fs.constants.W_OK); return true; } catch { return false; }
}
function writeSecrets(obj) {
  const tmp = SECRETS_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, SECRETS_FILE); try { fs.chmodSync(SECRETS_FILE, 0o600); } catch {}
}
// Persist a generated / changed value. An existing, writable .env keeps it (classic local install);
// otherwise (no .env, read-only code folder, containers) it goes to DATA_DIR/secrets.json (mode 600).
// Returns the file it was written to. An empty value removes the variable.
function setVar(name, value) {
  if (!KEY_RE.test(name)) throw new Error('bad variable name');
  value = value == null ? '' : String(value);
  const cur = readJson(SECRETS_FILE) || {};
  let where;
  if (envWritable()) {
    const lines = fs.readFileSync(ENV_FILE, 'utf8').split('\n').filter((l, i, a) => !(i === a.length - 1 && l === ''));
    const i = lines.findIndex(l => new RegExp(`^\\s*(?:export\\s+)?${name}\\s*=`).test(l));
    if (value) { if (i >= 0) lines[i] = `${name}=${value}`; else lines.push(`${name}=${value}`); } else if (i >= 0) lines.splice(i, 1);
    fs.writeFileSync(ENV_FILE, lines.join('\n') + '\n', { mode: 0o600 }); try { fs.chmodSync(ENV_FILE, 0o600); } catch {}
    if (name in cur) { delete cur[name]; writeSecrets(cur); } // a stale copy would shadow .env
    where = ENV_FILE;
  } else {
    if (value) cur[name] = value; else delete cur[name];
    writeSecrets(cur); where = SECRETS_FILE;
  }
  if (value) ENV[name] = value; else delete ENV[name];
  return where;
}
const num = (name, def) => (Number(ENV[name]) > 0 ? Number(ENV[name]) : def);

module.exports = { ROOT, ENV, ENV_FILE, DATA_DIR, SECRETS_FILE, setVar, num, expandHome };
