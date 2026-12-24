# Relay API

Relay listens on `0.0.0.0:8765` by default. Reach it **only over Tailscale**; never port-forward it.

- All bodies are JSON (`Content-Type: application/json`).
- **Every** request, including the WebSocket upgrade, needs `Authorization: Bearer <token>`.
  The token is generated on first run, saved in `config.toml` and printed in the console.
  WebSocket clients that cannot set headers (browsers) may pass `?token=<token>` instead.
- Errors always look like this, with a matching HTTP status
  (`400` bad input, `401` bad/missing token, `404` not found, `409` conflict, `500` internal):

```json
{ "error": "folder does not exist on the PC: C:\\code\\nope" }
```

Timestamps are RFC 3339 UTC strings. Ids are UUIDs, except message ids, which are increasing integers.

## Contents

- [Server](#server): `GET /info`, `GET /model`, `POST /model/restart`, `GET /stats`
- [Agent settings](#agent-settings): `GET/PATCH /settings`, `GET /models`, `GET/PUT /system-prompt`, `GET /skills`, `GET/POST /tools`, `PUT/DELETE /tools/{name}`, `POST /tools/import`
- [Browse and install](#browse-and-install): `GET /catalog/skills`, `POST/DELETE /catalog/skills/sources`, `POST /catalog/skills/install`, `DELETE /catalog/skills/installed/{folder}`, `GET /catalog/tools`, `GET /catalog/mcp`
- [MCP servers](#mcp-servers): `GET/POST /mcp/servers`, `GET/PUT/DELETE /mcp/servers/{name}`, `POST /mcp/servers/{name}/restart`, `POST /mcp/test`, `POST /mcp/import`
- [Projects](#projects): `GET/POST /projects`, `GET/PATCH/DELETE /projects/{id}`
- [Sessions](#sessions): `GET/POST /projects/{id}/sessions`, `GET/PATCH/DELETE /sessions/{id}`
- [Messages and tasks](#messages-and-tasks): `GET /sessions/{id}/messages`, `POST /sessions/{id}/prompt`, `POST /sessions/{id}/stop`, `POST /sessions/{id}/steer`, `POST /sessions/{id}/approval`, `POST /sessions/{id}/answer`
- [Always-allow rules and activity](#always-allow-rules-and-activity): `GET/POST /approval-rules`, `DELETE /approval-rules/{id}`, `GET/DELETE /activity`
- [Background tasks](#background-tasks): `GET/POST /queue`, `DELETE /queue/{id}`, `POST /queue/{id}/first`, `POST /queue/clear`, `GET/POST /schedules`, `GET/PATCH/DELETE /schedules/{id}`, `POST /schedules/{id}/run`, `GET /notices`
- [Linked computers](#linked-computers): `GET /hello`, `POST /devices/pair-code`, `POST /devices/claim`, `GET /devices/link`, `GET/PATCH/DELETE /devices/{id}`, `GET /devices/{id}/browse`
- [Your documents](#your-documents): `GET/POST /knowledge`, `DELETE /knowledge/{id}`, `POST /knowledge/{id}/reindex`, `GET /knowledge/search`, `GET /knowledge/browse`
- [Push tokens](#push-tokens): `POST/DELETE /push-tokens`
- [WebSocket](#websocket-get-sessionsidws): `GET /sessions/{id}/ws` and every event type
- [Objects](#objects): Project, Session, Message, ModelStatus

---

## Server

### `GET /info`

Server and model overview.

```json
{
  "name": "relay",
  "version": "0.1.0",
  "hostname": "DESKTOP-PC",
  "os": "windows",
  "started_at": "2026-11-03T09:12:44.120+00:00",
  "uptime_seconds": 3600,
  "projects": 3,
  "push_enabled": true,
  "max_steps": 50,
  "model": { "...": "see ModelStatus" },
  "gpus": [ { "name": "NVIDIA GeForce RTX 5090", "vram_mb": 32607 } ],
  "tailscale": { "dns_name": "my-pc.tail1234.ts.net", "ip": "100.101.102.103" }
}
```

`gpus` is empty without an NVIDIA GPU; `tailscale` is `null` when Tailscale isn't running on the PC.

### `GET /model`

Returns a [ModelStatus](#modelstatus).

```json
{
  "state": "ready",
  "message": null,
  "external": false,
  "pid": 12345,
  "port": 8080,
  "model_path": "C:\\Users\\me\\.lmstudio\\models\\Qwen\\model-Q6_K.gguf",
  "recent_restarts": 0,
  "since": "2026-11-03T09:13:30.002Z",
  "gpu_fit": null
}
```

`state` is `starting`, `ready` or `error`.

`gpu_fit` is set when the model doesn't fully fit on the GPU at its context length, so llama.cpp keeps part of it in
system memory and replies are slower: `{ "gpu_layers": 58, "context_size": 262144, "fits_at_context": 131072 }`.
`fits_at_context` is the largest context at which the whole model fits, or `null` if none does. Relay checks with
`llama-fit-params` (next to llama-server) before each launch when `gpu_layers` is 99 or more.

### `POST /model/restart`

Stops llama-server (if Relay launched it) and starts it again; also clears the
"gave up after 3 restarts" error state. Returns `202` immediately; poll `GET /model`.

```json
{ "ok": true }
```

---

### `GET /stats`

Speed and memory, for the Speed and memory screen. Speeds count since Relay started; each linked computer that is
online is asked for its memory (older versions answer `null`).

```json
{
  "brain": {
    "name": "DESKTOP-1", "os": "windows",
    "model": { "state": "ready", "file": "Qwen3-4B-Q4_K_M.gguf" },
    "memory": { "total_mb": 65448, "used_mb": 21004, "model_mb": 3120 },
    "gpus": [ { "name": "NVIDIA GeForce RTX 5090", "total_mb": 32607, "used_mb": 9210 } ]
  },
  "speeds": [
    { "model": "Qwen3-4B-Q4_K_M.gguf", "replies": 12, "tokens": 4810, "avg_tokens_per_sec": 141.2,
      "last_tokens_per_sec": 138.9, "last_prompt_per_sec": 2210.0, "last_at": "2026-11-11T06:10:00.000Z" }
  ],
  "devices": [ { "id": "…", "name": "Laptop", "os": "linux", "connected": true,
                 "memory": { "total_mb": 15890, "used_mb": 6020 } } ]
}
```

`memory.model_mb` is llama-server's memory, when Relay started it. `gpus` is empty without `nvidia-smi`.

## Agent settings

Everything here is saved to `config.toml` on the PC.

### `GET /settings`

```json
{
  "settings": {
    "agent": {
      "max_steps": 50,
      "command_timeout_seconds": 120,
      "approval": "never",
      "thinking": true,
      "tools": { "list_dir": true, "read_file": true, "write_file": true, "edit_file": true, "run_command": true }
    },
    "sampling": {
      "temperature": 0.6, "top_p": 0.95, "top_k": 20, "min_p": 0.0,
      "repeat_penalty": 1.0, "presence_penalty": 0.0, "max_tokens": 0
    },
    "llama": {
      "llama_server_path": "C:\\Users\\me\\AppData\\Local\\Relay\\llama.cpp\\b7000\\llama-server.exe",
      "model_path": "C:\\Users\\me\\.lmstudio\\models\\…\\model-Q6_K.gguf",
      "models_dirs": [], "port": 8080, "context_size": 65536, "gpu_layers": 99,
      "flash_attn": "on", "cache_type_k": "q8_0", "cache_type_v": "q8_0", "extra_args": [],
      "health_timeout_seconds": 600, "model_name": "local", "auto_setup": true
    },
    "push": { "enabled": true },
    "disabled_skills": []
  },
  "defaults": { "...": "the same shape with default values" },
  "tools": [ { "name": "run_command", "description": "Run PowerShell commands" } ],
  "cache_types": ["f16", "bf16", "q8_0", "q5_1", "q5_0", "q4_1", "q4_0"],
  "gpus": [ { "name": "NVIDIA GeForce RTX 5090", "vram_mb": 32607 } ]
}
```

- `agent.approval`: `never`, `commands` (ask before `run_command`) or `all_changes` (also before `write_file` and
  `edit_file`).
- `agent.thinking` is sent as `chat_template_kwargs.enable_thinking`.
- `sampling.max_tokens`: `0` means no limit.
- `llama.*` become llama-server arguments: `-m <model_path> --port <port> --jinja [-ngl <gpu_layers>]
  -c <context_size> --flash-attn <flash_attn> --cache-type-k <cache_type_k> --cache-type-v <cache_type_v>
  <extra_args…> --host 127.0.0.1`. `gpu_layers` of 99 or more leaves `-ngl` out, so llama-server's `--fit` puts as
  many layers on the GPU as fit instead of spilling into shared GPU memory.

- `routing`: `{enabled, quick_model, heavy_model, quick_max_words}`. With `enabled` and a `quick_model`, a prompt in a
  chat or project that doesn't pick its own model goes to `quick_model` when it looks like a quick question, and
  to `heavy_model` (empty = the default model) otherwise. Project work (tools), attachments, code, prompts longer
  than `quick_max_words` (default 60), requests like "write", "fix" or "summarize", and any chat that already
  needed the big model count as heavy. A quick question uses the big model when that one is already loaded, and
  routing uses the loaded model instead of waiting while another chat runs. Changes apply from the next prompt.

The token, bind address, shell and extra skill folders are not exposed and can't be changed through the API.

### `PATCH /settings`

A partial update: send only what changes, nested by section.

```json
{ "sampling": { "temperature": 0.2 }, "agent": { "approval": "commands" } }
```

```json
{ "settings": { "...": "all settings after the change" }, "model_restarting": false }
```

Changes to the `llama` section restart llama-server (`model_restarting: true`); everything else applies from the
next prompt. Unknown keys, wrong types, `null`, out-of-range values (for example temperature outside 0–2),
`--host`/`--port`/`-m` in `extra_args`, a `model_path` that isn't an existing `.gguf` file, and a
`llama_server_path` that doesn't exist are rejected with `400` and nothing is saved.

### `GET /models`

GGUF files found on the PC (LM Studio's folders, Relay's `models` folder, `llama.models_dirs`), plus the configured
model if it lives elsewhere. Select one with `PATCH /settings` `{"llama": {"model_path": "…"}}`.

```json
{
  "models": [ { "path": "C:\\…\\model-Q6_K.gguf", "name": "model-Q6_K.gguf", "size_bytes": 22548578304 } ],
  "current": "C:\\…\\model-Q6_K.gguf",
  "dirs": ["C:\\Users\\me\\AppData\\Local\\Relay\\models", "C:\\Users\\me\\.lmstudio\\models"],
  "vram_mb": 32607
}
```

### `GET /system-prompt`

```json
{ "content": "You are Relay, …", "default": "You are Relay, …", "path": "C:\\…\\system_prompt.md" }
```

### `PUT /system-prompt`

`{"content": "…"}` replaces `system_prompt.md` (max 200,000 bytes). Empty or whitespace-only content restores the
default. Returns `{"content": "…"}`.

### `GET /skills`

```json
{
  "skills": [ { "name": "pdf", "description": "Read PDFs", "path": "C:\\…\\pdf\\SKILL.md", "enabled": true } ],
  "roots": ["C:\\…\\Relay\\skills", "C:\\Users\\me\\.lmstudio\\skills"]
}
```

Turn skills off with `PATCH /settings` `{"disabled_skills": ["pdf"]}`.

---

### `GET /tools`

Every tool the agent can use: `builtin` (each with `name`, `summary`, `enabled` and `definitions`, what the model is
told), `custom` (the user's own tools), `shell` and `default_timeout`. Built-in tools are turned on and off with
`PATCH /settings` (`agent.tools`).

### `POST /tools` → `201`, `PUT /tools/{name}`, `DELETE /tools/{name}`

Add, replace (and possibly rename) or delete a tool of the user's own. Each answers with the same body as `GET /tools`.

```json
{
  "name": "git_log",
  "description": "Show the latest commits. Use it when asked what changed recently.",
  "command": "git log --oneline -n {count}",
  "parameters": [{ "name": "count", "description": "How many commits", "required": true }],
  "enabled": true,
  "timeout_seconds": 0
}
```

The model calls it like any tool. Relay puts each value into the command quoted for the shell (a missing optional
value is left out) and runs it in the project folder as a `run_command`, so approvals, always-allow command rules and
the command guard all apply. The approval request then has `name: "run_command"`, the expanded command in `arguments`
and `via_tool: "git_log"`. Custom tools aren't offered in plain chats. `400` for an invalid tool (bad name, a built-in
name, no description or command, a parameter the command doesn't use), `409` if the name is taken.

### `POST /tools/import`

Adds several tools of the user's own at once, from a file shared by someone or exported on another computer.

```json
{ "tools": [{ "name": "git_log", "description": "…", "command": "git log --oneline -n {count}", "parameters": [] }] }
```

Every imported tool comes in turned off (`enabled` in the request is ignored), so nothing runs until the user has read
its command and turned it on. A tool with the name of an existing one replaces it. All or nothing: `400` if any tool is
invalid, if two have the same name or if the list is empty. Answers with the same body as `GET /tools`, plus
`imported`, the names added.

The app's export file is `{"kind": "relay-tools", "version": 1, "shell": "powershell.exe", "exported_at": "…",
"tools": [...]}`, with each tool as above minus `enabled`. The app also reads a bare list of tools or a single tool.

## Browse and install

Skills from public GitHub collections, ready-made tools, and MCP servers from the official MCP registry. Relay reads
GitHub and the registry itself, so the phone needs no internet access of its own. `502` when GitHub or the registry
can't be reached.

### `GET /catalog/skills?source=owner/repo&refresh=true`

The skill collections and the skills in one of them (the first when `source` is left out). `anthropics/skills` is
always listed; the user's own are in `skill_sources` in config.toml. A collection is a GitHub repository, optionally
a folder and a branch: `owner/repo/folder@branch`. Listings are kept for 15 minutes; `refresh=true` reads GitHub again.

```json
{
  "source": "anthropics/skills",
  "repo": "anthropics/skills",
  "commit": "f1e2…",
  "skills": [
    {
      "path": "skills/pdf",
      "name": "pdf",
      "description": "Use this skill whenever the user wants to do anything with PDF files…",
      "files": 9,
      "bytes": 61234,
      "url": "https://github.com/anthropics/skills/tree/f1e2…/skills/pdf",
      "installed": { "folder": "pdf", "update_available": false, "installed_at": "…" },
      "name_taken": false
    }
  ],
  "sources": [{ "source": "anthropics/skills", "builtin": true }],
  "installed": [{ "folder": "pdf", "source": "anthropics/skills", "repo": "anthropics/skills", "path": "skills/pdf", "commit": "f1e2…", "version": "73bd…", "installed_at": "…" }]
}
```

`name_taken` means a skill with that name is already there from somewhere else (bundled, or a folder the user made).
`update_available` means a file in that skill folder changed on GitHub since it was installed. When a collection can't
be read, the answer is still `200` with `skills: []` and an `error`.

### `POST /catalog/skills/sources` → `201`, `DELETE /catalog/skills/sources?source=…`

Add (`{"source": "https://github.com/owner/repo/tree/main/skills"}`, also `owner/repo`) or remove a collection. Relay
reads it first: `400` if it isn't a repository or has no skills. The answer has the saved spelling in `source`.

### `POST /catalog/skills/install`

`{"source": "anthropics/skills", "path": "skills/pdf"}` downloads that folder (at most 400 files and 50 MB) into
`skills/<folder>` in the data folder, with a `.relay-skill.json` saying where it came from. Installing again updates it.
`409` if a folder with that name is there and Relay didn't install it from the same place. Answers
`{"installed": {"folder": "pdf", …}, "name": "pdf"}`.

### `DELETE /catalog/skills/installed/{folder}` → `204`

Removes a skill Relay installed. `404` for folders without `.relay-skill.json` (the user's own are never deleted).

### `GET /catalog/tools`

Ready-made tools written for this PC's shell (PowerShell, sh, or only the shell-neutral ones for cmd), as bodies for
`POST /tools`, with `installed` when the user has a tool of that name.

```json
{ "shell": "powershell.exe", "tools": [{ "title": "Search the code", "category": "Files", "installed": false, "tool": { "name": "search_text", "description": "…", "command": "…", "parameters": [ … ], "enabled": true, "timeout_seconds": 0 } }] }
```

### `GET /catalog/mcp?q=github&cursor=…`

Searches the official MCP registry (latest versions, active servers) and turns each result into ways to run it. Best
matches first: the service's own publisher (`io.github.github/…`, `com.notion/…`), then exact names.

```json
{
  "servers": [
    {
      "id": "io.github.github/github-mcp-server",
      "name": "github",
      "title": "GitHub",
      "description": "Connect AI assistants to GitHub…",
      "version": "2.3.0",
      "repository": "https://github.com/github/github-mcp-server",
      "website": "",
      "options": [
        {
          "kind": "oci",
          "label": "Docker image",
          "package": "ghcr.io/github/github-mcp-server",
          "supported": true,
          "command": "docker",
          "args": ["run", "-i", "--rm", "-e", "GITHUB_PERSONAL_ACCESS_TOKEN={token}", "ghcr.io/github/github-mcp-server:2.3.0"],
          "url": "",
          "inputs": [
            { "target": "arg", "name": "token", "description": "…", "required": false, "secret": true, "default": "", "template": "GITHUB_PERSONAL_ACCESS_TOKEN={token}", "arg_index": 4, "drop_index": 3 }
          ]
        },
        { "kind": "remote", "label": "Hosted server", "supported": true, "command": "", "args": [], "url": "https://api.githubcopilot.com/mcp/",
          "inputs": [{ "target": "header", "key": "Authorization", "name": "Authorization", "required": false, "secret": true, "default": "Bearer " }] }
      ]
    }
  ],
  "next_cursor": "…"
}
```

`kind` is `npm` (`npx -y pkg@version`), `pypi` (`uvx pkg==version`), `oci` (`docker run -i --rm …`) or `remote`
(Streamable HTTP). Others, and SSE-only remotes, have `supported: false` and a `reason`. To install, fill each input:
`env` and `header` inputs set `env[key]` / `headers[key]`; `arg` inputs go into `args[arg_index]`. With a `template`,
the value replaces `{name}` in it. An optional `arg` left empty removes `arg_index` and `drop_index` (its flag). Then
`POST /mcp/servers` with `command`, `args`, `env` (or `url`, `headers`).

## MCP servers

MCP (Model Context Protocol) servers give the agent tools other people publish (GitHub, databases, Home Assistant
and so on). A server is either a program Relay starts on the PC and talks to over stdin/stdout (`command`), or a
Streamable HTTP address (`url`). Relay connects to every enabled server when it starts and whenever the list
changes, and offers their tools to the model in every chat (plain chats too) as `<server>__<tool>`. They run on the
PC, even for a project on a linked computer.

Approvals: with `agent.approval` set to `commands` or `all_changes`, each call is asked about, unless the server marks
the tool read-only (`readOnlyHint`) or the server is `trusted`. The approval request then has `name` set to
`<server>__<tool>`, the tool's JSON `arguments` and `mcp: {server, tool, title?, destructive}`. "Always allow"
saves an `mcp` rule for that one tool. Calls show in the activity log with their arguments as `detail`.

### Server body

```json
{
  "name": "github",
  "description": "My repositories",
  "enabled": true,
  "command": "npx",
  "args": ["-y", "@modelcontextprotocol/server-github"],
  "env": { "GITHUB_PERSONAL_ACCESS_TOKEN": "ghp_..." },
  "cwd": "",
  "url": "",
  "headers": {},
  "timeout_seconds": 0,
  "disabled_tools": ["delete_repository"],
  "trusted": false
}
```

`name`: a lowercase letter, then `a-z`, `0-9` and single `_`, at most 32 characters. `url` set means HTTP (then
`command`, `args` and `env` are ignored); otherwise `command` is required. On Windows a bare `npx` or `uvx` is found on
the PATH (`.cmd` launchers included). `cwd` empty = Relay's data folder. `timeout_seconds`: one tool call, 0 = 120.
`disabled_tools` are the server's own tool names. Every field but `name` and `command`/`url` may be left out.

Answers add `transport` (`stdio` or `http`) and `status`:

```json
{
  "state": "ready",
  "error": null,
  "tools": [
    { "name": "create_issue", "exposed_name": "github__create_issue", "title": "Create issue",
      "description": "...", "input_schema": {"type": "object", "properties": {}}, "read_only": false,
      "destructive": true, "enabled": true }
  ],
  "server_info": { "name": "github-mcp", "version": "1.2.0" },
  "connected_at": "2026-11-28T06:30:00Z"
}
```

`state` is `off` (disabled), `starting`, `ready` or `error` (with `error`, including the last lines the program
printed). A server that stops is restarted when a chat next needs it; one that failed to start is tried again after a
minute.

### `GET /mcp/servers`, `GET /mcp/servers/{name}`

`{ "servers": [Server] }`, or one server.

### `POST /mcp/servers` → `201`, `PUT /mcp/servers/{name}`, `DELETE /mcp/servers/{name}`

Add, replace (and possibly rename) or delete a server. Adding answers at once with `state: "starting"`; poll until
it's `ready` or `error`. Replacing reconnects only if how it's started changed (not for `description`, `trusted`,
`disabled_tools` or `timeout_seconds`). Delete answers with the list. `400` for an invalid server, `409` if the name
is taken.

### `POST /mcp/servers/{name}/restart`

Stops and starts the server; answers when it's connected or failed. `409` if it's turned off.

### `POST /mcp/test`

Same body as `POST /mcp/servers`; nothing is saved. Starts the server, lists its tools and stops it:
`{ "ok": true, "tools": [...], "server_info": {...} }` or `{ "ok": false, "tools": [], "error": "..." }`. The first
start of an `npx`/`uvx` server can take a minute while it downloads.

### `POST /mcp/import`

`{ "config": <JSON text or object>, "replace": false }`: adds the servers from a config in the form most MCP
servers document (`{"mcpServers": {"name": {"command", "args", "env"}}}`, also `{"servers": ...}`, `url` and
`headers` for HTTP). Names are made to fit (`Home Assistant` → `home_assistant`). Servers whose name exists are
skipped unless `replace`. Answers `{ "servers": [...], "added": [...], "skipped": [...] }`.

## Projects

A project is a name plus an absolute folder path. The folder is on the brain, or on a
[linked computer](#linked-computers) when `device_id` is set. The agent's tools are confined to that folder.

Every project in a response carries `location`, which computer its folder is on:

```json
{ "kind": "brain", "name": "DESKTOP-WILL", "online": true }
{ "kind": "device", "device_id": "c687…", "name": "laptop", "online": false }
{ "kind": "none" }
```

(`none` is the built-in plain-chats space, which has no folder.)

### `GET /projects`

```json
{
  "projects": [
    { "id": "8f1c…", "name": "my-app", "path": "C:\\code\\my-app", "created_at": "2026-11-03T09:20:00.000Z" }
  ]
}
```

### `POST /projects` → `201`

`name` is optional (defaults to the folder name). The path must be absolute and exist; it is stored canonicalized.

```json
{ "name": "My app", "path": "C:\\code\\my-app" }
```

```json
{ "project": { "id": "8f1c…", "name": "My app", "path": "C:\\code\\my-app", "created_at": "…" } }
```

`409` if the folder is already a project.

For a folder on a linked computer, add `device_id`; `path` is then an absolute path on that computer, inside the
folder it shares (empty: the shared folder itself). The computer must be connected; it checks the folder.

```json
{ "device_id": "c687…", "path": "/home/will/code/website" }
```

### `GET /projects/{id}`

```json
{ "project": { "id": "8f1c…", "name": "My app", "path": "C:\\code\\my-app", "instructions": "", "created_at": "…" } }
```

### `PATCH /projects/{id}`

All fields optional. `instructions` (max 50,000 bytes) is added to the system prompt for this project's sessions.
`memory` replaces the notes the agent keeps with its `remember` tool (one per line, also added to the system
prompt). `check_command` is one line Relay runs after the agent changes files; when it fails, its output goes back
to the agent to fix (`""` turns checks off).

```json
{ "name": "Renamed", "path": "D:\\work\\my-app", "instructions": "Run npm test before finishing." }
```

```json
{ "project": { "id": "8f1c…", "name": "Renamed", "path": "D:\\work\\my-app", "created_at": "…" } }
```

### `DELETE /projects/{id}`

Removes the project, its sessions and messages **from Relay only**. The folder on disk is never touched.
`409` while a task is running in one of its sessions.

```json
{ "ok": true }
```

---

## Sessions

### `GET /projects/{id}/sessions`

Newest activity first.

```json
{
  "sessions": [
    {
      "id": "c2d7…",
      "project_id": "8f1c…",
      "title": "Fix the build",
      "status": "done",
      "error": null,
      "created_at": "2026-11-03T09:21:00.000Z",
      "updated_at": "2026-11-03T09:25:41.380Z"
    }
  ]
}
```

`status` is `idle`, `running`, `done`, `error` or `stopped`. `error` holds the message when status is `error`.

### `POST /projects/{id}/sessions` → `201`

The body is optional. Without a title the session is named after the current time
(titles are sent in push notifications, so they are never derived from prompt text).

```json
{ "title": "Fix the build" }
```

```json
{ "session": { "id": "c2d7…", "project_id": "8f1c…", "title": "Fix the build", "status": "idle", "error": null, "created_at": "…", "updated_at": "…", "kind": "" } }
```

`{"kind": "leader"}` starts the project's **task leader** (not in plain chats). A leader can read files but
not change them; it hands each small step to a fresh **worker** chat (`kind: "worker"`) with the `delegate` tool.
Before any worker starts it calls `plan` with every step of the request (`{"steps": ["…", "…"]}`, one short goal each),
so the app shows the whole list first. Each `delegate` then fills in the next planned step (or the one `continue_step`
names). New work without a plan made since the user's latest message is sent back ("Plan first"); carrying on an
earlier step's chat needs none. A later `plan` replaces only the steps not started yet, and planned steps are marked
`stopped` if the leader is stopped or fails before reaching them.
The brief is a fixed form (goal, files, the user's exact words, constraints, `done_when` checks) that Relay
validates before anything runs: quotes must really be in the leader chat, files must exist, checks need their
fields, and vague references ("as discussed above") are refused. Workers run through the task queue, one at a time,
in the leader's project with its rules and approvals; they finish with a structured `report`. Relay then runs the
checks itself (`file_exists`, `file_contains`, `command_succeeds`, `command_output_contains`) and a short fresh
review request (JSON-schema constrained) compares the result with the user's words. A step passes only when the
worker finished, reported `done`, every check passed and the review said pass. At most 12 workers per message to the
leader. A brief with command checks asks for approval like `run_command` does.

Edits go back to the chat that did the work: each worker chat is a **step**, and `continue_step: N` in a brief sends it
to step N's worker chat as its next **round** (it already has the context; its chat is summarized as usual when it gets
long). `continue_step: 0` starts a new worker on purpose. Without it, a brief that touches a file an earlier step worked
on (changed, read or checked) is sent back naming that step. The leader's system prompt lists the steps so far with
their files, so it can route later edits even after its own chat was summarized.

### `GET /sessions/{id}/delegations`

A leader's steps, oldest first, or for a worker chat the step it belongs to (`parent`).

```json
{ "kind": "leader", "active": 0, "limit": 12, "parent": null, "asked_at": "…",
  "delegations": [{ "id": "…", "leader_id": "…", "worker_id": "…", "worker_title": "Create hello.txt…",
    "brief": { "goal": "…", "files": [], "user_words": ["…"], "constraints": [], "done_when": [{ "kind": "file_exists", "path": "hello.txt" }] },
    "status": "passed", "report": { "status": "done", "changed_files": ["hello.txt"], "summary": "…", "uncertain": [] },
    "checks": [{ "check": "the file hello.txt exists", "passed": true }],
    "verdict": { "verdict": "pass", "reason": "…" }, "error": null, "created_at": "…", "started_at": "…", "finished_at": "…", "planned": true, "step": 1, "round": 1 }] }
```

`status` is `planned` (in the plan, no worker yet: `worker_id` and `started_at` are null), `queued`, `running`, `checking`, `verifying`, `passed`, `failed` or `stopped`. The leader's WebSocket
also gets a `delegation` event (`{"type": "delegation", "delegation": {…}}`) on every change.

`asked_at` is when the user sent the message that the latest steps answer: the newest user message at or before the
newest step was planned or started (`""` if none). The steps panel lists the steps from then on, and folds older ones
into "Earlier steps".

### `GET /sessions/{id}`

```json
{ "session": { "id": "c2d7…", "title": "Fix the build", "status": "running", "...": "…" } }
```

### `PATCH /sessions/{id}` (rename)

```json
{ "title": "Fix the release build" }
```

```json
{ "session": { "id": "c2d7…", "title": "Fix the release build", "...": "…" } }
```

### `DELETE /sessions/{id}`

`409` while its task is running.

```json
{ "ok": true }
```

---

## Messages and tasks

### `GET /sessions/{id}/messages`

Paginated, always returned in ascending `id` order.

| Query | Meaning |
|---|---|
| *(none)* | the newest `limit` messages |
| `before=<id>` | the newest `limit` messages older than `id` (scroll back) |
| `after=<id>` | the oldest `limit` messages newer than `id` (catch up after reconnect) |
| `limit` | 1 to 500, default 50 |

`has_more` tells whether more messages exist in the paging direction.

```json
{
  "messages": [
    { "id": 41, "session_id": "c2d7…", "role": "user", "content": "create hello.txt containing hi", "created_at": "…" },
    {
      "id": 42, "session_id": "c2d7…", "role": "assistant",
      "content": "I'll create the file.",
      "reasoning": "The user wants a file…",
      "tool_calls": [ { "id": "call_1", "name": "write_file", "arguments": "{\"path\":\"hello.txt\",\"content\":\"hi\"}" } ],
      "created_at": "…"
    },
    {
      "id": 43, "session_id": "c2d7…", "role": "tool",
      "content": "wrote hello.txt (2 bytes)",
      "tool_call_id": "call_1", "tool_name": "write_file",
      "created_at": "…"
    },
    { "id": 44, "session_id": "c2d7…", "role": "assistant", "content": "Created hello.txt.", "created_at": "…" }
  ],
  "has_more": false
}
```

### `POST /sessions/{id}/prompt` → `202`

Stores the prompt and starts the agent as a background task (it keeps running if the phone disconnects).
`409` if a task is already running in this session; `400` for an empty prompt.

```json
{ "content": "Run the tests and fix any failures" }
```

Optional: `"voice": true` marks a prompt spoken in the phone's voice mode. For that prompt only, the model is asked
to answer in short plain spoken sentences (no Markdown, code or links), because the phone reads the reply aloud.

```json
{
  "message": { "id": 45, "session_id": "c2d7…", "role": "user", "content": "Run the tests and fix any failures", "created_at": "…" },
  "status": "running"
}
```

The task loops (model → tools → model) until the model answers without tool calls or 50 steps pass.
Its end state is `done`, `error` or `stopped`.

### `POST /sessions/{id}/stop`

Cancels the running task, including killing a running command and its child processes.
`stopping` is `false` if nothing was running. A task that hasn't wound down 10 seconds later is ended outright and
its chat marked `stopped`. (A task that crashes is marked `error` the same way, so a chat never stays `running`.)

```json
{ "stopping": true }
```

### `POST /sessions/{id}/steer`

A message for the agent while it works, to steer it with new information or a change of plan. The agent reads it
after its current step (the model reply being written, or the tool call running), as a user message after the
tool results, and carries on from there. If the reply being written was the final answer, the run continues and
answers the new message too. Messages are never put in the middle of a model reply or between a tool call and its
result, so the history the model sees stays well formed.

```json
{ "text": "Use the staging database, not production" }
```

`202` with the messages still waiting to be read: `{ "pending": ["Use the staging database, not production"] }`.
`409` when nothing is running in the chat (or the run is just finishing): send it as a prompt, or queue it with
`POST /queue`. If the task is stopped (or fails) before it reads them, the waiting messages are queued as one
follow-up for the chat (see [Background tasks](#background-tasks)), so they are sent next and not lost.

---

### `POST /sessions/{id}/approval`

Answers the tool call the agent is waiting on (see `approval_request` below).

```json
{ "tool_call_id": "call_3", "decision": "approve", "note": null }
```

`decision` is `approve`, `approve_all` (this call and every later one in the current task), `always_allow` or
`deny`. With `deny`, an optional `note` is passed to the model as the reason. Returns `{"ok": true}`, or `409` if
nothing is waiting or the id doesn't match.

`always_allow` approves the call and saves an always-allow rule (see below) so calls like it aren't asked about
again. The rule is the request's `suggested_rule` unless the body carries its own `rule`. The saved rule comes
back as `"rule"`.

### `POST /sessions/{id}/answer`

Answers a question the agent asked with its `notify` tool (see `question` below): a quick reply or typed text.

```json
{ "question_id": "call_7", "answer": "Keep both" }
```

The answer becomes the tool's result (`The user answered: Keep both`). Returns `{"ok": true, "late": false}`. If the
agent stopped waiting but the chat still runs, the answer goes in as a steering message instead (`"late": true`);
otherwise `409`. A message sent with `POST /sessions/{id}/steer` while a question waits also answers it.

## Always-allow rules and activity

A rule skips the question for tool calls it covers. Rules never run a tool that is turned off, and only matter
when `agent.approval` asks about something.

| `kind` | Covers | `pattern` |
| --- | --- | --- |
| `command` | `run_command` | Words the command starts with: `git status` covers `git status -s`, not `git statusx` or `git push`. A command with `; & \| $ \` < > ( ) { }` or a line break is never covered. |
| `files` | `write_file`, `edit_file` | A folder in the project (`src`, or `.` for all of it). Always tied to one project. Paths with `..` are never covered. |
| `web` | `fetch_url` | A site: `docs.rs` covers `docs.rs` and its subdomains. |
| `mcp` | MCP server tools | A tool as the model calls it, `github__create_issue`, or `github__*` for every tool of that server. |

`project_id` is the project the rule applies to, or `null` for every project.

### `GET /approval-rules`

`{"rules": [{"id": 3, "kind": "command", "pattern": "git status", "project_id": "…", "project_name": "app", "created_at": "…", "uses": 12, "last_used_at": "…"}]}`

### `POST /approval-rules`

Body `{"kind": "web", "pattern": "https://www.docs.rs/serde", "project_id": null}`. Returns the saved rule
(the pattern is tidied, here to `docs.rs`). Saving the same rule twice returns the existing one. `400` for a
pattern that can't be a rule.

### `DELETE /approval-rules/{id}`

`{"ok": true}`, or `404`.

### `GET /activity`

Every tool call the agent made, newest first, and how it got to run. Entries stay when a chat is deleted.
Query: `before` (an entry id, for the next page), `limit` (default 50, at most 200), `project_id`, `session_id`,
and `filter`: `commands`, `files` (writes and edits), `web`, `asked` (you answered) or `denied`.

```json
{
  "entries": [
    {
      "id": 812, "at": "…", "project_id": "…", "project_name": "app", "session_id": "…", "session_title": "Fix build",
      "tool": "run_command", "detail": "git status -s", "decision": "rule", "rule_id": 3, "is_error": false,
      "session_exists": true
    }
  ],
  "has_more": true
}
```

`detail` is the command, path, address or search, never file contents. `decision` is `auto` (nothing asked),
`rule`, `allowed`, `allowed_all`, `denied`, `stopped` or `off` (the tool is turned off). The newest 20,000
entries are kept.

### `DELETE /activity`

Clears the log: `{"removed": 812}`.

## Background tasks

The **queue** runs prompts one after another on the brain, each in its own chat, whether or not a phone is
connected. A **schedule** adds a prompt to the queue at set times. Times of day are the brain's local time; stored
times are UTC (RFC 3339). Finished tasks notify the phone like any other chat.

### `GET /queue`

```json
{ "items": [QueueItem], "queued": 2, "running": 1 }
```

Running first, then waiting in order, then up to 100 recently finished. `QueueItem`:

```json
{
  "id": "…", "project_id": "chats", "project_name": "Chats",
  "session_id": "…", "session_title": "Morning summary",
  "schedule_id": null, "follow_up": false, "allow_all": false,
  "name": "Morning summary", "prompt": "…",
  "status": "queued | running | done | error | stopped", "error": null,
  "created_at": "…", "started_at": null, "finished_at": null,
  "needs_approval": true
}
```

### `POST /queue` → `201`

`{"prompt": "…", "name": "optional", "project_id": "optional, default chats"}` runs in a new chat when the
background tasks before it are done (one runs at a time).

`{"prompt": "…", "session_id": "…"}` is a **follow-up**: the next message of that chat, sent as soon as its current
run ends. Follow-ups don't wait for other queued work. Text only. Returns `{"item": QueueItem}`.

Add `"allow_all": true` to let the task act without asking: its tool calls skip the "Ask before acting" setting,
so an unattended task can't hold up the queue waiting for an answer. Off by default.

### `DELETE /queue/{id}`

Cancels a waiting task, stops a running one (its chat is kept), or hides a finished one. A running item whose chat
no longer runs anything is marked `stopped` right away.

### `POST /queue/{id}/first`

Moves a waiting task to the front of the line. `409` if it isn't waiting.

### `POST /queue/clear`

Removes finished tasks from the list: `{"removed": 3}`.

### `GET /schedules`, `GET /schedules/{id}`

`{"schedules": [Schedule], "timezone": "+01:00"}`. `Schedule`:

```json
{
  "id": "…", "project_id": "chats", "project_name": "Chats",
  "name": "Morning summary", "prompt": "…",
  "repeat": { "kind": "daily", "time": "08:00", "days": [1, 2, 3, 4, 5] },
  "same_chat": false, "allow_all": false, "enabled": true,
  "next_run": "2026-11-12T07:00:00.000Z", "last_run": null,
  "last_session_id": null, "last_status": null, "created_at": "…"
}
```

`repeat` is one of:

- `{"kind": "daily", "time": "HH:MM", "days": [1..7]}`: Monday is 1; empty `days` means every day.
- `{"kind": "every", "minutes": 60}`: 5 minutes to 31 days.
- `{"kind": "once", "at": "2026-11-12T08:00"}`: turns itself off after running.

`same_chat: true` continues one chat on every run instead of starting a new one. Runs missed while the brain was
off happen once when it starts again.

### `POST /schedules` → `201`, `PATCH /schedules/{id}`

Body: any of `name`, `prompt`, `project_id`, `repeat`, `same_chat`, `allow_all`, `enabled` (`prompt` and `repeat`
are required to create). `allow_all: true` makes every run act without asking, as for `POST /queue`. Changing `repeat` or turning it on recomputes `next_run`. `400` for a time that has passed. An edit also
applies to the schedule's runs still waiting in the queue; a run already going keeps its prompt. A due run isn't
queued while an earlier run of the same schedule is still waiting or running.

### `DELETE /schedules/{id}`

Deletes it and its runs still waiting; chats from earlier runs stay.

### `POST /schedules/{id}/run` → `201`

Adds a run to the queue now, without changing `next_run`.

### `GET /notices?after={id}&limit=20`

What finished, failed, was stopped or asked for approval since notice `after` (oldest first):
`{"notices": [{"id": 12, "at": "…", "status": "done", "project_id": "…", "project_name": "…",
"session_id": "…", "title": "Morning summary", "summary": "3 new emails, none urgent; rain after 4 PM."}],
"last_id": 12}`. Without `after`, only `last_id`. The Android app without a push service checks this every 15 minutes
or so, so tasks that ran while it was closed still notify.

`title` is the task's name for a queued or scheduled run (otherwise the chat's title). `summary` is one or two plain
lines on what happened, at most 110 characters, sized for a collapsed notification, or `null`: for a task the model
writes it from the last reply, for a chat it is the reply's first lines, for a failure the error. Notifications show it
as **"Morning summary · Done"** over the summary. Expo push never carries the summary, since it passes through Expo's
servers.

The agent's own notifications (the `notify` tool, on by default under `agent.tools.notify`) are notices too:
`status` `update` with an optional `progress` (0 to 100), and `question` with `replies` (up to three), `question_id`
and, once settled, `answer` (`""` when nobody answered in time). Its `done` note replaces the usual summary and title of
the run's `done` notice.

`GET /notices?session={id}` gives only the newest notice about one chat: `{"session_id": "…", "notices": [ … ]}`
(empty when there is none). The watcher uses it to wait for a finished chat's summary before it notifies.

## Linked computers

The brain runs the model, the agent and the history. A linked computer shares one folder with it, and projects
can keep their files there. The linked computer dials out to the brain over Tailscale and keeps one WebSocket
open; the brain sends file and command requests down it. Nothing listens on the linked computer.

### `GET /hello` (no token)

Lets a computer on the tailnet find brains. `{"relay": "brain", "name": "DESKTOP-WILL", "version": "1.0.6", "os": "windows"}`

### `POST /devices/pair-code`

Starts pairing: `{"code": "532397", "expires_at": "…", "brain_url": "http://100.101.102.103:8765", "brain_name": "…", "tailscale": true}`.
The code works once, for ten minutes, and is dropped after five wrong tries.

### `POST /devices/claim` (no token; the code is the proof)

```json
{ "code": "532397", "name": "laptop", "hostname": "will-laptop", "os": "linux", "arch": "x86_64",
  "root": "/home/will", "previous_id": null }
```

`201` with `{"device_id", "device_key", "api_token", "brain_name"}`. `device_key` is this computer's own key for
the link; removing the device revokes it. `api_token` lets the computer's Relay window open the brain's chats.
`previous_id` (the id from an earlier pairing with the same brain) keeps the id, so its projects stay bound.

### `GET /devices/link` (WebSocket, `Authorization: Bearer <device_key>`)

The link. Frames are JSON text: the brain sends `{"t":"req","id":7,"m":"GET","p":"/list?path=.","f":"/home/will/app","b":"<base64>"}`
(`f` is the project folder, `b` the body) and the computer answers `{"t":"res","id":7,"s":200,"b":"<base64>"}`.
The paths are the `relay host` endpoints (`/info`, `/list`, `/read`, `/write`, `/edit`, `/run`, `/run/{id}`).
Both sides ping every 15 s and drop the link after 45 s of silence; the computer reconnects with backoff.

### `GET /devices`

```json
{ "devices": [ { "id": "c687…", "name": "laptop", "hostname": "will-laptop", "connection": "link",
  "connected": true, "address": "100.64.0.7", "os": "linux", "arch": "x86_64", "root": "/home/will",
  "shell": "sh", "last_seen": "…", "url": null } ] }
```

`connection` is `link` (dials in) or `direct` (an older `relay host` the brain calls at `url`, added with
`POST /devices` and `{name, url, token}`).

### `PATCH /devices/{id}`, `DELETE /devices/{id}`

Rename (`{"name": "…"}`), or forget the computer and revoke its key (its files are not touched).

### `GET /devices/{id}/browse?path=`

Sub-folders of a folder on the computer, for choosing a project folder: `{"path", "root", "folders": ["code", …]}`.

## Your documents

Folders on the brain or a linked computer that the agent can search with its `search_documents` and
`read_document` tools (in every chat, when the tool is on in Agent settings). Each computer indexes its own folders in
`knowledge.db` in its data folder (SQLite full-text search); files never leave it, only the passages a search finds are
sent to the brain. A folder on a linked computer must be inside the folder that computer shares. Indexing is
incremental and runs in the background; folders are re-checked for changes when searched a couple of minutes after
their last check.

### `GET /knowledge`

`{"folders": [{"id", "device_id", "path", "created_at", "computer", "online", "status": {"path", "exists", "files",
"chunks", "indexed_at", "indexing", "done", "total", "skipped", "error"}}]}`. `device_id` is `""` for the brain.

### `POST /knowledge` → `201`

`{"path": "C:\\Users\\me\\Documents", "device_id": ""}` adds a folder and starts indexing it: `{"folder": …}`.
`400` if the folder doesn't exist, overlaps one already added on that computer, or (on a linked computer) is outside
what it shares or the computer is offline.

### `DELETE /knowledge/{id}` → `204`, `POST /knowledge/{id}/reindex`

Stop searching a folder (its index is deleted; the files are not touched), or check it for changes now.

### `GET /knowledge/search?q=&limit=`

The search the agent runs, across every computer: `{"hits": [{"computer", "folder", "path", "rel", "kind": "text" |
"pdf" | "docx", "start", "end", "text", "score"}], "notes": ["laptop's folders weren't searched: it is offline"],
"indexing": false}`. `start`/`end` are lines, or pages for PDFs.

### `GET /knowledge/browse?device_id=&path=`

Sub-folders of a folder, for choosing one: on a linked computer (like `/devices/{id}/browse`) or, with no `device_id`,
on the brain starting at the home folder. `{"path", "root", "folders"}`.

## Push tokens

Expo push tokens to notify when a task finishes, errors or is stopped. Notifications contain only the
project name, session title and status (plus ids for navigation), never code, file contents or prompts.

### `POST /push-tokens` → `201`

```json
{ "token": "ExponentPushToken[xxxxxxxxxxxxxxxxxxxxxx]" }
```

```json
{ "ok": true, "push_enabled": true }
```

### `DELETE /push-tokens`

```json
{ "token": "ExponentPushToken[xxxxxxxxxxxxxxxxxxxxxx]" }
```

```json
{ "ok": true, "removed": true }
```

What Relay sends to `https://exp.host/--/api/v2/push/send`:

```json
[{
  "to": "ExponentPushToken[…]",
  "title": "My app",
  "body": "Fix the build finished",
  "sound": "default",
  "priority": "high",
  "channelId": "tasks",
  "data": { "project_id": "8f1c…", "session_id": "c2d7…", "status": "done" }
}]
```

---

## WebSocket: `GET /sessions/{id}/ws`

```
ws://my-pc.tail1234.ts.net:8765/sessions/c2d7…/ws
Authorization: Bearer <token>
```

Each frame is one JSON event with a `type`. The server pings every 25 s; a client may also send the text
`ping` and receives `pong`. Events for a session are fanned out with a broadcast channel, so any number of
clients can watch the same session.

### Reconnecting

1. Open the WebSocket first (so nothing is missed), then
2. fetch history with `GET /sessions/{id}/messages?after=<newest id you have>` (or without `after` on first load),
3. upsert every `message` event by `id` (duplicates are expected and harmless).

The `hello` event carries the current status and, if a task is running, the partial answer streamed so far.

### Events

#### `hello` (first frame after connecting)

```json
{
  "type": "hello",
  "session_id": "c2d7…",
  "status": "running",
  "running": true,
  "error": null,
  "last_message_id": 44,
  "draft": { "content": "Looking at the failing", "reasoning": "The tests fail because…" },
  "pending_approval": null,
  "steering": []
}
```

`draft` is `null` when no task is running. `pending_approval` is the waiting tool call (same shape as in
`approval_request`) or `null`. `steering` lists the messages sent with `POST /sessions/{id}/steer` that the agent
hasn't read yet.

#### `steering`

The messages sent to steer the running task that it hasn't read yet, whenever that list changes. Each one arrives
as a `message` event (role `user`) when the agent reads it, and the list is sent again, empty.

```json
{ "type": "steering", "pending": ["Use the staging database, not production"] }
```

#### `status`

Sent when a task starts and when it ends.

```json
{ "type": "status", "status": "running", "error": null }
```

```json
{ "type": "status", "status": "error", "error": "model is not available: llama-server not found at C:\\llama\\llama-server.exe" }
```

#### `text_delta`

A piece of the assistant's answer as it streams.

```json
{ "type": "text_delta", "text": "I'll run the " }
```

#### `reasoning_delta`

A piece of the model's thinking (Qwen3 reasoning), streamed separately.

```json
{ "type": "reasoning_delta", "text": "The user wants me to" }
```

#### `prompt_progress`

How far the model has read the prompt before it starts writing: `done` of `total` new tokens (tokens llama-server
already had cached are left out of both). Sent every batch while it reads, which for a long chat on a slow setup
can take minutes. The running draft in `hello` carries the latest one as `prompt`.

```json
{ "type": "prompt_progress", "done": 40960, "total": 131072 }
```

#### `tool_call` (tool call started)

`arguments` is the raw JSON string from the model.

```json
{ "type": "tool_call", "id": "call_7", "name": "run_command", "arguments": "{\"command\":\"cargo test\",\"timeout_seconds\":300}" }
```

#### `tool_result`

The result, cut to 2,000 characters (`truncated: true`); the full result is in the stored `tool` message.

```json
{
  "type": "tool_result",
  "tool_call_id": "call_7",
  "name": "run_command",
  "content": "exit_code: 0\n--- stdout ---\nrunning 12 tests\n…",
  "is_error": false,
  "truncated": true
}
```

#### `message`

Every stored message (the user prompt, each assistant turn, each tool result) as soon as it is saved.
Use it to replace the streaming draft with the final text.

```json
{ "type": "message", "message": { "id": 46, "session_id": "c2d7…", "role": "assistant", "content": "All 12 tests pass now.", "created_at": "…" } }
```

#### `final`

The final answer (the assistant turn with no tool calls). Followed by `status: done`.

```json
{ "type": "final", "content": "All 12 tests pass now." }
```

#### `error`

A task error, followed by `status: error`.

```json
{ "type": "error", "message": "llama-server returned 400 Bad Request: the request exceeds the available context size" }
```

#### `resync`

The client fell behind and `dropped` events were skipped; refetch history with `?after=`.

```json
{ "type": "resync", "dropped": 120 }
```

#### `approval_request`

The agent is waiting for permission to run a tool call. Answer with `POST /sessions/{id}/approval`.

```json
{
  "type": "approval_request",
  "approval": {
    "tool_call_id": "call_3", "name": "run_command", "arguments": "{\"command\":\"npm test\"}", "requested_at": "…",
    "suggested_rule": { "kind": "command", "pattern": "npm test", "project_id": "…", "label": "Commands starting with npm test" }
  }
}
```

`suggested_rule` is what `always_allow` saves, or `null` when the call can't be covered by a rule.

#### `approval_resolved`

```json
{ "type": "approval_resolved", "tool_call_id": "call_3", "approved": true }
```

#### `notify`, `question`, `question_answered`

The agent's `notify` tool. An update (or the `done` note it ends with):
`{ "type": "notify", "kind": "update", "title": "Photo backup", "message": "Copied 1,240 of 3,100 photos.", "progress": 40 }`.
A question it waits on (also in `hello` as `pending_question` while it waits):
`{ "type": "question", "question": { "id": "call_7", "title": "…", "message": "…", "replies": ["Keep both", "Skip"], "asked_at": "…", "until": "…" } }`.
Then `{ "type": "question_answered", "id": "call_7", "answer": "Skip" }` (`answer` is `null` when it timed out or stopped).

### Typical sequence

```
hello → status(running) → message(user) → reasoning_delta… → text_delta… → message(assistant with tool_calls)
      → tool_call → tool_result → message(tool) → text_delta… → message(assistant) → final → status(done)
```

---

## Tools the agent can use

| Tool | Arguments | Notes |
|---|---|---|
| `list_dir` | `path` | Directories end with `/`; sizes in bytes; up to 1000 entries. |
| `read_file` | `path`, optional `start_line`, `end_line` | Up to 50,000 characters. Also reads SKILL.md files (read-only). |
| `write_file` | `path`, `content` | Creates parent folders. |
| `edit_file` | `path`, `old_text`, `new_text` | Exact match; error if not found or not unique. |
| `run_command` | `command`, `timeout_seconds` (default from settings, 120) | PowerShell in the project folder; killed on timeout or stop; exit code + stdout + stderr, truncated to 20,000 characters. |

Tools can be turned off in the settings; disabled tools aren't offered to the model. Paths are resolved against the project folder, canonicalized (following symlinks and junctions) and rejected
if they end up outside it. Obviously destructive commands (formatting disks, `shutdown`, `rm -rf /`,
`Remove-Item` outside the project, …) are refused. That blocklist is a safety net against model mistakes,
not a sandbox.

## Objects

### Project

| Field | Type |
|---|---|
| `id` | string (UUID) |
| `name` | string |
| `path` | string, absolute |
| `instructions` | string, extra system prompt text for this project |
| `created_at` | string |

### Session

| Field | Type |
|---|---|
| `id`, `project_id` | string |
| `title` | string |
| `status` | `idle` \| `running` \| `done` \| `error` \| `stopped` |
| `error` | string or null |
| `created_at`, `updated_at` | string |

### Message

| Field | Type | When |
|---|---|---|
| `id` | integer | always |
| `session_id` | string | always |
| `role` | `user` \| `assistant` \| `tool` | always |
| `content` | string | always (may be empty for tool-only assistant turns) |
| `reasoning` | string | assistant, if the model produced reasoning |
| `tool_calls` | `[{id, name, arguments}]` | assistant turns that call tools |
| `tool_call_id`, `tool_name` | string | tool results |
| `is_error` | boolean (omitted when false) | tool results |
| `created_at` | string | always |
| `stats` | `{model, route?, tokens?, tokens_per_sec?, prompt_per_sec?, context?}` | assistant: the model's file name, `quick`/`heavy` when routing picked it, and llama-server's timings. `context` is `{used, size, summarize_at, fixed, summarized}` in tokens: the prompt this reply read, the context size, the prompt size at which older messages get summarized, about how much of it is the system prompt and tool list, and whether a summary is in use |

### ModelStatus

| Field | Type |
|---|---|
| `state` | `starting` \| `ready` \| `error` |
| `message` | string or null: progress or error detail |
| `external` | true if Relay is using a llama-server it did not start |
| `pid` | number or null |
| `port` | number |
| `model_path` | string |
| `recent_restarts` | unexpected exits in the last 5 minutes (gives up at 3) |
| `since` | when the state last changed |
| `progress` | 0–1 while llama.cpp is downloading on first run, else null |
