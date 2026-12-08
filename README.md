# CrewProxy — Self-Hosted Multi-Agent Orchestrator & OpenAI-Compatible Proxy

**CrewProxy** is a lightweight, self-hosted web panel that turns the AI tools you already have — **Claude Code, Codex CLI, Gemini CLI, Ollama, NVIDIA NIM, or any OpenAI-compatible API** — into a team of "employees" you can run alone, chain into multi-step workflows, put under an autonomous manager, or let debate each other. It exposes the whole team as a drop-in **OpenAI-compatible endpoint**, so VS Code (Continue), CLI agents, and n8n can use it like a single model.

- Bilingual UI (English / فارسی), dark and minimal, works on desktop and tablet
- Modes: **Single** employee · **Workflow** (chain of steps) · **Manager** (plans and delegates) · **Debate** (two sides + judge)
- Per-project workspaces: separate chat history, memory (`MEMORY.md`), files, and outputs
- Automatic fallback between providers on rate limits or outages (local models only if you allow it)
- Continue integration with real tool calls: a workflow's designated tool step edits files directly in *your* editor
- n8n integration: trigger runs over HTTP and receive results via HMAC-signed webhooks
- Zero external database server — plain Node.js with JSON storage under `DATA_DIR`

---

## Architecture

```mermaid
flowchart LR
  subgraph Clients
    B["Browser UI<br/>login + SSE live updates"]
    C["VS Code · Continue<br/>or Continue CLI (cn)"]
    N["n8n"]
  end
  subgraph Panel["CrewProxy (Node.js, :3131)"]
    A["Auth<br/>session cookie / API key"]
    O["Orchestrator<br/>single · workflow · manager · debate<br/>fallback · memory · projects"]
    V["/v1/chat/completions<br/>OpenAI-compatible"]
    T["/api/n8n/*"]
    D[("DATA_DIR<br/>state · history · projects<br/>MEMORY.md · secrets")]
  end
  subgraph Employees
    CL["Claude Code CLI"]
    CX["Codex CLI"]
    GM["Gemini CLI"]
    OL["Ollama / NVIDIA NIM /<br/>OpenAI-compatible APIs"]
    IG["Gemini Image API"]
  end
  B --> A --> O
  C --> V --> O
  N --> T --> O
  O --> CL & CX & GM & OL & IG
  O --> D
  O -.->|"run.completed webhook"| N
```

| Piece | Where |
|---|---|
| HTTP server, orchestration, API | `server.js` |
| Configuration (`.env` + environment + `DATA_DIR/secrets.json`) | `lib/config.js` |
| Provider plugin registry (employee types + API adapters) | `lib/providers/index.js` |
| Provider presets (Ollama, OpenAI, Anthropic, OpenRouter, NVIDIA, …) | `lib/providers/catalog.js` |
| Adapters: agent CLIs · Ollama · OpenAI-compatible · Anthropic · Gemini API | `lib/providers/{cli,ollama,openai-compat,anthropic,google-gemini}.js` |
| Encrypted provider keys | `lib/providers/store.js` |
| Workspace scoping / path-traversal guard | `lib/workspace.js` |
| Image generation (Gemini) | `lib/imagegen.js` |
| Repo structure scanner (runs in a child process) | `lib/structure.js` |
| `state.json` schema migrations | `lib/migrations.js` |
| Starter team + sample workflows | `lib/templates.js` |
| Web UI (single file, no build step) | `public/index.html` |

---

## 2-minute quickstart

