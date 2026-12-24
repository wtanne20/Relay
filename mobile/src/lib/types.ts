/** `idle`: unloaded to free the GPU; it loads when a message is sent. */
export type ModelState = 'idle' | 'starting' | 'ready' | 'error';

export interface ModelStatus {
  state: ModelState;
  message: string | null;
  external: boolean;
  pid: number | null;
  port: number;
  model_path: string;
  recent_restarts: number;
  since: string;
  /** 0..1 while llama.cpp is being downloaded on first run. */
  progress?: number | null;
  /** The loaded model has a vision file and can read pictures. */
  vision?: boolean;
  /** The model chats use when they don't pick one (may differ from the loaded one). */
  default_model?: string;
  /** Set when the model doesn't fully fit on the GPU, so part runs from system memory. */
  gpu_fit?: GpuFit | null;
}

export interface GpuFit {
  /** Layers on the GPU; the rest run from system memory. */
  gpu_layers: number;
  context_size: number;
  /** The largest context at which the whole model fits on the GPU, if any. */
  fits_at_context: number | null;
}

export interface GpuInfo {
  name: string;
  vram_mb: number;
}

export interface TailscaleInfo {
  dns_name: string | null;
  ip: string | null;
}

export interface ServerInfo {
  name: string;
  /** Always "brain": the computer that runs the model, agent and history. */
  role?: 'brain';
  version: string;
  hostname: string;
  os: string;
  started_at: string;
  uptime_seconds: number;
  projects: number;
  push_enabled: boolean;
  max_steps: number;
  model: ModelStatus;
  gpus?: GpuInfo[];
  tailscale?: TailscaleInfo | null;
  /** When a phone last talked to this PC (null if never). */
  phone_last_seen?: string | null;
}

export interface Project {
  id: string;
  name: string;
  path: string;
  /** Extra instructions added to the system prompt for this project. */
  instructions?: string;
  created_at: string;
  /** Model file this project's chats use; null follows whatever is loaded. */
  model?: string | null;
  /** A paired device this project's folder is on; null = the brain. */
  device_id?: string | null;
  /** Hidden from the lists until restored. */
  archived?: boolean;
  /** Which computer the folder is on (filled in by the brain). */
  location?: ProjectLocation;
  /** How many of its chats are working right now (chat replies and tasks). */
  running?: number;
  /** Other folders and files on the brain its chats can use. */
  extra_paths?: ExtraPath[];
  /** Notes the agent saved with its remember tool, one per line. */
  memory?: string;
  /** Run after the agent changes files; its errors go back to the agent. */
  check_command?: string;
}

/** A folder or file outside a project's folder that its chats can use. */
export interface ExtraPath {
  path: string;
  /** The agent may change it too, not only read it. */
  write: boolean;
  /** What it is now (filled in by the brain). */
  kind?: 'folder' | 'file' | 'missing';
}

/** Where a project's files live: the brain itself, or a paired computer. */
export type ProjectLocation =
  | { kind: 'none' }
  | { kind: 'brain'; name: string; online: boolean }
  | { kind: 'device'; device_id: string; name: string; online: boolean };

/** A paired device (e.g. a phone with Proot Linux) the agent can work in. */
export interface Device {
  id: string;
  name: string;
  /** Its own computer name. */
  hostname?: string;
  /** Only for "direct" devices (the brain calls them). */
  url?: string | null;
  /** "link": it connects to the brain (Relay app / `relay link`); "direct": `relay host`. */
  connection?: 'link' | 'direct';
  /** The address it is connected from (its Tailscale IP), while connected. */
  address?: string | null;
  os?: string;
  arch?: string;
  /** The folder it shares with the agent. */
  root?: string;
  shell?: string;
  last_seen?: string;
  /** The brain can reach it right now. */
  connected?: boolean;
}

/** A pairing code shown on the brain, typed on the new computer. */
export interface PairCode {
  code: string;
  expires_at: string;
  brain_url: string;
  brain_name: string;
  tailscale: boolean;
}

/** The built-in space for plain chats (no folder, no tools). */
export const CHATS_ID = 'chats';

export type SessionStatus = 'idle' | 'running' | 'done' | 'error' | 'stopped';

export interface Session {
  id: string;
  project_id: string;
  title: string;
  status: SessionStatus;
  error: string | null;
  created_at: string;
  updated_at: string;
  /** Model file for this chat; null follows the project. */
  model?: string | null;
  /** True while Relay may still name the chat. */
  auto_title?: boolean;
  /** Hidden from the lists until restored. */
  archived?: boolean;
  /** '' for a chat, 'leader' for a project's task leader, 'worker' for a chat it started. */
  kind?: '' | 'leader' | 'worker';
}

