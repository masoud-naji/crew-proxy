# CrewProxy - Self-Hosted Multi-Agent Orchestrator & OpenAI-Compatible Proxy

**CrewProxy** is a lightweight, self-hosted web panel that turns the AI tools you already have - **Claude Code, Codex CLI, Gemini CLI, Ollama, NVIDIA NIM, or any OpenAI-compatible API** - into a team of "employees" you can run alone, chain into multi-step workflows, put under an autonomous manager, or let debate each other. It exposes the whole team as a drop-in **OpenAI-compatible endpoint**, so VS Code (Continue), CLI agents, and n8n can use it like a single model.

- Bilingual UI (English / فارسی), dark and minimal, works on desktop and tablet
- Modes: **Single** employee, **Workflow** (chain of steps), **Manager** (plans and delegates), **Debate** (two sides + judge)
- Per-project workspaces: separate chat history, memory (`MEMORY.md`), files, and outputs
- Automatic fallback between providers on rate limits or outages (local models only if you allow it)
- Continue integration with real tool calls: a workflow's designated tool step edits files directly in *your* editor
- n8n integration: trigger runs over HTTP and receive results via HMAC-signed webhooks
- Zero external database server - plain Node.js with JSON storage under `DATA_DIR`

---

<img width="1918" height="973" alt="image" src="https://github.com/user-attachments/assets/b10415c9-8f0f-4f86-8320-c17a560c7e78" />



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

Everything runs in one Node process. `server.js` holds the HTTP server, the orchestration for the four
modes and the API routes; `public/index.html` is the whole web UI, with no build step. The `lib/` folder
holds the rest:

- `config.js` loads settings from `.env`, the environment and `DATA_DIR/secrets.json`.
- `providers/` holds the employee types: `index.js` is the registry, `catalog.js` lists the provider
  presets, and there is one adapter per backend (`cli`, `ollama`, `openai-compat`, `anthropic`,
  `google-gemini`). `store.js` keeps provider keys encrypted.
- `workspace.js` keeps file paths inside their folders.
- `structure.js` is the repo scanner, run in a child process.
- `imagegen.js` talks to the Gemini image API.
- `migrations.js` upgrades `state.json` between versions.
- `templates.js` builds the starter team.

---

## 2-minute quickstart

