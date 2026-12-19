'use strict';
// CLI provider adapters: Claude Code, Codex and Gemini CLI. Each runs the installed, logged-in CLI in the agents'
// working folder with its normal approval / sandbox mode (never --yolo / --dangerously-*).
const fs = require('fs');
const path = require('path');
const { ENV } = require('../config');
const { HOME, runCli, lastErrLine, parseKeys, withKeys } = require('./util');
const googleGemini = require('./google-gemini');

// ---------- Claude Code ----------
const claude = {
  type: 'claude', label: 'Claude Code', defaultModel: 'sonnet',
  staticModels: () => [
    { value: 'sonnet', label: 'sonnet' }, { value: 'opus', label: 'opus' }, { value: 'haiku', label: 'haiku' },
  ],
  async listModels() { return this.staticModels(); },
  async run({ prompt, model, cwd, signal, onDelta, bins, writableDirs = [], onTool = () => {} }) {
    const args = ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--permission-mode', 'default'];
    if (model) args.push('--model', model);
    for (const d of writableDirs) args.push('--add-dir', d); // the project's output folders when they are outside the working folder
    let text = '', partial = false, result = null, isError = false;
    const r = await runCli({ bin: bins.claude, args, prompt, cwd, signal, onJson: (ev) => {
      // tool runs reported by Claude Code itself: tool_use (requested) -> tool_result (ok / error)
      if (ev.message && Array.isArray(ev.message.content)) for (const c of ev.message.content) {
        if (ev.type === 'assistant' && c.type === 'tool_use') onTool({ id: c.id, name: c.name, status: 'requested', detail: JSON.stringify(c.input || {}).slice(0, 300) });
        else if (ev.type === 'user' && c.type === 'tool_result') {
          const out = typeof c.content === 'string' ? c.content : Array.isArray(c.content) ? c.content.map(p => (p && p.text) || '').join('') : JSON.stringify(c.content || '');
          onTool({ id: c.tool_use_id, status: c.is_error ? 'error' : 'ok', output: out, ...(c.is_error ? { error: out } : {}) });
        }
      }
      if (ev.type === 'stream_event' && ev.event && ev.event.type === 'content_block_delta' && ev.event.delta && ev.event.delta.type === 'text_delta') {
        partial = true; text += ev.event.delta.text; onDelta(ev.event.delta.text);
      } else if (ev.type === 'assistant' && !partial && ev.message && Array.isArray(ev.message.content)) {
        for (const c of ev.message.content) if (c.type === 'text' && c.text) { const t = (text ? '\n' : '') + c.text; text += t; onDelta(t); }
      } else if (ev.type === 'assistant' && partial) {
        // a full assistant message after partials: separate consecutive messages
        if (text && !text.endsWith('\n')) { text += '\n'; onDelta('\n'); }
      } else if (ev.type === 'result') { result = ev.result; isError = !!ev.is_error; }
    } });
    if (isError || (r.code !== 0 && !text)) throw new Error((typeof result === 'string' && result) || lastErrLine(r.stderr) || `claude exited ${r.code}`);
    return { text: text.trim() || (typeof result === 'string' ? result : '') };
  },
};