**Requirements:** Node.js ≥ 20. Optional: any of [Claude Code](https://docs.anthropic.com/en/docs/claude-code), [Codex CLI](https://github.com/openai/codex), [Gemini CLI](https://github.com/google-gemini/gemini-cli) (installed and logged in), [Ollama](https://ollama.com), or an API key for NVIDIA NIM / another OpenAI-compatible provider.

```bash
git clone https://github.com/masoud-naji/crew-proxy.git crew-proxy && cd crew-proxy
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
| `N8N_WEBHOOK_URL` | — | Outbound webhook for `run.completed` / `run.failed` / `memory.updated` (empty = off) |
| `WEBHOOK_SECRET` | — | HMAC-SHA256 signing of outbound webhooks (see below) |
| `PROVIDER_KEY_SECRET` | generated | Encrypts `DATA_DIR/provider-keys.json` — keep it with your backups |
| `GROQ_API_KEY`, `OPENAI_PROVIDER_KEY`, `ANTHROPIC_PROVIDER_KEY`, `OPENROUTER_API_KEY`, `TOGETHER_API_KEY`, `MISTRAL_API_KEY`, `DEEPSEEK_API_KEY` | — | Fallback key for a provider of that type without its own key |
| `ANTHROPIC_MAX_TOKENS` | `8192` | Max answer length for Anthropic API employees |
| `NOTION_PROJECT_URL`, `N8N_AUTOMATION_HEADER`, `N8N_AUTOMATION_TOKEN`, `NOTION_PROJECTS` | — | Optional Notion project reports via an n8n webhook |
| `STEP_TIMEOUT_MIN`, `OLLAMA_STALL_SEC`, `OLLAMA_MAX_MIN`, `OLLAMA_NUM_CTX` | `30`, `120`, `45`, `16384` | Limits |

Data layout (`DATA_DIR`): `state.json` (employees, workflows, settings — with `schemaVersion`), `projects.json`, `history.json`, `projects/<id>/…`, `MEMORY.md`, `notion-cache/`, `secrets.json`, `provider-keys.json` (encrypted), `workspace/` (+ `workspace/projects/<id>/` per project), `output/`.

---

## Providers, models and fallback

**Settings → Providers** holds named connections. Pick a preset, enter the key (if any), press *Fetch models*:

| Free / Local | Cloud / Paid |
|---|---|
| Ollama · LM Studio · vLLM · llama.cpp server · Groq · Google Gemini API | OpenAI · Anthropic API · OpenRouter · NVIDIA NIM · Together AI · Mistral · DeepSeek · Custom OpenAI-compatible |

Each preset defines the base URL, the auth style (`Authorization: Bearer`, a header such as `x-api-key`, or a `?key=` parameter — overridable per provider), its capabilities (tools, vision, streaming, models endpoint) and how to list models. Keys are stored encrypted (AES-256-GCM) in `DATA_DIR/provider-keys.json` and only ever shown masked (`••••abcd`).

An employee of type **Provider (API)** chooses a provider and one of its models from a dropdown. The older employee types (Claude / Codex / Gemini CLI, *Ollama / OpenAI-compatible* with a Base URL and keys) keep working unchanged.

Adding a provider in code: a new entry in `lib/providers/catalog.js` (if an existing adapter fits), or a new adapter file with `listModels`, `chat`, `ping` (and optionally `toolCall`) registered in `ADAPTERS` in `lib/providers/index.js`.

**Fallback:** when an employee fails (rate limit / quota, outage, stall, empty or cut-off answer) the same step is retried with a backup:
1. the employee's own order (employee dialog → *Backups*: custom order or *none*),
2. otherwise *Settings → Global fallback order*,
3. otherwise the automatic order by type (Gemini → Claude → Codex → API models; API models → Codex → Claude).

Local models (local Ollama, LM Studio, vLLM, llama.cpp) are skipped unless *Allow fallback to local models* is on. `GET /api/employees/<id>/fallback` shows the order that applies right now.

---

## Connect VS Code (Continue) and the Continue CLI

The panel speaks the OpenAI Chat Completions API at `http://<panel>:3131/v1`:

| Model id | What runs |
|---|---|
| `crew-proxy-manager` | The manager plans the task and delegates to employees (the old id `my-ai-team-manager` still works as an alias) |
| `chain:<workflow name>` | That saved workflow, e.g. `chain:Feature Builder` |

Copy [`examples/continue-config.yaml`](examples/continue-config.yaml) to `~/.continue/config.yaml` and replace `YOUR-PANEL-HOST` and `YOUR_API_KEY` — or let the setup wizard generate it (Settings → *Open setup guide*).

**Tool use (agent mode):** when Continue sends `tools`, the analysis steps of a workflow work on text only and the step marked 🛠 in the workflow editor (default: the last step) receives Continue's tools; its `tool_calls` go back to Continue, which edits the files on your machine. Follow-up rounds with tool results go straight to that step — the chain is not re-run.

**Continue CLI:**

```bash
npm i -g @continuedev/cli
cn --config ~/.continue/config.yaml          # pick "CrewProxy · manager" or a ⛓ workflow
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

**Receive results:** set *Settings → Webhook URL* (or `N8N_WEBHOOK_URL`). The panel POSTs `{source, event, runId, mode, title, status, output, images[], …}` with header `X-Webhook-Event`. Tick which events are sent: `run.completed` (successful run), `run.failed` (error or stopped), `memory.updated`. Installs upgraded from an older version keep sending failed runs as `run.completed` (with `status: "error"`) until you untick *Send failed runs with the old event name*.

**Signing:** with a signing secret (*Settings → Create signing secret*, or `WEBHOOK_SECRET`) every request carries

```
X-Webhook-Timestamp: 1765156800
X-Webhook-Signature: sha256=<hex HMAC-SHA256(secret, "<timestamp>.<raw body>")>
```

Verify it in n8n (Webhook node → *Raw Body* on, then a Code node):

```js
const crypto = require('crypto');
const h = $input.first().json.headers, raw = $input.first().binary.data ? Buffer.from($input.first().binary.data.data, 'base64').toString() : JSON.stringify($input.first().json.body);
const want = 'sha256=' + crypto.createHmac('sha256', 'YOUR_SIGNING_SECRET').update(h['x-webhook-timestamp'] + '.' + raw).digest('hex');
if (want !== h['x-webhook-signature'] || Math.abs(Date.now() / 1000 - Number(h['x-webhook-timestamp'])) > 300) throw new Error('bad signature');
return $input.all();
```

Import [`examples/n8n-webhook-sample.json`](examples/n8n-webhook-sample.json) into n8n for a ready-made trigger + receiver.

---

## Docker Quickstart

The image (`node:20-slim`) runs as the non-root `node` user and keeps everything it writes in `/app/data`, mounted from `./data`.

```bash
git clone https://github.com/masoud-naji/crew-proxy.git crew-proxy && cd crew-proxy
mkdir -p data                  # create it yourself so it is owned by you, not root
cp .env.example .env           # optional: keys, LOCAL_API_KEY, ADMIN_PASSWORD, …
docker compose up -d --build
docker compose logs crew-proxy | grep -A1 "password generated"   # first boot only
```

Open `http://<host>:3131`, sign in, and the setup wizard starts.

**With a local Ollama container** (the override file is layered on top of the main one, so name both):

```bash
docker compose -f docker-compose.yml -f docker-compose.ollama.yml up -d --build
docker compose -f docker-compose.yml -f docker-compose.ollama.yml exec ollama ollama pull qwen2.5-coder:7b
```

Fresh installs then use `http://ollama:11434/v1`; an existing `data/` keeps its saved Ollama address (change it in **Settings → Providers**). Ollama on the host is reachable as `http://host.docker.internal:11434/v1`.

| Topic | Details |
|---|---|
| Port | Published as `3131:3131`, i.e. on every host interface, LAN included — pages need the login and the API needs `LOCAL_API_KEY`. For this machine only, use `"127.0.0.1:3131:3131"`. Docker-published ports bypass `ufw`/`firewalld`. Set `PUBLIC_URL=http://<lan-ip>:3131` so the API tab and webhooks show the right address. |
| Data & secrets | `.env` is optional. Values the app generates (password, API key, encryption secret) go to `data/secrets.json` (mode 600). When moving an existing install, copy `data/` **and** `.env` (it holds `PROVIDER_KEY_SECRET` for the encrypted provider keys). |
| File ownership | Runs as uid/gid `1000:1000`; set `CREWPROXY_UID` / `CREWPROXY_GID` in `.env` if yours differ (`id -u`, `id -g`). |
| Agent CLIs | Not in the image by default (use Provider/API and Ollama employees). To add them: `docker compose build --build-arg AGENT_CLIS="@openai/codex @google/gemini-cli"`; they still need their own login inside the container. |
| Upgrade | `git pull && docker compose up -d --build` — migrations run on start and keep a `state.json.bak-v<N>` backup. |

---

## Run as a service (systemd)

```bash
git clone https://github.com/masoud-naji/crew-proxy.git ~/crew-proxy && cd ~/crew-proxy && npm install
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
- Agent CLIs run with their normal approval / sandbox modes (Codex: `workspace-write`); nothing that disables approvals is used. They work in the project's workspace folder (`AGENT_WORKDIR`, or `DATA_DIR/workspace/projects/<id>`); only that project's output folders are added as writable. `/`, the home folder itself and system folders are refused as a workspace.
- Files served by the panel (`/output/…`, `/storyboards/…`) are resolved with symlinks followed and must stay inside their folder — `../` or a symlink pointing elsewhere gets 403.
- Provider keys are encrypted at rest; outbound webhooks can be HMAC-signed.
- Docker: the container runs as a non-root user with all capabilities dropped and `no-new-privileges`; `.env`, `data/` and `.git` are kept out of the image.
- Local Ollama models are **not** used as automatic fallback unless you enable it in Settings.
- The repo structure scanner refuses network shares and system folders and never reads `.env`, keys or credential files.

## License

[MIT](LICENSE) © 2026 Masoud Naji