/** A check Relay runs itself once a worker is done. */
export interface LeaderCheck {
  kind: 'file_exists' | 'file_contains' | 'command_succeeds' | 'command_output_contains';
  path?: string;
  text?: string;
  command?: string;
}

/** What a task leader hands a worker. */
export interface Brief {
  goal: string;
  files: string[];
  user_words: string[];
  constraints: string[];
  done_when: LeaderCheck[];
}

/** 'planned': in the leader's plan, no worker yet. */
export type DelegationStatus = 'planned' | 'queued' | 'running' | 'checking' | 'verifying' | 'passed' | 'failed' | 'stopped';

/** One step a task leader handed to a worker chat. */
export interface Delegation {
  id: string;
  leader_id: string;
  worker_id: string | null;
  worker_title: string | null;
  brief: Brief;
  status: DelegationStatus;
  report: { status: 'done' | 'partial' | 'blocked'; changed_files: string[]; summary: string; uncertain: string[] } | null;
  checks: { check: string; passed: boolean; detail?: string }[];
  verdict: { verdict: 'pass' | 'fail' | 'unverified'; reason: string } | null;
  error: string | null;
  created_at: string;
  /** When a worker was handed this round (null while only planned). */
  started_at?: string | null;
  finished_at: string | null;
  /** Whether the step came from the leader's plan. */
  planned?: boolean;
  /** The step (one per worker chat) and which round of work in that chat. */
  step: number;
  round: number;
}

export interface Delegations {
  kind: string;
  delegations: Delegation[];
  active: number;
  /** For a worker chat: the step it belongs to. */
  parent: Delegation | null;
  limit: number;
  /** When the user sent the message the latest steps answer ("" if none). Older steps fold away. */
  asked_at?: string;
}

export interface RecentSession extends Session {
  project_name: string;
}

export interface ToolCall {
  id: string;
  name: string;
  /** Raw JSON string produced by the model. */
  arguments: string;
}

export interface Message {
  id: number;
  session_id: string;
  role: 'user' | 'assistant' | 'tool' | 'summary' | 'continue';
  content: string;
  reasoning?: string;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  tool_name?: string;
  is_error?: boolean;
  created_at: string;
  /** On a summary: the newest message it replaces in the model's context. */
  covers_upto?: number;
  /** Pictures attached to a user message. */
  images?: string[];
  /** Other files attached to a user message. */
  files?: FileRef[];
  /** On an assistant message: which model wrote it, and how fast. */
  stats?: ReplyStats;
}

export interface ReplyStats {
  /** The model's file name. */
  model: string;
  /** Set when model routing picked the model. */
  route?: 'quick' | 'heavy';
  tokens?: number;
  tokens_per_sec?: number;
  prompt_per_sec?: number;
  /** How full the model's context was for this reply. */
  context?: ContextUse;
}

/** How much of the model's context a reply's prompt took, in tokens. */
export interface ContextUse {
  /** The prompt the model read. */
  used: number;
  /** The context size. */
  size: number;
  /** Older messages get summarized once the prompt reaches this. */
  summarize_at: number;
  /** About how much of the prompt is the system prompt and tool list. */
  fixed: number;
  /** Older messages are already summarized. */
  summarized?: boolean;
}

/** Sends quick questions to a small model and everything else to a big one. */
export interface RoutingSettings {
  enabled: boolean;
  quick_model: string;
  /** "" = the default model. */
  heavy_model: string;
  quick_max_words: number;
}

export interface MemoryUse {
  total_mb: number;
  used_mb: number;
  /** Used by llama-server, when it runs on that computer. */
  model_mb?: number;
}

export interface ModelSpeed {
  model: string;
  replies: number;
  tokens: number;
  avg_tokens_per_sec: number;
  last_tokens_per_sec: number;
  last_prompt_per_sec?: number | null;
  last_at: string;
}

export interface StatsResponse {
  brain: {
    name: string;
    os: string;
    model: { state: ModelStatus['state']; file: string | null };
    memory: MemoryUse | null;
    gpus: { name: string; total_mb: number; used_mb: number }[];
  };
  speeds: ModelSpeed[];
  devices: { id: string; name: string; os: string; connected: boolean; memory: MemoryUse | null }[];
}