// ---------- Codex ----------
const CODEX_IMG_DIR = path.join(HOME, '.codex', 'generated_images');
function listFilesRec(dir) {
  const out = [];
  const walk = (d) => { let ents = []; try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (/\.(png|jpe?g|webp|gif)$/i.test(e.name)) out.push(p); } };
  walk(dir); return out;
}
const codex = {
  type: 'codex', label: 'Codex', defaultModel: '',
  staticModels: () => [{ value: '', label: '__codex_default__' }],
  async listModels() { return this.staticModels(); },
  // Sandbox: workspace-write - Codex may write inside the project folder only (-C <project>); the sandbox stays on
  // and nothing that disables approvals/sandbox (--full-auto / --dangerously-bypass-...) is used.
  // Images: every new/changed file in ~/.codex/generated_images during THIS step is copied to imageDir
  // (public/storyboards/runs/<runId>/<msgId>/image_01.png ...) - live while Codex runs, and again at the end even when the
  // step fails or times out. onImage(absPath) is called for each copy; the paths are also on the result / error.
  async run({ prompt, model, cwd, signal, onDelta, bins, timeoutMs, imageDir, onImage, writableDirs = [], onTool = () => {} }) {
    const before = new Map(listFilesRec(CODEX_IMG_DIR).map(f => { try { return [f, fs.statSync(f).mtimeMs]; } catch { return [f, 0]; } }));
    const copied = new Map(), images = [];
    const scan = () => {
      if (!imageDir) return;
      for (const f of listFilesRec(CODEX_IMG_DIR)) {
        let st; try { st = fs.statSync(f); } catch { continue; }
        if ((before.has(f) && before.get(f) === st.mtimeMs) || copied.get(f) === st.mtimeMs || !st.size) continue;
        if (Date.now() - st.mtimeMs < 1500) continue; // still being written - next scan
        try {
          fs.mkdirSync(imageDir, { recursive: true });
          const dest = path.join(imageDir, `image_${String(images.length + 1).padStart(2, '0')}${path.extname(f).toLowerCase()}`);
          fs.copyFileSync(f, dest); copied.set(f, st.mtimeMs);
          if (onImage && onImage(dest) === false) continue; // duplicate content: the server dropped the copy
          images.push(dest);
        } catch {}
      }
    };
    const watcher = setInterval(scan, 4000);
    const args = ['exec', '--json', '--skip-git-repo-check', '-s', 'workspace-write', '-C', cwd];
    for (const d of writableDirs) args.push('--add-dir', d); // e.g. DATA_DIR/output when it is outside the working folder
    if (model) args.push('--model', model);
    args.push('-');
    let text = '', err = '', r;
    try {
      r = await runCli({ bin: bins.codex, args, prompt, cwd, signal, timeoutMs, onJson: (ev) => {
        // tool runs reported by Codex itself (commands, file changes, MCP calls)
        if ((ev.type === 'item.started' || ev.type === 'item.completed') && ev.item && ['command_execution', 'file_change', 'mcp_tool_call', 'web_search'].includes(ev.item.type)) {
          const it = ev.item, failed = it.status === 'failed' || (typeof it.exit_code === 'number' && it.exit_code !== 0);
          onTool({ id: it.id, name: it.type === 'mcp_tool_call' ? `${it.server || 'mcp'}.${it.tool || '?'}` : it.type,
            status: ev.type === 'item.started' ? 'requested' : failed ? 'error' : 'ok',
            detail: it.command || (Array.isArray(it.changes) ? it.changes.map(c => `${c.kind} ${c.path}`).join(', ') : ''),
            ...(ev.type === 'item.completed' && it.aggregated_output != null ? { output: String(it.aggregated_output) } : {}),
            ...(failed ? { error: `exit ${it.exit_code ?? '?'} ${String(it.aggregated_output || '').slice(-200)}` } : {}) });
        }
        if (ev.type === 'item.completed' && ev.item && ev.item.type === 'agent_message' && ev.item.text) {
          const t = (text ? '\n\n' : '') + ev.item.text; text += t; onDelta(t);
        } else if (ev.type === 'error' && ev.message) err = ev.message;
        else if (ev.type === 'turn.failed') err = (ev.error && ev.error.message) || err || 'turn failed';
      } });
    } catch (e) {
      clearInterval(watcher); await new Promise(res => setTimeout(res, 1600)); scan(); // keep what was made before the timeout / stop
      e.images = images; throw e;
    }
    clearInterval(watcher); await new Promise(res => setTimeout(res, 1600)); scan();
    if (!text && !images.length && (err || r.code !== 0)) throw Object.assign(new Error(err || lastErrLine(r.stderr) || `codex exited ${r.code}`), { images });
    return { text: text.trim(), imagesAbs: images };
  },
};

