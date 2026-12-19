'use strict';
// Optional git verification for workflow runs: snapshots of the working tree (tracked, already-modified and untracked
// files, with a content hash) and the difference between two snapshots. Read-only: `git --no-optional-locks status`
// never rewrites .git/index, and nothing is ever reverted. Zero dependencies.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const hashOf = (buf) => crypto.createHash('sha256').update(buf).digest('hex').slice(0, 24);
// content hash + a whitespace-insensitive hash (only to FLAG whitespace-only edits; they still count as changes)
function fileHashes(abs) {
  try {
    const st = fs.lstatSync(abs);
    if (st.isSymbolicLink()) { const t = 'link:' + fs.readlinkSync(abs); return { hash: hashOf(t), wsHash: hashOf(t) }; }
    if (!st.isFile()) return { hash: null, wsHash: null };
    const buf = fs.readFileSync(abs);
    return { hash: hashOf(buf), wsHash: hashOf(buf.toString('latin1').replace(/\s+/g, '')) };
  } catch { return { hash: null, wsHash: null }; } // deleted
}
// `git status --porcelain=v1 -z`: "XY path\0", renames/copies "XY new\0old\0"
function parsePorcelainZ(out) {
  const parts = String(out || '').split('\0'); const files = [];
  for (let i = 0; i < parts.length; i++) {
    const e = parts[i]; if (e.length < 4) continue;
    const code = e.slice(0, 2); files.push({ path: e.slice(3), code });
    if (code[0] === 'R' || code[0] === 'C') i++; // skip the old name
  }
  return files;
}
// -> { root, files: [{ path, code, hash, wsHash }] } or null when dir is not inside a git work tree / git is missing
function captureGitState(dir) {
  if (!dir) return null;
  const git = (args) => execFileSync('git', ['--no-optional-locks', ...args], { cwd: dir, encoding: 'utf8', timeout: 20000, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    const root = git(['rev-parse', '--show-toplevel']).trim();
    const files = parsePorcelainZ(git(['status', '--porcelain=v1', '-z', '--untracked-files=all']))
      .map(f => ({ ...f, ...fileHashes(path.join(root, f.path)) }));
    return { root, files };
  } catch { return null; }
}
// what changed between two snapshots -> [{ path, change: added|modified|deleted|reverted, preExisting, whitespaceOnly }]
function diffGitStates(pre, post) {
  if (!pre || !post) return [];
  const a = new Map(pre.files.map(f => [f.path, f])), b = new Map(post.files.map(f => [f.path, f]));
  const out = [];
  for (const [p, x] of b) {
    const y = a.get(p);
    if (y && y.code === x.code && y.hash === x.hash) continue;
    const change = x.hash === null ? 'deleted' : !y && x.code === '??' ? 'added' : 'modified';
    out.push({ path: p, change, preExisting: !!y, whitespaceOnly: !!(y && y.hash && x.hash && y.hash !== x.hash && y.wsHash === x.wsHash) });
  }
  for (const p of a.keys()) if (!b.has(p)) out.push({ path: p, change: 'reverted', preExisting: true, whitespaceOnly: false }); // back to HEAD
  return out.sort((x, y) => x.path.localeCompare(y.path));
}
// run-level summary: pre-existing changes vs changes made during the run
function summarizeGit(start, end) {
  if (!start || !end) return { enabled: false };
  const changes = diffGitStates(start, end);
  return {
    enabled: true, root: start.root,
    preExisting: start.files.map(f => f.path).sort(),
    currentRun: changes,
    modifiedAgain: changes.filter(c => c.preExisting && c.change !== 'reverted').map(c => c.path),
    // a whitespace-only edit is still a change: it is not treated as semantically equivalent (indentation can matter)
    whitespaceOnly: changes.filter(c => c.whitespaceOnly).map(c => c.path),
  };
}

module.exports = { captureGitState, diffGitStates, summarizeGit, parsePorcelainZ };