export interface FileRef {
  name: string;
  stored: string;
  mime: string;
  size: number;
  /** "text", "pdf", "docx" (the model gets its text) or "other". */
  kind: string;
  chars: number;
}

export interface DraftCall {
  name: string;
  arguments: string;
}

export interface Draft {
  content: string;
  reasoning: string;
  /** Tool calls the model is still writing (for showing file edits live). */
  tool_calls?: DraftCall[];
  /** How far the model has read the prompt (new tokens), until it writes. */
  prompt?: { done: number; total: number };
}

export type ServerEvent =
  | {
      type: 'hello';
      session_id: string;
      status: SessionStatus;
      error: string | null;
      running: boolean;
      last_message_id: number | null;
      draft: Draft | null;
      pending_approval?: PendingApproval | null;
      /** A question from the agent's notify tool waiting for an answer. */
      pending_question?: PendingQuestion | null;
      /** Messages sent to steer the running task that it hasn't read yet. */
      steering?: string[];
    }
  | { type: 'status'; status: SessionStatus; error: string | null }
  | { type: 'text_delta'; text: string }
  | { type: 'reasoning_delta'; text: string }
  | { type: 'prompt_progress'; done: number; total: number }
  | { type: 'tool_call_delta'; index: number; name: string; text: string }
  | { type: 'tool_call'; id: string; name: string; arguments: string }
  | {
      type: 'tool_result';
      tool_call_id: string;
      name: string;
      content: string;
      is_error: boolean;
      truncated: boolean;
    }
  | { type: 'message'; message: Message }
  | { type: 'final'; content: string }
  | { type: 'error'; message: string }
  | { type: 'resync'; dropped: number }
  | { type: 'approval_request'; approval: PendingApproval }
  | { type: 'approval_resolved'; tool_call_id: string; approved: boolean }
  | { type: 'title'; title: string }
  | { type: 'compacting'; active: boolean }
  | { type: 'loading_model'; active: boolean }
  /** Messages sent while the agent works that it hasn't read yet. */
  | { type: 'steering'; pending: string[] }
  /** The agent sent a notification (an update, or the note it ends with). */
  | { type: 'notify'; kind: NotifyKind; title: string; message: string; progress?: number }
  | { type: 'question'; question: PendingQuestion }
  | { type: 'question_answered'; id: string; answer: string | null };

export type NotifyKind = 'update' | 'question' | 'done';

/** A question the agent asked with its notify tool; it waits for the answer. */
export interface PendingQuestion {
  /** The tool call's id; answers name it. */
  id: string;
  title: string;
  message: string;
  /** Up to three quick replies. */
  replies: string[];
  asked_at: string;
  /** When the agent stops waiting and carries on without an answer. */
  until: string;
}

export interface PendingApproval {
  tool_call_id: string;
  name: string;
  arguments: string;
  /** The user's own tool this command comes from (name and arguments are then the command it runs). */
  via_tool?: string;
  /** The MCP server tool this call is for (name is then `server__tool`). */
  mcp?: { server: string; tool: string; title?: string; destructive: boolean };
  requested_at: string;
  /** What "Always allow" saves for this call, when it can be covered by a rule. */
  suggested_rule?: RuleDraft | null;
}

export type ApprovalDecision = 'approve' | 'approve_all' | 'always_allow' | 'deny';

// ----- always-allow rules and activity -----

/** command: commands starting with these words; files: changes inside this folder; web: pages on this site. */
/** `mcp`: an MCP server's tool (`server__tool`, or `server__*` for all of them). */
export type RuleKind = 'command' | 'files' | 'web' | 'mcp';

export interface RuleDraft {
  kind: RuleKind;
  pattern: string;
  /** null = every project. */
  project_id?: string | null;
  /** e.g. "Commands starting with git status". */
  label?: string;
}

export interface ApprovalRule {
  id: number;
  kind: RuleKind;
  pattern: string;
  project_id: string | null;
  project_name?: string | null;
  created_at: string;
  uses: number;
  last_used_at: string | null;
}

/** How a tool call got to run, or didn't. */
export type AuditDecision = 'auto' | 'rule' | 'allowed' | 'allowed_all' | 'denied' | 'stopped' | 'off';

export interface AuditEntry {
  id: number;
  at: string;
  project_id: string;
  project_name: string;
  session_id: string;
  session_title: string;
  tool: string;
  /** The command, file, address or search. */
  detail: string;
  decision: AuditDecision;
  rule_id: number | null;
  is_error: boolean;
  /** False once the chat was deleted (the entry stays). */
  session_exists: boolean;
}

