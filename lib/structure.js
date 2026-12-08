'use strict';
// Project structure scanner — a fast, deterministic snapshot of a repository (no model, no network):
// root path, directory/file tree, entry points, manifest, one-line summary per source module, and a
// size/mtime index used to detect new / changed / removed files cheaply.
//
// Safety:
//  • secrets are never listed nor opened (.env*, keys, credentials, .ssh, …; .env.example is fine)
//  • node_modules, .git, dist, build artifacts are skipped
//  • symlinks are not followed; other mounted filesystems below the root are skipped
//  • a root on a network / remote filesystem (NFS, SMB/CIFS, sshfs, xrdp drive redirection, any FUSE) is refused
//  • contents are read only from source files (first comment / exported names) and README / package.json
//
// Used in-process (require) or as a CLI the server runs in a child process (timeout, no event-loop stall):
//   node lib/structure.js <root> [--project NAME] [--index-only]   → JSON on stdout
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const IGNORE_DIRS = new Set(['node_modules', '.git', '.hg', '.svn', 'dist', 'build', 'out', '.next', '.nuxt', '.svelte-kit', '.turbo', '.cache', '.parcel-cache',
  'coverage', '.nyc_output', '__pycache__', '.venv', 'venv', 'env', 'target', '.idea', '.gradle', '.pytest_cache', '.mypy_cache', '.tox',
  'bower_components', 'vendor', '.terraform', '.serverless', '.vercel', '.netlify', 'tmp', '.tmp',
  '.ssh', '.gnupg', '.aws', '.azure', '.kube', '.docker', 'thinclient_drives']);
const SECRET_RE = /^\.env(?!\.(example|sample|template|dist)$)|\.(pem|key|p12|pfx|jks|keystore|kdbx|ovpn|gpg|asc)$|^id_(rsa|dsa|ecdsa|ed25519)|^\.?(npmrc|netrc|pgpass|htpasswd|git-credentials)$|credential|secret|service[-_]?account.*\.json$|\.tfstate(\.backup)?$/i;
const ARTIFACT_RE = /\.(log|tmp|swp|map|min\.js|lock)$|^(\.DS_Store|Thumbs\.db)$|\.tsbuildinfo$/i;
const SRC_EXT = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.vue', '.svelte', '.py', '.go', '.rs', '.java', '.kt', '.rb', '.php', '.cs', '.swift', '.c', '.cc', '.cpp', '.h', '.sh']);
const CONFIG_RE = /^(package\.json|tsconfig(\..+)?\.json|jsconfig\.json|vite\.config\.\w+|next\.config\.\w+|nuxt\.config\.\w+|svelte\.config\.\w+|astro\.config\.\w+|webpack\.config\.\w+|rollup\.config\.\w+|tailwind\.config\.\w+|postcss\.config\.\w+|eslint\.config\.\w+|\.eslintrc(\.\w+)?|\.prettierrc(\.\w+)?|babel\.config\.\w+|jest\.config\.\w+|vitest\.config\.\w+|playwright\.config\.\w+|Dockerfile|docker-compose(\.\w+)?\.ya?ml|compose\.ya?ml|Makefile|pyproject\.toml|requirements(-\w+)?\.txt|setup\.py|Pipfile|Cargo\.toml|go\.mod|pom\.xml|build\.gradle(\.kts)?|composer\.json|Gemfile|manifest\.json|app\.json|vercel\.json|netlify\.toml|\.env\.example|[\w.-]+\.service|README(\.\w+)?|CLAUDE\.md|AGENTS\.md|MEMORY\.md)$/i;
const ENTRY_RE = /^(index|main|server|app|cli)\.(m?[jt]sx?|cjs|py|go|rs)$/i;
const OWN_FILES = new Set(['docs/project_structure.json', 'docs/notion_cache.json']);
const PER_DIR = 30;        // entries listed per directory in the tree (rest summarized)
const MAX_NODES = 1500;    // tree lines cap
const MAX_INDEX = 20000;   // files tracked for change detection
const MAX_MODULES = 120;
const NET_FS_RE = /^(nfs4?|cifs|smb3?|smbfs|sshfs|9p|davfs|ceph|glusterfs|afs|ncpfs|lustre|beegfs|fuse(\..*)?|fuseblk)$/i;