// ---------- Gemini CLI ----------
// Gemini CLI keys: "k1,k2,..." round-robin with instant retry on 429 (see util.withKeys).
const gemini = {
  type: 'gemini', label: 'Gemini CLI', defaultModel: 'auto',
  staticModels: () => [
    { value: 'auto', label: 'auto' }, { value: 'gemini-2.5-pro', label: 'gemini-2.5-pro' },
    { value: 'gemini-2.5-flash', label: 'gemini-2.5-flash' }, { value: 'gemini-3.5-flash-lite', label: 'gemini-3.5-flash-lite' },
  ],
  async listModels() { return this.staticModels(); },
  // with API keys the Gemini API lists what they can see; a plain CLI login has no model list (built-in entries only)
  discovery({ apiKey }) {
    const keys = parseKeys(apiKey || ENV.GEMINI_API_KEYS || ENV.GEMINI_API_KEY);
    return keys.length ? { adapter: googleGemini, conn: googleGemini.keyConn(), keys, models: this.staticModels(), aliases: ['auto'] } : null;
  },
  // apiKey: optional "k1,k2,..." (employee field, else GEMINI_API_KEYS in .env) -> GEMINI_API_KEY per attempt,
  // round-robin + retry on 429. Empty -> the CLI's own login/key as before.
  // trustCwd: the caller vouches that cwd is its own empty isolated folder (server.js isolatedTrust); the folder is
  // trusted for this one process only (GEMINI_CLI_TRUST_WORKSPACE, same as --skip-trust). Approval mode is unchanged.
  async run({ prompt, model, cwd, signal, onDelta, bins, timeoutMs, apiKey, log, trustCwd = false, onTool = () => {} }) {
    const keys = parseKeys(apiKey || ENV.GEMINI_API_KEYS || ENV.GEMINI_API_KEY);
    return withKeys(keys, onDelta, (key, onD) => this.runOnce({ prompt, model, cwd, signal, onDelta: onD, bins, timeoutMs, key, trustCwd, onTool }), log);
  },
  async runOnce({ prompt, model, cwd, signal, onDelta, bins, timeoutMs, key, trustCwd = false, onTool = () => {} }) {
    // Installed version: "-p <string>  ... Appended to input on stdin". Prompt goes via stdin, -p gets a single space.
    const args = ['-p', ' ', '-o', 'stream-json'];
    if (model && model !== 'auto') args.push('-m', model);
    let text = '', err = '';
    const env = { ...(key ? { GEMINI_API_KEY: key, GOOGLE_API_KEY: '' } : {}), ...(trustCwd ? { GEMINI_CLI_TRUST_WORKSPACE: 'true' } : {}) };
    const r = await runCli({ bin: bins.gemini, args, prompt, cwd, signal, timeoutMs, env, onJson: (ev) => {
      if (ev.type === 'message' && ev.role === 'assistant' && typeof ev.content === 'string') { text += ev.content; onDelta(ev.content); }
      else if (ev.type === 'tool_use') onTool({ id: ev.tool_id, name: ev.tool_name, status: 'requested', detail: JSON.stringify(ev.parameters || {}).slice(0, 300) });
      else if (ev.type === 'tool_result') onTool({ id: ev.tool_id, status: ev.status === 'success' ? 'ok' : 'error', ...(ev.output != null ? { output: typeof ev.output === 'string' ? ev.output : JSON.stringify(ev.output) } : {}), ...(ev.status === 'success' ? {} : { error: (ev.error && ev.error.message) || String(ev.output || '').slice(0, 200) }) });
      else if (ev.type === 'result' && ev.status === 'error') err = (ev.error && ev.error.message) || 'gemini error';
    } });
    if (err && !text) throw new Error(err.slice(0, 500));
    if (!text && r.code !== 0) throw new Error(lastErrLine(r.stderr) || `gemini exited ${r.code}`);
    return { text: text.trim() };
  },
};

// ---------- Ollama (OpenAI-compatible) ----------
// Per-employee baseUrl (e.g. http://<other-machine>:11434) overrides the panel default (settings.ollamaUrl, first-run default OLLAMA_BASE_URL).

module.exports = { claude, codex, gemini };
