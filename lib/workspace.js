'use strict';
// ---------- workspace scoping + path-traversal protection ----------
// • safeJoin(root, rel): resolves a user/URL-supplied relative path inside root; follows symlinks (realpath of the
//   deepest existing part) so neither "../" nor a symlink can escape. Returns the absolute path or null.
// • isInside(root, p): lexical containment check (no filesystem access).
// • assertAgentDir(dir): an agent working folder must be a real directory and not "/", the home folder itself or a system folder.
const fs = require('fs');
const os = require('os');
const path = require('path');

const isInside = (root, p) => { const r = path.resolve(root), x = path.resolve(p); return x === r || x.startsWith(r + path.sep); };

function realish(p) { // realpath of the deepest existing ancestor + the not-yet-existing rest
  let cur = path.resolve(p); const rest = [];
  for (;;) {
    try { return path.join(fs.realpathSync(cur), ...rest.reverse()); }
    catch { const up = path.dirname(cur); if (up === cur) return path.resolve(p); rest.push(path.basename(cur)); cur = up; }
  }
}

function safeJoin(root, rel) {
  rel = String(rel == null ? '' : rel);
  if (rel.includes('\0')) return null;
  const base = realish(root);
  const abs = path.resolve(base, '.' + path.sep + rel.replace(/^[/\\]+/, ''));
  if (!isInside(base, abs)) return null;
  const real = realish(abs);
  return isInside(base, real) ? real : null;
}

const SYSTEM_DIRS = ['/', '/bin', '/boot', '/dev', '/etc', '/lib', '/lib64', '/proc', '/root', '/run', '/sbin', '/sys', '/usr', '/var', '/opt', '/srv', '/tmp', '/home', '/mnt', '/media'];
function assertAgentDir(dir) {
  const d = realish(dir);
  if (SYSTEM_DIRS.includes(d) || d === realish(os.homedir())) throw new Error(`Refusing to use ${d} as the agents' working folder — choose a project folder (AGENT_WORKDIR)`);
  fs.mkdirSync(d, { recursive: true });
  if (!fs.statSync(d).isDirectory()) throw new Error(`${d} is not a directory`);
  return d;
}

module.exports = { isInside, safeJoin, assertAgentDir, realish };
