# My Team — your own AI dev team in one local panel

**My Team** (تیم من) is a small, self-hosted web panel that turns the AI tools you already have — **Claude Code, Codex, Gemini CLI, Ollama, NVIDIA NIM or any OpenAI-compatible API** — into a team of "employees" you can run alone, chain into workflows, put under a manager, or let debate each other. It exposes the whole team as an **OpenAI-compatible endpoint**, so VS Code (Continue) and n8n can use it like a single model.

- Bilingual UI (English / فارسی), dark and minimal, works on desktop and tablet
- Modes: **Single** employee · **Workflow** (chain of steps) · **Manager** (plans and delegates) · **Debate** (two sides + judge)
- Per-project workspaces: separate chat history, memory (`MEMORY.md`), files and outputs
- Automatic fallback between providers on rate limits / outages (local models only if you allow it)
- Continue integration with real tool calls: a workflow's 🛠 step edits files in *your* editor
- n8n: trigger runs over HTTP, receive results by webhook
- No database server, one dependency (`mammoth`), plain Node.js — data is JSON files under `DATA_DIR`

---

## Architecture

```mermaid
flowchart LR
  subgraph Clients
    B[Browser UI<br/>login + SSE live updates]
    C[VS Code · Continue<br/>or Continue CLI cn]
    N[n8n]
  end
  subgraph Panel["My Team panel (Node.js, :3131)"]
    A[Auth<br/>session cookie / API key]
    O[Orchestrator<br/>single · workflow · manager · debate<br/>fallback · memory · projects]
    V["/v1/chat/completions<br/>OpenAI-compatible"]
    T["/api/n8n/*"]
    D[(DATA_DIR<br/>state · history · projects<br/>MEMORY.md · secrets)]
  end
  subgraph Employees
    CL[Claude Code CLI]
    CX[Codex CLI]
    GM[Gemini CLI]
    OL[Ollama / NVIDIA NIM /<br/>OpenAI-compatible APIs]
    IG[Gemini image API]
  end
  B --> A --> O
  C --> V --> O
  N --> T --> O
  O --> CL & CX & GM & OL & IG
  O --> D
  O -. run.completed webhook .-> N
```

| Piece | Where |
|---|---|
| HTTP server, orchestration, API | `server.js` |
| Configuration (`.env` + environment + `DATA_DIR/secrets.json`) | `lib/config.js` |
| Provider connectors (CLIs, Ollama / OpenAI-compatible) | `lib/connectors.js` |
| Image generation (Gemini) | `lib/imagegen.js` |
| Repo structure scanner (runs in a child process) | `lib/structure.js` |
| `state.json` schema migrations | `lib/migrations.js` |
| Starter team + sample workflows | `lib/templates.js` |
| Web UI (single file, no build step) | `public/index.html` |

---

## 2-minute quickstart