// ---- filesystem guard ----
function mountOf(p) {
  let best = { dir: '/', type: '' };
  try {
    for (const line of fs.readFileSync('/proc/mounts', 'utf8').split('\n')) {
      const [, dir, type] = line.split(' '); if (!dir) continue;
      const d = dir.replace(/\\040/g, ' ');
      if ((p === d || p.startsWith(d.endsWith('/') ? d : d + '/')) && d.length >= best.dir.length) best = { dir: d, type };
    }
  } catch {}
  return best;
}
// throws when the path is not a local directory we may scan
function assertLocalDir(p) {
  if (!path.isAbsolute(p)) throw new Error(`Path must be absolute: ${p}`);
  let real; try { real = fs.realpathSync(p); } catch { throw new Error(`Folder not found: ${p}`); }
  if (!fs.statSync(real).isDirectory()) throw new Error(`Not a directory: ${p}`);
  const m = mountOf(real);
  if (NET_FS_RE.test(m.type)) throw new Error(`Refused: ${p} is on a network / remote filesystem (${m.type} at ${m.dir})`);
  if (real === '/' || /^\/(proc|sys|dev|run|boot|etc|usr|bin|sbin|lib|var)(\/|$)/.test(real)) throw new Error(`Refused: system folder ${real}`);
  return real;
}

// ---- walk (shared by full scan and the quick index) ----
function walkRepo(root, onFile, onDir) {
  const rootDev = fs.statSync(root).dev; const skipped = { mounts: [], secrets: 0, artifacts: 0 };
  const rec = (dir, rel, depth) => {
    let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    const keep = [];
    for (const e of ents) {
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) {
        if (IGNORE_DIRS.has(e.name)) continue;
        const abs = path.join(dir, e.name);
        try { if (fs.lstatSync(abs).dev !== rootDev) { skipped.mounts.push(rel ? `${rel}/${e.name}` : e.name); continue; } } catch { continue; }
        keep.push(e);
      } else if (e.isFile()) {
        if (OWN_FILES.has(rel ? `${rel}/${e.name}` : e.name)) continue; // the panel's own cache copies (would change the fingerprint on every save)
        if (SECRET_RE.test(e.name)) { skipped.secrets++; continue; }
        if (ARTIFACT_RE.test(e.name)) { skipped.artifacts++; continue; }
        keep.push(e);
      }
    }
    keep.sort((a, b) => (b.isDirectory() - a.isDirectory()) || a.name.localeCompare(b.name));
    if (onDir) onDir(dir, rel, depth, keep);
    for (const e of keep) {
      const r = rel ? `${rel}/${e.name}` : e.name, abs = path.join(dir, e.name);
      if (e.isDirectory()) { if (depth < 12) rec(abs, r, depth + 1); }
      else onFile(abs, r, depth, e.name);
    }
  };
  rec(root, '', 0);
  return skipped;
}

// size+mtime per file → fingerprint (cheap: no file contents)
function quickIndex(rootIn) {
  const root = assertLocalDir(rootIn);
  const index = {}; let n = 0;
  walkRepo(root, (abs, rel) => { if (n >= MAX_INDEX) return; try { const s = fs.statSync(abs); index[rel] = `${s.size}:${Math.round(s.mtimeMs)}`; n++; } catch {} });
  return { root, index, fingerprint: hashIndex(index), files: n };
}
function hashIndex(index) { return crypto.createHash('sha1').update(Object.keys(index).sort().map(k => k + '=' + index[k]).join('\n')).digest('hex'); }
function diffIndex(a = {}, b = {}) {
  const added = [], removed = [], changed = [];
  for (const k of Object.keys(b)) { if (!(k in a)) added.push(k); else if (a[k] !== b[k]) changed.push(k); }
  for (const k of Object.keys(a)) if (!(k in b)) removed.push(k);
  return { added, removed, changed };
}