export type ActivityFilter = '' | 'commands' | 'files' | 'web' | 'asked' | 'denied';

// ----- agent settings -----

export type ApprovalMode = 'never' | 'commands' | 'all_changes';

export interface ToolToggles {
  list_dir: boolean;
  read_file: boolean;
  /** search_files: find text in the project's files, or files by name. */
  search_files?: boolean;
  write_file: boolean;
  edit_file: boolean;
  run_command: boolean;
  web_search: boolean;
  fetch_url: boolean;
  /** search_documents and read_document: the folders made searchable. */
  search_documents: boolean;
  /** remember: the agent keeps notes about each project. */
  remember?: boolean;
}

export interface AgentSettings {
  max_steps: number;
  command_timeout_seconds: number;
  approval: ApprovalMode;
  thinking: boolean;
  /** Ask the model to keep its thinking short. */
  brief_thinking?: boolean;
  tools: ToolToggles;
  /** Brave Search API key; empty = DuckDuckGo. */
  search_api_key: string;
  /** What a task leader does with worker chats whose step passed. */
  finished_workers?: WorkerCleanup;
}

export type WorkerCleanup = 'keep' | 'archive' | 'delete';

export interface SamplingSettings {
  temperature: number;
  top_p: number;
  top_k: number;
  min_p: number;
  repeat_penalty: number;
  presence_penalty: number;
  max_tokens: number;
}

export interface LlamaSettings {
  llama_server_path: string;
  model_path: string;
  models_dirs: string[];
  port: number;
  context_size: number;
  gpu_layers: number;
  flash_attn: 'on' | 'off' | 'auto';
  cache_type_k: string;
  cache_type_v: string;
  extra_args: string[];
  health_timeout_seconds: number;
  model_name: string;
  auto_setup: boolean;
  /** Minutes unused before the model is unloaded; 0 keeps it loaded. */
  idle_unload_minutes: number;
}

export interface Settings {
  agent: AgentSettings;
  sampling: SamplingSettings;
  llama: LlamaSettings;
  push: { enabled: boolean };
  disabled_skills: string[];
  /** Folder new projects are created in ("" = not set). */
  projects_folder: string;
  /** Where Relay saves models; empty = its data folder. */
  models_folder?: string;
  routing: RoutingSettings;
}

// ----- tools -----

export interface CustomToolParam {
  name: string;
  description: string;
  required: boolean;
}

/** A tool the user added: a command with parameters the model fills in. */
export interface CustomTool {
  name: string;
  description: string;
  /** `{param}` is replaced with that parameter's value, quoted for the shell. */
  command: string;
  parameters: CustomToolParam[];
  enabled: boolean;
  /** 0 = the agent's command timeout. */
  timeout_seconds: number;
}

/** An OpenAI-style function definition, as the model sees it. */
export interface ToolDefinition {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: {
      type: 'object';
      properties: Record<string, { type?: string; description?: string }>;
      required?: string[];
    };
  };
}

export interface BuiltinTool {
  name: keyof ToolToggles;
  summary: string;
  enabled: boolean;
  definitions: ToolDefinition[];
}

export interface ToolsResponse {
  builtin: BuiltinTool[];
  custom: CustomTool[];
  /** The shell commands run in, e.g. powershell.exe. */
  shell: string;
  default_timeout: number;
}

// ----- MCP servers -----

/** An MCP server: a local program (command) or a web address (url). */
export interface McpServer {
  /** Lowercase letter first, then a-z, 0-9 and single _. Its tools are `name__tool`. */
  name: string;
  description: string;
  enabled: boolean;
  command: string;
  args: string[];
  env: Record<string, string>;
  cwd: string;
  /** Set for a web (Streamable HTTP) server; then command is ignored. */
  url: string;
  headers: Record<string, string>;
  /** 0 = 120 seconds. */
  timeout_seconds: number;
  /** Tools (the server's names) the agent may not use. */
  disabled_tools: string[];
  /** Run its tools without asking, even with approvals on. */
  trusted: boolean;
}

export type McpState = 'off' | 'starting' | 'ready' | 'error';

export interface McpTool {
  name: string;
  exposed_name: string;
  title?: string;
  description: string;
  input_schema: ToolDefinition['function']['parameters'];
  read_only: boolean;
  destructive: boolean;
  enabled?: boolean;
}

export interface McpServerView extends McpServer {
  transport: 'stdio' | 'http';
  status: {
    state: McpState;
    error?: string;
    tools: McpTool[];
    server_info?: { name?: string; version?: string };
    instructions?: string;
    connected_at?: string;
  };
}