**Requirements:** Node.js >= 20. Optional: any of [Claude Code](https://docs.anthropic.com/en/docs/claude-code), [Codex CLI](https://github.com/openai/codex), [Gemini CLI](https://github.com/google-gemini/gemini-cli) (installed and logged in), [Ollama](https://ollama.com), or an API key for NVIDIA NIM / another OpenAI-compatible provider.

```bash
git clone https://github.com/masoud-naji/crew-proxy.git crew-proxy && cd crew-proxy
npm install
cp .env.example .env        # optional - every setting has a safe default
npm start
```

1. The log prints a **generated login password** once (`ADMIN_PASSWORD`, stored in `.env`, or in `DATA_DIR/secrets.json` when there is no writable `.env`).
2. Open **http://127.0.0.1:3131** and sign in.
3. The **setup wizard** opens: pick the language, test the starter team, copy the Continue config.

On first boot the panel creates a starter team automatically:
- one employee per agent CLI it finds on `PATH` (Claude, Codex, Gemini),
- **Architect**, **Coder** and **Reviewer** on the first configured endpoint - `OPENAI_COMPAT_*` -> `NVIDIA_API_KEY` -> Ollama (`OLLAMA_BASE_URL`, an installed model is picked automatically),
- two workflows: **Feature Builder** (plan -> implement -> review) and **Code Review Pipeline** (review -> prioritise -> fix).

Recreate them any time with **Settings -> Reset to Demo Templates** (your own employees and workflows are never touched).

> **LAN access:** the panel listens on `127.0.0.1` by default. Set `HOST=0.0.0.0` to reach it from other machines - everyone then gets the login screen.

---

## Configuration (`.env`)

All settings are optional; see [`.env.example`](.env.example) for the full, commented list. Precedence: `.env` < real environment < `DATA_DIR/secrets.json` (values the app generates or rotates when `.env` is missing/read-only).

| Variable | Default | Purpose |
|---|---|---|
| `HOST` | `127.0.0.1` | Bind address. `0.0.0.0` = reachable from the LAN |
| `PORT` | `3131` | HTTP port |
| `PUBLIC_URL` | auto | Address shown in the API tab / webhooks (reverse proxy, Docker) |
| `ADMIN_PASSWORD` | generated | Web UI login password |
| `LOCAL_API_KEY` | generated | Key for `/v1/*` and `/api/n8n/*` (`Authorization: Bearer <key>` or `X-API-Key`) |
| `SESSION_DAYS` | `30` | How long a web login lasts |
| `CORS_ORIGINS` | - | Extra browser origins allowed to call the API |
| `DATA_DIR` | `./data` | Everything the app writes |
| `AGENT_WORKDIR` | `DATA_DIR/workspace` | Folder the agent CLIs work in |
| `CLIENT_ISOLATED_DIR` | `<tmp>/crewproxy-isolated-<id>` | Empty folder agent CLIs use when the run's files are on the editor's machine |
| `DEFAULT_LANG` | `en` | First-run UI language (`en` / `fa`) |
| `OLLAMA_BASE_URL` | `http://localhost:11434/v1` | First-run default Ollama / OpenAI-compatible server |
| `NVIDIA_API_KEY` | - | Default key for NVIDIA NIM employees (comma-separate several keys) |
| `OPENAI_COMPAT_BASE_URL` / `_API_KEY` / `_MODEL` | - | Endpoint for the starter role employees |
| `STARTER_MODEL` | `qwen2.5-coder:7b` | Model for the starter role employees |
| `GEMINI_API_KEYS` | - | Keys for the Gemini image generator |
| `N8N_WEBHOOK_URL` | - | Outbound webhook for `run.completed` / `run.failed` / `memory.updated` (empty = off) |
| `WEBHOOK_SECRET` | - | HMAC-SHA256 signing of outbound webhooks (see below) |
| `PROVIDER_KEY_SECRET` | generated | Encrypts `DATA_DIR/provider-keys.json` - keep it with your backups |
| `GROQ_API_KEY`, `OPENAI_PROVIDER_KEY`, `ANTHROPIC_PROVIDER_KEY`, `OPENROUTER_API_KEY`, `TOGETHER_API_KEY`, `MISTRAL_API_KEY`, `DEEPSEEK_API_KEY` | - | Fallback key for a provider of that type without its own key |
| `CHEAPER_INFERENCE_API_KEY`, `FREEAI_API_KEY` | - | Fallback keys for Cheaper Inference and FreeAI respectively |
| `ANTHROPIC_MAX_TOKENS` | `8192` | Max answer length for Anthropic API employees |
| `NOTION_PROJECT_URL`, `N8N_AUTOMATION_HEADER`, `N8N_AUTOMATION_TOKEN`, `NOTION_PROJECTS` | - | Optional Notion project reports via an n8n webhook |
| `STEP_TIMEOUT_MIN`, `OLLAMA_STALL_SEC`, `OLLAMA_MAX_MIN`, `OLLAMA_NUM_CTX` | `30`, `120`, `45`, `16384` | Limits |

Data layout (`DATA_DIR`): `state.json` (employees, workflows, settings - with `schemaVersion`), `projects.json`, `history.json`, `projects/<id>/…`, `MEMORY.md`, `notion-cache/`, `secrets.json`, `provider-keys.json` (encrypted), `workspace/` (+ `workspace/projects/<id>/` per project), `output/`.

---

## Providers, models and fallback

**Settings -> Providers** holds named connections. Pick a preset, enter the key (if any), press *Fetch models*:

| Free / Local | Cloud / Paid |
|---|---|
| Ollama, LM Studio, vLLM, llama.cpp server, Groq, Google Gemini API, FreeAI | OpenAI, Anthropic API, OpenRouter, NVIDIA NIM, Together AI, Mistral, DeepSeek, Cheaper Inference, Custom OpenAI-compatible |

For a streaming workflow with tools, add a separate connection for each gateway. Both require a key, use a fixed URL and authenticate with Bearer tokens. Switching to or from either preset resets the URL, authentication and key fields. Use **Custom OpenAI-compatible** for a different endpoint.

- [Cheaper Inference](https://www.cheaperinference.com/api-reference) lists streaming text models with tool support that advertise Chat Completions. Requests can incur charges.
- [FreeAI](https://www.freeai.com/docs) lists the available Auto routes (`auto/chat:free`, `auto/coding:free`, `auto/reasoning:free`). The underlying model can change. Use non-sensitive inputs and files because [some upstream providers may train on requests](https://www.freeai.com/privacy).

Each preset defines the base URL, the auth style (`Authorization: Bearer`, a header such as `x-api-key`, or a `?key=` parameter), its capabilities (tools, vision, streaming, models endpoint) and how to list models. Keys are stored encrypted (AES-256-GCM) in `DATA_DIR/provider-keys.json` and only ever shown masked (`••••abcd`).

An employee of type **Provider (API)** chooses a provider and one of its models from a dropdown. The older employee types (Claude / Codex / Gemini CLI, *Ollama / OpenAI-compatible* with a Base URL and keys) keep working unchanged.

**Refresh models** (next to the model dropdown) asks the provider for its current list; otherwise the list comes from a cache (`DATA_DIR/model-cache.json`, 6 hours by default, `MODEL_CACHE_TTL_MIN`; local servers 30 seconds). It works for Provider (API), *Ollama / OpenAI-compatible*, and for Gemini CLI / Image Generator employees that have Gemini API keys. Claude Code, Codex and a Gemini CLI login without a key have no model list to ask for, so they keep their built-in entries. Your saved model and *Custom* are never changed by a refresh.

With several API keys every key is asked, and the panel keeps two things apart:

- **Listed** - the key's model list contains the model. This does not prove that the key may run it.
- **Verified to run** (✓) / **refused** (✕) - a real request with that key worked or was refused. This is learned from normal runs (not from agent CLIs, which can switch models on their own) or from **Verify access**, which sends one tiny request per key and uses a few tokens. A rate limit or an outage changes nothing. It is not offered for the Image Generator, where a test would bill an image.

The cache file holds model names and one-way fingerprints, never keys.

Adding a provider in code: a new entry in `lib/providers/catalog.js` (if an existing adapter fits), or a new adapter file with `listModels`, `chat`, `ping` (and optionally `toolCall`, and `verify` when `ping` does not really run the model) registered in `ADAPTERS` in `lib/providers/index.js`.

**Fallback:** when an employee fails (rate limit / quota, outage, stall, empty or cut-off answer) the same step is retried with a backup:
1. the employee's own order (employee dialog -> *Backups*: custom order or *none*),
2. otherwise *Settings -> Global fallback order*,
3. otherwise, only when *Settings -> Automatic fallback* is on (off by default): the other employees of the same kind
   (agent CLI for an agent CLI, API model for an API model) in the panel's order,
4. otherwise no backup: the error is shown.

Client-tool steps follow the same plan. In *Settings -> Routing* you choose the workflow Continue uses when a request names
no chain, the Continue manager, its delegation rules and step limit, the **tool executor** (the employee that applies a
manager answer with the editor's tools) and the maximum number of tool rounds per step. Nothing there is chosen for you:
an unset field makes the request fail with a clear message.

**Auxiliary requests.** Editors also send small helper requests on the same model (automatic chat titles, summaries).
*Settings -> Routing -> Auxiliary requests* recognises them by request shape (no `tools` and `max_tokens` at most N) or by
your own regular expressions on the latest user message. A match gets one direct answer from the chosen employee and never
starts a workflow or the manager (no Notion, repo structure, memory or chat files). With no employee chosen, a matching
request is refused with HTTP 409 instead of running. Off by default (`maxTokens: 0`, no patterns). The header
`X-Crew-Route: auxiliary` or `team` overrides the rules.

**Client-workspace runs.** When the files are on the editor's machine, agent CLIs (and every client-tool turn) work in an
empty folder outside every repository (`CLIENT_ISOLATED_DIR`, default under the system temp folder), so this server's own
`CLAUDE.md` / `AGENTS.md` / git status never reach that run. The folder must be owned by the server's user and closed to
others. CLIs that require folder trust (Gemini CLI) are trusted for that folder only, per call, and only while it holds no
workspace configuration (`.gemini`, `.env`, instruction files, `.git`); every other folder keeps the CLI's own trust check, and
a `GEMINI_CLI_TRUST_WORKSPACE` set on the server is not passed on. Approval modes are unchanged. Each run's report records the workflow it executed, every step's
effective configuration, its capabilities, the recorded tool calls (arguments and the start of the real results) and the
request the client sent. The step after a step gets the engine's evidence for that step's output.

Local models (local Ollama, LM Studio, vLLM, llama.cpp) are skipped unless *Allow fallback to local models* is on. `GET /api/employees/<id>/fallback` shows the order that applies right now.

### Workflow JSON (export / import)

*Export JSON* (next to *Import JSON* in the Workflow tab, or `GET /api/chains/<id>/export`) downloads the saved workflow;
*Import JSON* (`POST /api/chains/import`) reads the same document back. A workflow with the same name is replaced.

```json
{ "schema": "crewproxy.workflow", "schemaVersion": 2, "name": "My flow",
  "steps": [ { "employeeId": "emp_...", "employeeName": "Planner", "instruction": "Plan the task.",
               "attachments": ["*.md"], "context": ["external"], "input": "request", "memory": true } ],
  "employees": [ { "id": "emp_...", "name": "Planner", "type": "ollama", "model": "..." } ] }
```

Employees are matched by `employeeId` when it exists here, else by `employeeName` (or `employee`). The `employees` list
is for reference: import never creates or changes employees. Older documents (`name` + `steps` with `employeeName` and
`instruction`) still import. Values that cannot be kept are returned as `warnings`.

Optional step settings (absent = the default):

| Setting | Values | Default |
|---|---|---|
| `useClientTools` | `true` | not a `>_` tool step (none flagged: the last step) |
| `input` | `full`, `request` | `full`: the whole original input; `request`: only the verbatim request |
| `history` | `previous`, `all`, `none` | `previous`: the previous step's output |
| `attachments` | `all`, `none`, `["name", "*.json"]` | text steps: all attached files; a `>_` tool step: none |
| `context` | `all`, `none`, `["external"]`, `["structure"]` | text steps: both; a `>_` tool step: external |
| `memory` | `true`, `false` | only the first step; the run's *Use memory* switch turns it off for every step |
| `requires` | `["tools", "client_tools", "native_tool_calling", "agent_tools", "local_workspace"]` | none |
| `onMissing` | `block`, `skip`, `continue` | `block` |
| `maxToolRounds` | 1-200 | the global setting |

Each selected file, document and earlier output is delivered whole. Files a step does not receive are listed by name and
size in its prompt, and the run report records what every step received (`report.stages[].context`).

---

## Connect VS Code (Continue) and the Continue CLI

The panel speaks the OpenAI Chat Completions API at `http://<panel>:3131/v1`:

| Model id | What runs |
|---|---|
| `crew-proxy-manager` | The manager plans the task and delegates to employees (the old id `my-ai-team-manager` still works as an alias) |
| `chain:<workflow name>` | That saved workflow, e.g. `chain:Feature Builder` |

Copy [`examples/continue-config.yaml`](examples/continue-config.yaml) to `~/.continue/config.yaml` and replace `YOUR-PANEL-HOST` and `YOUR_API_KEY` - or let the setup wizard generate it (Settings -> *Open setup guide*).

**Tool use (agent mode):** when Continue sends `tools`, the analysis steps of a workflow work on text only and the step marked 🛠 in the workflow editor (default: the last step) receives Continue's tools; its `tool_calls` go back to Continue, which edits the files on your machine. Follow-up rounds with tool results go straight to that step - the chain is not re-run.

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

**Receive results:** set *Settings -> Webhook URL* (or `N8N_WEBHOOK_URL`). The panel POSTs `{source, event, runId, mode, title, status, output, images[], …}` with header `X-Webhook-Event`. Tick which events are sent: `run.completed` (successful run), `run.failed` (error or stopped), `memory.updated`. Installs upgraded from an older version keep sending failed runs as `run.completed` (with `status: "error"`) until you untick *Send failed runs with the old event name*.

**Signing:** with a signing secret (*Settings -> Create signing secret*, or `WEBHOOK_SECRET`) every request carries

```
X-Webhook-Timestamp: 1765156800
X-Webhook-Signature: sha256=<hex HMAC-SHA256(secret, "<timestamp>.<raw body>")>
```

Verify it in n8n (Webhook node -> *Raw Body* on, then a Code node):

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
cp .env.example .env           # optional: keys, LOCAL_API_KEY, ADMIN_PASSWORD, ...
docker compose up -d --build
docker compose logs crew-proxy | grep -A1 "password generated"   # first boot only
```

Open `http://<host>:3131`, sign in, and the setup wizard starts.

**With a local Ollama container** (the override file is layered on top of the main one, so name both):

```bash
docker compose -f docker-compose.yml -f docker-compose.ollama.yml up -d --build
docker compose -f docker-compose.yml -f docker-compose.ollama.yml exec ollama ollama pull qwen2.5-coder:7b
```

Fresh installs then use `http://ollama:11434/v1`; an existing `data/` keeps its saved Ollama address (change it in **Settings -> Providers**). Ollama on the host is reachable as `http://host.docker.internal:11434/v1`.

| Topic | Details |
|---|---|
| Port | Published as `3131:3131`, i.e. on every host interface, LAN included - pages need the login and the API needs `LOCAL_API_KEY`. For this machine only, use `"127.0.0.1:3131:3131"`. Docker-published ports bypass `ufw`/`firewalld`. Set `PUBLIC_URL=http://<lan-ip>:3131` so the API tab and webhooks show the right address. |
| Data & secrets | `.env` is optional. Values the app generates (password, API key, encryption secret) go to `data/secrets.json` (mode 600). When moving an existing install, copy `data/` **and** `.env` (it holds `PROVIDER_KEY_SECRET` for the encrypted provider keys). |
| File ownership | Runs as uid/gid `1000:1000`; set `CREWPROXY_UID` / `CREWPROXY_GID` in `.env` if yours differ (`id -u`, `id -g`). |
| Agent CLIs | Not in the image by default (use Provider/API and Ollama employees). To add them: `docker compose build --build-arg AGENT_CLIS="@openai/codex @google/gemini-cli"`; they still need their own login inside the container. |
| Upgrade | `git pull && docker compose up -d --build` - migrations run on start and keep a `state.json.bak-v<N>` backup. |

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

Everything except `/api/health` and the login endpoint requires either the session cookie (HttpOnly,
SameSite=Strict) or the API key, and failed logins are rate-limited per IP. The API never returns stored
keys, only masked values. A rotated API key is shown once. Provider keys are encrypted at rest, and
outbound webhooks can be signed with HMAC.

Agent CLIs keep their normal approval and sandbox modes (Codex runs with `workspace-write`). Flags that
turn approvals off are never used. Each agent works in its project's workspace folder, and only that
project's output folders are writable. `/`, your home folder and system folders are refused as
workspaces. Files the panel serves from `/output` and `/storyboards` are resolved through symlinks and
must stay inside their folder; anything else gets a 403.

Local Ollama models are used as fallback only if you enable that in Settings. The structure scanner
skips network shares and system folders and never opens `.env`, keys or credential files.

The Docker image runs as a non-root user with all capabilities dropped and `no-new-privileges`. `.env`,
`data/` and `.git` are not copied into the image.

## License

[MIT](LICENSE) © 2026 Masoud Naji

## Design Principles

CrewProxy is designed around flexibility and user control.

- Fully configurable workflows, agents, models, and execution order.
- Provider-independent orchestration with no mandatory AI service.
- Optional external integrations and customizable starter templates.
- Explicit control over routing, fallback behavior, and tool execution.
- Self-hosted architecture with local data ownership.