function firstSummary(file) {
  let txt = '';
  try { const fd = fs.openSync(file, 'r'); const b = Buffer.alloc(4096); const n = fs.readSync(fd, b, 0, 4096, 0); fs.closeSync(fd); txt = b.subarray(0, n).toString('utf8'); } catch { return ''; }
  for (const l of txt.split('\n').slice(0, 40)) {
    const m = l.match(/^\s*(?:\/\/+|#(?!!)|\/\*+|\*|"""|''')\s*(.{8,})$/);
    if (m && !/eslint|@ts-|prettier|use strict|copyright|license|^-+$|^=+$/i.test(m[1])) return m[1].replace(/\*\/\s*$|"""|'''/g, '').trim().slice(0, 140);
  }
  const names = [...txt.matchAll(/(?:export\s+(?:default\s+)?(?:async\s+)?(?:function|class|const|let|interface|type)\s+|^(?:async\s+)?function\s+|^class\s+|^def\s+|^func\s+|module\.exports\s*=\s*\{\s*)([A-Za-z_$][\w$]*)/gm)].map(m => m[1]);
  return names.length ? 'defines ' + [...new Set(names)].slice(0, 6).join(', ') : '';
}

function scanRepo(rootIn, { project = '' } = {}) {
  const t0 = Date.now();
  const root = assertLocalDir(rootIn);
  const stats = { dirs: 0, files: 0, bytes: 0, byExt: {} };
  const entryPoints = [], configs = [], modules = [], index = {};
  const children = new Map(); // rel dir → kept entries (for the tree)
  const skipped = walkRepo(root, (abs, rel, depth, name) => {
    stats.files++; const ext = path.extname(name).toLowerCase() || '(none)'; stats.byExt[ext] = (stats.byExt[ext] || 0) + 1;
    try { const s = fs.statSync(abs); stats.bytes += s.size; if (Object.keys(index).length < MAX_INDEX) index[rel] = `${s.size}:${Math.round(s.mtimeMs)}`; } catch {}
    if (CONFIG_RE.test(name) && depth <= 2) configs.push(rel);
    if (ENTRY_RE.test(name) && depth <= 2) entryPoints.push(rel);
    if (SRC_EXT.has(ext) && modules.length < MAX_MODULES && depth <= 5) modules.push({ path: rel, summary: firstSummary(abs) });
  }, (dir, rel, depth, keep) => {
    children.set(rel, keep);
    for (const e of keep) if (e.isDirectory()) { stats.dirs++; if (depth === 0 && /^(src|docs|app|lib|packages|apps|server|api|public|scripts|tests?)$/i.test(e.name)) entryPoints.push(e.name + '/'); }
  });
  // tree text
  const lines = []; let truncated = false;
  const draw = (rel, prefix) => {
    const ents = children.get(rel) || []; const shown = ents.slice(0, PER_DIR), hidden = ents.slice(PER_DIR);
    shown.forEach((e, i) => {
      if (lines.length >= MAX_NODES) { truncated = true; return; }
      const last = i === shown.length - 1 && !hidden.length;
      lines.push(`${prefix}${last ? '└── ' : '├── '}${e.name}${e.isDirectory() ? '/' : ''}`);
      if (e.isDirectory()) draw(rel ? `${rel}/${e.name}` : e.name, prefix + (last ? '    ' : '│   '));
    });
    if (hidden.length) {
      const ex = {}; for (const e of hidden) { const k = e.isDirectory() ? 'dirs' : (path.extname(e.name).toLowerCase() || 'files'); ex[k] = (ex[k] || 0) + 1; }
      lines.push(`${prefix}└── … +${hidden.length} more (${Object.entries(ex).map(([k, v]) => `${v}× ${k}`).join(', ')})`);
    }
  };
  draw('', '');
  let manifest = null;
  try {
    const pj = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    manifest = { type: 'package.json', name: pj.name, version: pj.version, description: pj.description, main: pj.main, bin: pj.bin,
      scripts: pj.scripts, dependencies: Object.keys(pj.dependencies || {}), devDependencies: Object.keys(pj.devDependencies || {}) };
    if (pj.main) entryPoints.push(pj.main);
  } catch {}
  if (!manifest) for (const f of ['pyproject.toml', 'Cargo.toml', 'go.mod', 'composer.json']) if (fs.existsSync(path.join(root, f))) { manifest = { type: f }; break; }
  let readme = '';
  for (const f of ['README.md', 'README', 'readme.md']) { try { readme = fs.readFileSync(path.join(root, f), 'utf8').split('\n').map(l => l.replace(/^#+\s*/, '').trim()).filter(Boolean).slice(0, 3).join(' · ').slice(0, 300); break; } catch {} }
  const topExt = Object.entries(stats.byExt).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([k, v]) => `${k} ${v}`).join(', ');
  return {
    version: 2, project, root, scannedAt: new Date().toISOString(), scanMs: Date.now() - t0, scanner: 'crew-proxy lib/structure.js (no model, no network)',
    ignoredDirs: [...IGNORE_DIRS], skipped: { secretFiles: skipped.secrets, artifactFiles: skipped.artifacts, otherMounts: skipped.mounts },
    stats: { ...stats, topExtensions: topExt },
    manifest, readme, entryPoints: [...new Set(entryPoints)], configFiles: configs, modules,
    tree: lines.join('\n'), treeTruncated: truncated,
    fingerprint: hashIndex(index), index,
  };
}

// compact text for prompts (root path, layout, entry points; trims the rest)
function compactStructure(s, maxChars = 7000) {
  const head = [
    `Repository root (absolute path): ${s.root}`,
    `Scanned: ${s.scannedAt} — ${s.stats.files} files, ${s.stats.dirs} dirs (${s.stats.topExtensions}); not listed: node_modules, .git, dist/build artifacts, secret files (.env, keys)`,
    s.manifest ? `Manifest: ${s.manifest.type}${s.manifest.name ? ` ${s.manifest.name}@${s.manifest.version || ''}` : ''}${s.manifest.description ? ' — ' + s.manifest.description : ''}` +
      (s.manifest.scripts ? `; scripts: ${Object.keys(s.manifest.scripts).join(', ')}` : '') + (s.manifest.dependencies && s.manifest.dependencies.length ? `; deps: ${s.manifest.dependencies.slice(0, 15).join(', ')}` : '') : '',
    s.readme ? `README: ${s.readme}` : '',
    s.entryPoints.length ? `Entry points: ${s.entryPoints.join(', ')}` : '',
    s.configFiles.length ? `Config / manifest files: ${s.configFiles.slice(0, 25).join(', ')}` : '',
  ].filter(Boolean).join('\n');
  const mods = s.modules.filter(m => m.summary).slice(0, 40).map(m => `- ${m.path}: ${m.summary}`).join('\n');
  let tree = s.tree;
  const budget = maxChars - head.length - Math.min(mods.length, 2500) - 200;
  if (tree.length > budget) tree = tree.slice(0, Math.max(800, budget)).replace(/\n[^\n]*$/, '') + '\n… (tree truncated; full snapshot in Project Memory / docs/project_structure.json)';
  return `${head}\n\nFile tree:\n${tree}${mods ? `\n\nModules:\n${mods.slice(0, 2500)}` : ''}`;
}

module.exports = { scanRepo, quickIndex, diffIndex, compactStructure, assertLocalDir, IGNORE_DIRS, SECRET_RE };

// ---- CLI (run by the server in a child process) ----
if (require.main === module) {
  const args = process.argv.slice(2);
  const root = args.find(a => !a.startsWith('--')); const pi = args.indexOf('--project');
  try {
    const out = args.includes('--index-only') ? quickIndex(root) : scanRepo(root, { project: pi >= 0 ? args[pi + 1] || '' : '' });
    process.stdout.write(JSON.stringify(out));
  } catch (e) { process.stdout.write(JSON.stringify({ error: e.message })); process.exitCode = 2; }
}