export interface McpTestResult {
  ok: boolean;
  tools: McpTool[];
  error?: string;
  server_info?: { name?: string; version?: string };
}

// ----- browse and install -----

export interface CatalogSource {
  /** e.g. anthropics/skills, or owner/repo/folder@branch */
  source: string;
  /** Always listed; can't be removed. */
  builtin: boolean;
}

export interface CatalogSkill {
  /** Folder in the repository. */
  path: string;
  name: string;
  description: string;
  files: number;
  bytes: number;
  url: string;
  installed: { folder: string; update_available: boolean; installed_at: string } | null;
  /** The user already has a skill with this name from somewhere else. */
  name_taken: boolean;
}

export interface InstalledSkill {
  folder: string;
  source: string;
  repo: string;
  path: string;
  commit: string;
  version: string;
  installed_at: string;
}

export interface CatalogSkills {
  source: string;
  repo?: string;
  commit?: string;
  skills: CatalogSkill[];
  /** Set when the collection couldn't be read. */
  error?: string;
  sources: CatalogSource[];
  installed: InstalledSkill[];
}

export interface CatalogTool {
  title: string;
  category: string;
  installed: boolean;
  tool: CustomTool;
}

/** Something to fill in before an MCP server from the registry can start. */
export interface McpInput {
  target: 'env' | 'header' | 'arg';
  /** The environment variable or header it sets. */
  key?: string;
  /** What to call it on screen. */
  name: string;
  description: string;
  required: boolean;
  secret: boolean;
  default: string;
  /** The value replaces `{name}` in this text, e.g. `Bearer {token}`. */
  template?: string;
  /** For arg: where in args the value goes. */
  arg_index?: number;
  /** For an optional arg left empty: also drop this index (its --flag). */
  drop_index?: number;
}

export interface McpOption {
  kind: string;
  label: string;
  /** The package (npm/PyPI name or image) without its version. */
  package?: string;
  supported: boolean;
  reason?: string;
  command: string;
  args: string[];
  url: string;
  inputs: McpInput[];
}

export interface McpEntry {
  /** The registry's name, e.g. io.github.owner/server. */
  id: string;
  /** Suggested name to save it under. */
  name: string;
  title: string;
  description: string;
  version: string;
  repository: string;
  website: string;
  options: McpOption[];
}

export interface SettingsResponse {
  settings: Settings;
  defaults: Settings;
  tools: { name: keyof ToolToggles; description: string }[];
  cache_types: string[];
  gpus: GpuInfo[];
}

export type DeepPartial<T> = {
  [K in keyof T]?: T[K] extends object ? (T[K] extends unknown[] ? T[K] : DeepPartial<T[K]>) : T[K];
};

export interface ModelFile {
  path: string;
  name: string;
  size_bytes: number;
  /** Has a vision file next to it, so it can read pictures. */
  vision?: boolean;
  /** What the model is good at, e.g. "code", "UI". */
  tags?: string[];
  /** False when the tags were guessed from the file name. */
  custom_tags?: boolean;
}

export interface SkillInfo {
  name: string;
  description: string;
  path: string;
  enabled: boolean;
}

export interface HubRepo {
  id: string;
  downloads: number;
  likes: number;
  updated?: string | null;
}

export interface HubFile {
  file: string;
  parts: string[];
  size_bytes: number;
  quant?: string | null;
}

export interface HubDownload {
  id: string;
  repo: string;
  file: string;
  dest: string;
  total_bytes: number;
  done_bytes: number;
  state: 'downloading' | 'done' | 'failed' | 'cancelled';
  error?: string | null;
  /** What it's for: "image:<starter>" or "image-file" for image models; absent for chat models. */
  group?: string;
}

/** A downloaded model with a newer version on Hugging Face. */
export interface ModelUpdate {
  kind: 'chat' | 'image';
  /** A chat model's file, or an image model file's id ("vae/ae.safetensors"). */
  path: string;
  name: string;
  repo: string;
  files: { remote: string; local: string; size_bytes: number; oid: string }[];
  /** What the update downloads. */
  size_bytes: number;
  /** Downloading the new version now. */
  updating: boolean;
}

export interface ModelUpdates {
  updates: ModelUpdate[];
  checked_at: string | null;
  checking: boolean;
  /** Repositories that couldn't be checked, and why. */
  errors: string[];
}