**Requirements:** Node.js ≥ 20. Optional: any of [Claude Code](https://docs.anthropic.com/en/docs/claude-code), [Codex CLI](https://github.com/openai/codex), [Gemini CLI](https://github.com/google-gemini/gemini-cli) (installed and logged in), [Ollama](https://ollama.com), or an API key for NVIDIA NIM / another OpenAI-compatible provider.

```bash
git clone <your-repo-url> my-team && cd my-team
npm install
cp .env.example .env        # optional — every setting has a safe default
npm start
```

1. The log prints a **generated login password** once (`ADMIN_PASSWORD`, stored in `.env`, or in `DATA_DIR/secrets.json` when there is no writable `.env`).
2. Open **http://127.0.0.1:3131** and sign in.
3. The **setup wizard** opens: pick the language, test the starter team, copy the Continue config.

On first boot the panel creates a starter team automatically:
- one employee per agent CLI it finds on `PATH` (Claude, Codex, Gemini),
- **Architect**, **Coder** and **Reviewer** on the first configured endpoint — `OPENAI_COMPAT_*` → `NVIDIA_API_KEY` → Ollama (`OLLAMA_BASE_URL`, an installed model is picked automatically),
- two workflows: **Feature Builder** (plan → implement → review) and **Code Review Pipeline** (review → prioritise → fix).

Recreate them any time with **Settings → Reset to Demo Templates** (your own employees and workflows are never touched).

> **LAN access:** the panel listens on `127.0.0.1` by default. Set `HOST=0.0.0.0` to reach it from other machines — everyone then gets the login screen.

---

## Configuration (`.env`)

All settings are optional; see [`.env.example`](.env.example) for the full, commented list. Precedence: `.env` < real environment < `DATA_DIR/secrets.json` (values the app generates or rotates when `.env` is missing/read-only).

| Variable | Default | Purpose |
|---|---|---|
| `HOST` | `127.0.0.1` | Bind address. `0.0.0.0` = reachable from the LAN |
| `PORT` | `3131` | HTTP port |
| `PUBLIC_URL` | auto | Address shown in the API tab / webhooks (reverse proxy, Docker) |
| `ADMIN_PASSWORD` | generated | Web UI login password |
| `LOCAL_API_KEY` | generated | Key for `/v1/*` and `/api/n8n/*` (`Authorization: Bearer …` or `X-API-Key`) |
| `SESSION_DAYS` | `30` | How long a web login lasts |
| `CORS_ORIGINS` | — | Extra browser origins allowed to call the API |
| `DATA_DIR` | `./data` | Everything the app writes |
| `AGENT_WORKDIR` | `DATA_DIR/workspace` | Folder the agent CLIs work in |
| `DEFAULT_LANG` | `en` | First-run UI language (`en` / `fa`) |
| `OLLAMA_BASE_URL` | `http://localhost:11434/v1` | First-run default Ollama / OpenAI-compatible server |
| `NVIDIA_API_KEY` | — | Default key for NVIDIA NIM employees (comma-separate several keys) |
| `OPENAI_COMPAT_BASE_URL` / `_API_KEY` / `_MODEL` | — | Endpoint for the starter role employees |
| `STARTER_MODEL` | `qwen2.5-coder:7b` | Model for the starter role employees |
| `GEMINI_API_KEYS` | — | Keys for the Gemini image generator |
| `N8N_WEBHOOK_URL` | — | Outbound webhook for `run.completed` / `memory.updated` (empty = off) |
| `NOTION_PROJECT_URL`, `N8N_AUTOMATION_HEADER`, `N8N_AUTOMATION_TOKEN`, `NOTION_PROJECTS` | — | Optional Notion project reports via an n8n webhook |
| `STEP_TIMEOUT_MIN`, `OLLAMA_STALL_SEC`, `OLLAMA_MAX_MIN`, `OLLAMA_NUM_CTX` | `30`, `120`, `45`, `16384` | Limits |

Data layout (`DATA_DIR`): `state.json` (employees, workflows, settings — with `schemaVersion`), `projects.json`, `history.json`, `projects/<id>/…`, `MEMORY.md`, `notion-cache/`, `secrets.json`, `workspace/`, `output/`.

---

## Connect VS Code (Continue) and the Continue CLI

The panel speaks the OpenAI Chat Completions API at `http://<panel>:3131/v1`:

| Model id | What runs |
|---|---|
| `my-ai-team-manager` | The manager plans the task and delegates to employees |
| `chain:<workflow name>` | That saved workflow, e.g. `chain:Feature Builder` |

Copy [`examples/continue-config.yaml`](examples/continue-config.yaml) to `~/.continue/config.yaml` and replace `YOUR-PANEL-HOST` and `YOUR_API_KEY` — or let the setup wizard generate it (Settings → *Open setup guide*).

**Tool use (agent mode):** when Continue sends `tools`, the analysis steps of a workflow work on text only and the step marked 🛠 in the workflow editor (default: the last step) receives Continue's tools; its `tool_calls` go back to Continue, which edits the files on your machine. Follow-up rounds with tool results go straight to that step — the chain is not re-run.

**Continue CLI:**

```bash
npm i -g @continuedev/cli
cn --config ~/.continue/config.yaml          # pick "My Team (manager)" or a ⛓ workflow
```

---

## Connect n8n

**Trigger runs** (`X-API-Key: <LOCAL_API_KEY>`):

```bash
curl -s -X POST http://<panel>:3131/api/n8n/trigger \
  -H "X-API-Key: YOUR_API_KEY" -H "Content-Type: application/json" \
  -d '{"action":"workflow","chain":"Feature Builder","input":"Add a /health endpoint","wait":true}'
```

| `action` | Fields |
|---|---|
| `employee` | `employee` (name or id), `input` |
| `workflow` | `chain` (name or id), `input` |
| `manager` | `manager`, `goal`, `maxSteps` |
| `debate` | `a`, `b`, `roleA`, `roleB`, `topic`, `rounds`, `judge` |

`"wait": false` returns `{runId}` at once; poll `GET /api/n8n/runs/<runId>`. `GET /api/n8n/status` lists employees, workflows and running jobs.

**Receive results:** set *Settings → Webhook URL* (or `N8N_WEBHOOK_URL`). The panel POSTs `{source, event: "run.completed" | "memory.updated", runId, mode, title, status, output, images[], …}`.

Import [`examples/n8n-webhook-sample.json`](examples/n8n-webhook-sample.json) into n8n for a ready-made trigger + receiver.

---

## Run as a service (systemd)

```bash
git clone <your-repo-url> ~/crew-proxy && cd ~/crew-proxy && npm install
cp .env.example .env && $EDITOR .env                   # e.g. HOST=0.0.0.0 for LAN access
mkdir -p ~/.config/systemd/user
cp examples/crew-proxy.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now crew-proxy
journalctl --user -u crew-proxy -f                     # first boot prints the login password
sudo loginctl enable-linger "$USER"                    # keep running after logout
```

Adjust `WorkingDirectory`, `ExecStart` and `PATH` in the unit if you installed elsewhere (for example `/opt/crew-proxy`) or your CLIs live in other folders.

---

## Security notes

- Every page and API call needs the login session (HttpOnly, SameSite=Strict cookie) or the API key; only `/api/health` and the login endpoint are open. Failed logins are rate-limited per IP.
- Keys are never returned by the API (shown masked); a rotated API key is shown once.
- Agent CLIs run with their normal approval / sandbox modes (Codex: `workspace-write`); nothing that disables approvals is used.
- Local Ollama models are **not** used as automatic fallback unless you enable it in Settings.
- The repo structure scanner refuses network shares and system folders and never reads `.env`, keys or credential files.

## License

[MIT](LICENSE) © 2026 Masoud Naji