export interface Disk {
  /** The drive, e.g. "W:\". */
  root: string;
  total_bytes: number;
  free_bytes: number;
  kind: 'local' | 'network' | 'removable' | 'unknown';
}

/** A folder Relay keeps models in, like a Steam library. */
export interface ModelLibrary {
  path: string;
  /** Relay's own folder in its data folder; always there. */
  builtin: boolean;
  /** New downloads go here. */
  default: boolean;
  exists: boolean;
  disk: Disk | null;
  models: { path: string; name: string; size_bytes: number }[];
  size_bytes: number;
}

export interface ReleaseAsset {
  name: string;
  url: string;
  size: number;
  sha256: string | null;
}

export interface Release {
  version: string;
  notes: string;
  page: string;
  published_at: string;
  windows: ReleaseAsset | null;
  android: ReleaseAsset | null;
  android_dev: ReleaseAsset | null;
}

export type InstallState =
  | { state: 'idle' }
  | { state: 'downloading'; done_bytes: number; total_bytes: number }
  | { state: 'installing' }
  | { state: 'failed'; error: string };

/** GET /updates */
export interface UpdateInfo {
  /** The Relay version running on the PC. */
  current: string;
  /** The PC's Relay is older than the latest release. */
  available: boolean;
  latest: Release | null;
  error: string | null;
  /** The PC can install updates itself (Windows). */
  can_install: boolean;
  install: InstallState;
}

/** How a searchable folder's index stands (kept on the computer it's on). */
export interface FolderIndexStatus {
  path: string;
  exists: boolean;
  files: number;
  chunks: number;
  indexed_at: string | null;
  indexing: boolean;
  done: number;
  total: number;
  skipped: number;
  error: string | null;
}

/** A folder the agent can search, on the brain or a linked computer. */
export interface DocumentFolder {
  id: string;
  /** Empty for the brain. */
  device_id: string;
  path: string;
  created_at: string;
  computer: string;
  online: boolean;
  status: FolderIndexStatus;
}

/** One passage a document search found. */
export interface DocumentHit {
  computer: string;
  folder: string;
  path: string;
  rel: string;
  kind: 'text' | 'pdf' | 'docx';
  start: number;
  end: number;
  text: string;
  score: number;
}

export interface DocumentSearch {
  hits: DocumentHit[];
  notes: string[];
  indexing: boolean;
}

export interface FolderListing {
  path: string;
  root: string;
  home?: string;
  folders: string[];
  /** Files in the folder, when they were asked for. */
  files?: string[];
}

/** When a scheduled task runs. Times are the brain's local time. */
export type Repeat =
  /** One time, at a local date and time ("2026-11-12T08:00"). */
  | { kind: 'once'; at: string }
  /** At a time of day ("08:00") on weekdays 1 (Monday) to 7 (Sunday); empty = every day. */
  | { kind: 'daily'; time: string; days: number[] }
  | { kind: 'every'; minutes: number };

export interface Schedule {
  id: string;
  project_id: string;
  project_name: string;
  name: string;
  prompt: string;
  repeat: Repeat;
  /** Every run continues one chat instead of starting a new one. */
  same_chat: boolean;
  /** Runs don't stop to ask before acting. */
  allow_all?: boolean;
  enabled: boolean;
  next_run: string | null;
  last_run: string | null;
  last_session_id: string | null;
  last_status: string | null;
  created_at: string;
}

export type QueueStatus = 'queued' | 'running' | 'done' | 'error' | 'stopped';

export interface QueueItem {
  id: string;
  project_id: string;
  project_name: string;
  session_id: string | null;
  session_title: string | null;
  schedule_id: string | null;
  /** The next message of a busy chat: sent when that chat is free, not in line. */
  follow_up?: boolean;
  /** Runs without stopping to ask before acting. */
  allow_all?: boolean;
  name: string;
  prompt: string;
  status: QueueStatus;
  error: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  /** Running, and waiting for you to allow a tool call. */
  needs_approval?: boolean;
}

export interface QueueResponse {
  items: QueueItem[];
  queued: number;
  running: number;
}

/** The names of running background tasks, by the chat each one runs in. */
export function runningTaskNames(q: QueueResponse): Record<string, string> {
  const out: Record<string, string> = {};
  for (const i of q.items) if (i.status === 'running' && i.session_id) out[i.session_id] = i.name;
  return out;
}

/** The line under a working chat: a background task's run, or a reply. */
export function workingLabel(task: string | undefined): string {
  return task ? 'Task running…' : 'Working…';
}
