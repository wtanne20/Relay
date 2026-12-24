import type { Credentials } from './storage';
import type {
  CatalogSkills,
  CatalogTool,
  McpEntry,
  CustomTool,
  McpServer,
  McpServerView,
  McpTestResult,
  ToolsResponse,
  DocumentFolder,
  DocumentSearch,
  FolderListing,
  ExtraPath,
  HubDownload,
  InstallState,
  UpdateInfo,
  ModelLibrary,
  HubFile,
  HubRepo,
  ActivityFilter,
  ApprovalDecision,
  ApprovalRule,
  AuditEntry,
  RuleDraft,
  DeepPartial,
  Device,
  PairCode,
  Message,
  ModelFile,
  ModelUpdates,
  ModelStatus,
  Project,
  ServerInfo,
  Session,
  Settings,
  SettingsResponse,
  StatsResponse,
  SkillInfo,
  RecentSession,
  QueueItem,
  QueueResponse,
  Repeat,
  Schedule,
  Delegations,
} from './types';

export const DEFAULT_PORT = 8765;
const REQUEST_TIMEOUT_MS = 15000;

export type ErrorKind = 'network' | 'timeout' | 'auth' | 'http';

export class ApiError extends Error {
  constructor(
    message: string,
    public kind: ErrorKind,
    public status?: number,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

/**
 * Accepts "100.64.1.2", "my-pc", "my-pc.tail1234.ts.net:8765" or a full
 * http(s) URL and returns e.g. "http://my-pc:8765".
 */
export function normalizeServerUrl(input: string): string {
  let s = input.trim().replace(/\/+$/, '');
  if (!s) return '';
  if (!/^https?:\/\//i.test(s)) s = `http://${s}`;
  const m = s.match(/^(https?:\/\/)([^/]+)(.*)$/i);
  if (!m) return s;
  const [, scheme, hostPort, rest] = m;
  const hasPort = /:\d+$/.test(hostPort) || /^\[.*\]:\d+$/.test(hostPort);
  return `${scheme.toLowerCase()}${hasPort ? hostPort : `${hostPort}:${DEFAULT_PORT}`}${rest}`;
}

export function describeError(e: unknown): string {
  if (e instanceof ApiError) return e.message;
  if (e instanceof Error) return e.message;
  return String(e);
}

export class RelayClient {
  constructor(public creds: Credentials) {}

  get host(): string {
    return this.creds.url.replace(/^https?:\/\//, '');
  }

  wsUrl(sessionId: string): string {
    return `${this.creds.url.replace(/^http/i, 'ws')}/sessions/${encodeURIComponent(sessionId)}/ws`;
  }

  async request<T>(method: string, path: string, body?: unknown, timeoutMs = REQUEST_TIMEOUT_MS): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res: Response;
    try {
      res = await fetch(`${this.creds.url}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${this.creds.token}`,
          Accept: 'application/json',
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });
    } catch (e) {
      const aborted = controller.signal.aborted;
      throw new ApiError(
        aborted
          ? `${this.host} did not respond in ${Math.round(timeoutMs / 1000)}s. Is Relay running and Tailscale connected?`
          : `Can't reach ${this.host}. Check that Tailscale is connected on both devices and Relay is running.`,
        aborted ? 'timeout' : 'network',
      );
    } finally {
      clearTimeout(timer);
    }
    let data: unknown = null;
    const text = await res.text();
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
    }
    if (res.status === 401) {
      throw new ApiError(
        'The PC rejected the token. Scan the QR code again (Relay on your PC → Settings → Pair your phone).',
        'auth',
        401,
      );
    }
    if (!res.ok) {
      const msg =
        data && typeof data === 'object' && 'error' in data && typeof (data as { error: unknown }).error === 'string'
          ? (data as { error: string }).error
          : `Request failed (${res.status})`;
      throw new ApiError(msg, 'http', res.status);
    }
    return data as T;
  }

  // ----- server -----
  info() {
    return this.request<ServerInfo>('GET', '/info');
  }
  /** Pairing details for a phone: address, relay:// link and QR code (SVG). */
  pairing() {
    return this.request<{ url: string; link: string; svg: string; tailscale: boolean }>('GET', '/pairing');
  }
  model() {
    return this.request<ModelStatus>('GET', '/model');
  }
  restartModel() {
    return this.request<{ ok: boolean }>('POST', '/model/restart');
  }
  loadModel() {
    return this.request<{ ok: boolean }>('POST', '/model/load');
  }
  /** Frees the GPU; the model loads again when a message is sent. */
  unloadModel() {
    return this.request<{ ok: boolean }>('POST', '/model/unload');
  }

  /** Model speeds and memory use on the brain and linked computers. */
  stats() {
    return this.request<StatsResponse>('GET', '/stats', undefined, 15000);
  }

  // ----- agent settings -----
  settings() {
    return this.request<SettingsResponse>('GET', '/settings');
  }
  patchSettings(patch: DeepPartial<Settings>) {
    return this.request<{ settings: Settings; model_restarting: boolean }>('PATCH', '/settings', patch);
  }
  // ----- tools -----
  tools() {
    return this.request<ToolsResponse>('GET', '/tools');
  }
  addTool(tool: CustomTool) {
    return this.request<ToolsResponse>('POST', '/tools', tool);
  }
  /** `name` is the tool's current name; `tool.name` may rename it. */
  updateTool(name: string, tool: CustomTool) {
    return this.request<ToolsResponse>('PUT', `/tools/${encodeURIComponent(name)}`, tool);
  }
  /** Adds the tools turned off; one with an existing name replaces it. */
  importTools(tools: CustomTool[]) {
    return this.request<ToolsResponse & { imported: string[] }>('POST', '/tools/import', { tools });
  }
  deleteTool(name: string) {
    return this.request<ToolsResponse>('DELETE', `/tools/${encodeURIComponent(name)}`);
  }
  // ----- MCP servers -----
  mcpServers() {
    return this.request<{ servers: McpServerView[] }>('GET', '/mcp/servers');
  }
  addMcpServer(server: McpServer) {
    return this.request<McpServerView>('POST', '/mcp/servers', server);
  }
  /** `name` is the server's current name; `server.name` may rename it. */
  updateMcpServer(name: string, server: McpServer) {
    return this.request<McpServerView>('PUT', `/mcp/servers/${encodeURIComponent(name)}`, server);
  }
  deleteMcpServer(name: string) {
    return this.request<{ servers: McpServerView[] }>('DELETE', `/mcp/servers/${encodeURIComponent(name)}`);
  }
  restartMcpServer(name: string) {
    return this.request<McpServerView>('POST', `/mcp/servers/${encodeURIComponent(name)}/restart`, {}, 120000);
  }
  /** Connects once without saving and lists the tools. */
  testMcpServer(server: McpServer) {
    return this.request<McpTestResult>('POST', '/mcp/test', server, 120000);
  }
  /** Adds servers from a pasted `{"mcpServers": {...}}` config. */
  importMcpServers(config: string, replace = false) {
    return this.request<{ servers: McpServerView[]; added: string[]; skipped: string[] }>('POST', '/mcp/import', {
      config,
      replace,
    });
  }
  // ----- browse and install -----
  catalogSkills(source?: string, refresh = false) {
    const q = new URLSearchParams();
    if (source) q.set('source', source);
    if (refresh) q.set('refresh', 'true');
    return this.request<CatalogSkills>('GET', `/catalog/skills?${q}`, undefined, 60000);
  }
  addSkillSource(source: string) {
    return this.request<{ source: string; skills?: number }>('POST', '/catalog/skills/sources', { source }, 60000);
  }
  removeSkillSource(source: string) {
    return this.request<void>('DELETE', `/catalog/skills/sources?source=${encodeURIComponent(source)}`);
  }
  installSkill(source: string, path: string) {
    return this.request<{ name: string; installed: { folder: string } }>(
      'POST',
      '/catalog/skills/install',
      { source, path },
      180000,
    );
  }
  uninstallSkill(folder: string) {
    return this.request<void>('DELETE', `/catalog/skills/installed/${encodeURIComponent(folder)}`);
  }
  catalogTools() {
    return this.request<{ tools: CatalogTool[]; shell: string }>('GET', '/catalog/tools');
  }
  catalogMcp(q: string, cursor?: string) {
    const p = new URLSearchParams({ q });
    if (cursor) p.set('cursor', cursor);
    return this.request<{ servers: McpEntry[]; next_cursor: string | null }>(
      'GET',
      `/catalog/mcp?${p}`,
      undefined,
      30000,
    );
  }
  hubSearch(q: string) {
    return this.request<{ results: HubRepo[] }>('GET', `/hub/search?q=${encodeURIComponent(q)}`, undefined, 30000);
  }
  hubFiles(repo: string) {
    return this.request<{ repo: string; files: HubFile[]; vram_mb: number }>(
      'GET',
      `/hub/files?repo=${encodeURIComponent(repo)}`,
      undefined,
      30000,
    );
  }
  hubDownloads() {
    return this.request<{ downloads: HubDownload[] }>('GET', '/hub/downloads');
  }
  hubDownload(repo: string, file: string, library?: string) {
    return this.request<{ download: HubDownload }>('POST', '/hub/downloads', { repo, file, library }, 30000);
  }
  libraries() {
    return this.request<{ libraries: ModelLibrary[]; current_model: string }>('GET', '/libraries');
  }
  /** Adds a folder (created if needed) as a model library. */
  addLibrary(path: string, makeDefault: boolean) {
    return this.request<{ libraries: ModelLibrary[] }>('POST', '/libraries', { path, make_default: makeDefault });
  }
  setDefaultLibrary(path: string) {
    return this.request<{ libraries: ModelLibrary[] }>('POST', '/libraries/default', { path });
  }
  /** Forgets a library; its files stay on the disk. */
  removeLibrary(path: string) {
    return this.request<{ libraries: ModelLibrary[] }>('POST', '/libraries/remove', { path });
  }
  /** Moves a model to another library; progress shows in hubDownloads (repo "move"). */
  moveModel(path: string, library: string) {
    return this.request<{ download: HubDownload }>('POST', '/models/move', { path, library }, 30000);
  }
  /** Deletes a model's files from the PC (not the default model). */
  deleteModel(path: string) {
    return this.request<{ deleted: string[]; freed_bytes: number }>('POST', '/models/delete', { path }, 60000);
  }
  /** Newer versions of downloaded models; `refresh` checks Hugging Face now. */
  modelUpdates(refresh = false) {
    return this.request<ModelUpdates>('GET', `/models/updates${refresh ? '?refresh=1' : ''}`, undefined, 90000);
  }
  /** Downloads the new version (progress in hubDownloads) and swaps it in once the model is free. */
  applyModelUpdate(path: string) {
    return this.request<{ download: HubDownload }>('POST', '/models/updates/apply', { path }, 30000);
  }
  /** Stops offering this version (a later one is offered). */
  skipModelUpdate(path: string) {
    return this.request<ModelUpdates>('POST', '/models/updates/skip', { path });
  }
  hubCancel(id: string) {
    return this.request<{ ok: boolean }>('DELETE', `/hub/downloads/${encodeURIComponent(id)}`);
  }
  /** Copies a .gguf file from elsewhere on the PC into Relay's own models folder. */
  importModel(path: string) {
    return this.request<{ download: HubDownload }>('POST', '/models/import', { path });
  }
  /** Sets a model's tags; null goes back to the tags guessed from its name. */
  setModelTags(name: string, tags: string[] | null) {
    return this.request<{ tags: string[] }>('PUT', '/models/tags', { name, tags });
  }
  models() {
    return this.request<{ models: ModelFile[]; current: string; dirs: string[]; vram_mb: number }>(
      'GET',
      '/models',
      undefined,
      30000,
    );
  }
  systemPrompt() {
    return this.request<{ content: string; default: string; path: string }>('GET', '/system-prompt');
  }
  saveSystemPrompt(content: string) {
    return this.request<{ content: string }>('PUT', '/system-prompt', { content });
  }
  async skills(): Promise<SkillInfo[]> {
    return (await this.request<{ skills: SkillInfo[] }>('GET', '/skills', undefined, 30000)).skills;
  }

  // ----- projects -----
  async projects(): Promise<Project[]> {
    return (await this.request<{ projects: Project[] }>('GET', '/projects')).projects;
  }
  /** With an empty path, the server creates a folder named after the project in the projects folder. */
  async createProject(name: string, path: string, deviceId?: string): Promise<Project> {
    const body = deviceId ? { name, path, device_id: deviceId } : { name, path };
    return (await this.request<{ project: Project }>('POST', '/projects', body, 30000)).project;
  }
  async project(id: string): Promise<Project> {
    return (await this.request<{ project: Project }>('GET', `/projects/${encodeURIComponent(id)}`)).project;
  }
  /** `model: ''` goes back to whatever model is loaded. */
  /** `device_id: ''` runs the tools on the PC again. */
  async updateProject(
    id: string,
    patch: {
      name?: string;
      instructions?: string;
      model?: string;
      device_id?: string;
      extra_paths?: ExtraPath[];
      memory?: string;
      check_command?: string;
    },
  ): Promise<Project> {
    return (await this.request<{ project: Project }>('PATCH', `/projects/${encodeURIComponent(id)}`, patch)).project;
  }
  async deleteProject(id: string): Promise<void> {
    await this.request('DELETE', `/projects/${encodeURIComponent(id)}`);
  }

  // ----- devices -----
  /** Paired devices the agent can work in (phone Proot Linux, ...). */
  async devices(): Promise<Device[]> {
    return (await this.request<{ devices: Device[] }>('GET', '/devices')).devices;
  }
  /** Pairs a device host; the PC checks it answers before saving. */
  async addDevice(name: string, url: string, token: string): Promise<Device> {
    return (await this.request<{ device: Device }>('POST', '/devices', { name, url, token })).device;
  }
  async removeDevice(id: string): Promise<void> {
    await this.request('DELETE', `/devices/${encodeURIComponent(id)}`);
  }
  /** A fresh 6-digit code a new computer pairs with (valid ten minutes). */
  pairCode(): Promise<PairCode> {
    return this.request<PairCode>('POST', '/devices/pair-code', {});
  }
  renameDevice(id: string, name: string): Promise<{ device: Device }> {
    return this.request('PATCH', `/devices/${encodeURIComponent(id)}`, { name });
  }
  /** Sub-folders of a folder on a device ('' = the folder it shares). */
  browseDevice(id: string, path: string): Promise<{ path: string; root: string; folders: string[] }> {
    return this.request('GET', `/devices/${encodeURIComponent(id)}/browse?path=${encodeURIComponent(path)}`, undefined, 20000);
  }
  /** Re-checks the link and refreshes last_seen. */
  async pingDevice(id: string): Promise<{ connected: boolean; error?: string }> {
    return this.request('POST', `/devices/${encodeURIComponent(id)}/ping`, {});
  }

  // ----- documents (folders the agent can search) -----
  async documentFolders(): Promise<DocumentFolder[]> {
    return (await this.request<{ folders: DocumentFolder[] }>('GET', '/knowledge', undefined, 30000)).folders;
  }
  async addDocumentFolder(path: string, deviceId: string): Promise<DocumentFolder> {
    return (
      await this.request<{ folder: DocumentFolder }>('POST', '/knowledge', { path, device_id: deviceId }, 30000)
    ).folder;
  }
  async removeDocumentFolder(id: string): Promise<void> {
    await this.request('DELETE', `/knowledge/${encodeURIComponent(id)}`);
  }
  async reindexDocumentFolder(id: string): Promise<DocumentFolder> {
    return (await this.request<{ folder: DocumentFolder }>('POST', `/knowledge/${encodeURIComponent(id)}/reindex`, {}, 30000))
      .folder;
  }
  searchDocuments(q: string): Promise<DocumentSearch> {
    return this.request('GET', `/knowledge/search?q=${encodeURIComponent(q)}&limit=8`, undefined, 30000);
  }
  /** Sub-folders of a folder on the brain ('' device) or a linked computer ('' path = home). */
  browseFolders(deviceId: string, path: string, files = false): Promise<FolderListing> {
    return this.request(
      'GET',
      `/knowledge/browse?device_id=${encodeURIComponent(deviceId)}&path=${encodeURIComponent(path)}${files ? '&files=true' : ''}`,
      undefined,
      20000,
    );
  }

  // ----- sessions -----
  async sessions(projectId: string): Promise<Session[]> {
    return (await this.request<{ sessions: Session[] }>('GET', `/projects/${encodeURIComponent(projectId)}/sessions`))
      .sessions;
  }
  async createSession(projectId: string, title?: string, kind?: 'leader'): Promise<Session> {
    return (
      await this.request<{ session: Session }>('POST', `/projects/${encodeURIComponent(projectId)}/sessions`, {
        title,
        kind,
      })
    ).session;
  }
  /** A task leader's steps, or for a worker chat the step it belongs to. */
  async delegations(sessionId: string): Promise<Delegations> {
    return this.request<Delegations>('GET', `/sessions/${encodeURIComponent(sessionId)}/delegations`);
  }
  async session(id: string): Promise<Session> {
    return (await this.request<{ session: Session }>('GET', `/sessions/${encodeURIComponent(id)}`)).session;
  }
  async renameSession(id: string, title: string): Promise<Session> {
    return (await this.request<{ session: Session }>('PATCH', `/sessions/${encodeURIComponent(id)}`, { title }))
      .session;
  }
  /** `model: ''` makes the chat follow its project again. */
  async setSessionModel(id: string, model: string): Promise<Session> {
    return (await this.request<{ session: Session }>('PATCH', `/sessions/${encodeURIComponent(id)}`, { model }))
      .session;
  }
  /** Latest chats across all projects and plain chats. */
  async recent(limit = 30): Promise<RecentSession[]> {
    return (await this.request<{ sessions: RecentSession[] }>('GET', `/recent?limit=${limit}`)).sessions;
  }
  /** Hides a chat from the lists (true) or brings it back (false). */
  async archiveSession(id: string, archived: boolean): Promise<Session> {
    return (await this.request<{ session: Session }>('PATCH', `/sessions/${encodeURIComponent(id)}`, { archived }))
      .session;
  }
  async archiveProject(id: string, archived: boolean): Promise<Project> {
    return (await this.request<{ project: Project }>('PATCH', `/projects/${encodeURIComponent(id)}`, { archived }))
      .project;
  }
  /** Archived projects and chats. */
  async archived(): Promise<{ projects: Project[]; sessions: RecentSession[] }> {
    return this.request('GET', '/archived');
  }
  async deleteSession(id: string): Promise<void> {
    await this.request('DELETE', `/sessions/${encodeURIComponent(id)}`);
  }

  // ----- messages & tasks -----
  messages(id: string, opts: { before?: number; after?: number; limit?: number } = {}) {
    const q = new URLSearchParams();
    if (opts.before !== undefined) q.set('before', String(opts.before));
    if (opts.after !== undefined) q.set('after', String(opts.after));
    q.set('limit', String(opts.limit ?? 50));
    return this.request<{ messages: Message[]; has_more: boolean }>(
      'GET',
      `/sessions/${encodeURIComponent(id)}/messages?${q.toString()}`,
    );
  }
  /** `voice`: sent from voice mode, so the reply comes in plain spoken sentences. */
  sendPrompt(
    id: string,
    content: string,
    images: string[] = [],
    files: { name: string; data: string }[] = [],
    voice = false,
  ) {
    return this.request<{ message: Message; status: string }>(
      'POST',
      `/sessions/${encodeURIComponent(id)}/prompt`,
      { content, images, ...(files.length ? { files } : {}), ...(voice ? { voice } : {}) },
      images.length || files.length ? 120000 : undefined,
    );
  }
  // ----- background tasks -----
  /** Running, waiting and recently finished queued tasks. */
  queue() {
    return this.request<QueueResponse>('GET', '/queue');
  }
  /** Adds a task to the queue: a new chat in a project, or the next message of a chat. */
  async enqueue(task: {
    prompt: string;
    name?: string;
    project_id?: string;
    session_id?: string;
    allow_all?: boolean;
  }): Promise<QueueItem> {
    return (await this.request<{ item: QueueItem }>('POST', '/queue', task)).item;
  }
  /** Takes a waiting task out of the line, stops a running one, or hides a finished one. */
  removeQueued(id: string) {
    return this.request<{ ok: boolean; stopping?: boolean }>('DELETE', `/queue/${encodeURIComponent(id)}`);
  }
  runQueuedFirst(id: string) {
    return this.request<{ ok: boolean }>('POST', `/queue/${encodeURIComponent(id)}/first`, {});
  }
  clearFinishedTasks() {
    return this.request<{ removed: number }>('POST', '/queue/clear', {});
  }
  async schedules(): Promise<Schedule[]> {
    return (await this.request<{ schedules: Schedule[] }>('GET', '/schedules')).schedules;
  }
  async schedule(id: string): Promise<Schedule> {
    return (await this.request<{ schedule: Schedule }>('GET', `/schedules/${encodeURIComponent(id)}`)).schedule;
  }
  async createSchedule(s: {
    name?: string;
    prompt: string;
    project_id?: string;
    repeat: Repeat;
    same_chat?: boolean;
    allow_all?: boolean;
    enabled?: boolean;
  }): Promise<Schedule> {
    return (await this.request<{ schedule: Schedule }>('POST', '/schedules', s)).schedule;
  }
  async updateSchedule(
    id: string,
    s: Partial<{ name: string; prompt: string; project_id: string; repeat: Repeat; same_chat: boolean; allow_all: boolean; enabled: boolean }>,
  ): Promise<Schedule> {
    return (await this.request<{ schedule: Schedule }>('PATCH', `/schedules/${encodeURIComponent(id)}`, s)).schedule;
  }
  deleteSchedule(id: string) {
    return this.request<{ ok: boolean }>('DELETE', `/schedules/${encodeURIComponent(id)}`);
  }
  /** Runs a scheduled task now (it goes to the queue). */
  async runSchedule(id: string): Promise<QueueItem> {
    return (await this.request<{ item: QueueItem }>('POST', `/schedules/${encodeURIComponent(id)}/run`, {})).item;
  }

  // ----- updates -----
  updates(refresh = false) {
    return this.request<UpdateInfo>('GET', `/updates${refresh ? '?refresh=true' : ''}`, undefined, 40000);
  }
  installUpdate() {
    return this.request<{ version: string; install: InstallState }>('POST', '/updates/install', {}, 60000);
  }
  /** A picture attached to a message (needs the token). */
  attachmentUrl(name: string): string {
    return `${this.creds.url}/attachments/${encodeURIComponent(name)}`;
  }
  /** A message for the running agent: it reads it after its current step. 409 when nothing runs. */
  steer(id: string, text: string) {
    return this.request<{ pending: string[] }>('POST', `/sessions/${encodeURIComponent(id)}/steer`, { text });
  }
  stop(id: string) {
    return this.request<{ stopping: boolean }>('POST', `/sessions/${encodeURIComponent(id)}/stop`, {});
  }

  answerApproval(id: string, toolCallId: string, decision: ApprovalDecision, note?: string, rule?: RuleDraft) {
    return this.request<{ ok: boolean; rule?: ApprovalRule | null }>(
      'POST',
      `/sessions/${encodeURIComponent(id)}/approval`,
      { tool_call_id: toolCallId, decision, note, rule },
    );
  }

  /** Answers the agent's question (notify tool). `late`: it had stopped waiting, so the answer went in as a message. */
  answerQuestion(id: string, questionId: string, answer: string) {
    return this.request<{ ok: boolean; late: boolean }>('POST', `/sessions/${encodeURIComponent(id)}/answer`, {
      question_id: questionId,
      answer,
    });
  }

  // ----- always-allow rules and activity -----
  approvalRules() {
    return this.request<{ rules: ApprovalRule[] }>('GET', '/approval-rules');
  }
  addApprovalRule(rule: RuleDraft) {
    return this.request<ApprovalRule>('POST', '/approval-rules', rule);
  }
  deleteApprovalRule(id: number) {
    return this.request<{ ok: boolean }>('DELETE', `/approval-rules/${id}`);
  }
  activity(q: { before?: number; filter?: ActivityFilter; projectId?: string; sessionId?: string; limit?: number } = {}) {
    const p = new URLSearchParams();
    if (q.before) p.set('before', String(q.before));
    if (q.filter) p.set('filter', q.filter);
    if (q.projectId) p.set('project_id', q.projectId);
    if (q.sessionId) p.set('session_id', q.sessionId);
    if (q.limit) p.set('limit', String(q.limit));
    const qs = p.toString();
    return this.request<{ entries: AuditEntry[]; has_more: boolean }>('GET', `/activity${qs ? `?${qs}` : ''}`);
  }
  clearActivity() {
    return this.request<{ removed: number }>('DELETE', '/activity');
  }

  // ----- mockups -----
  /** Has the PC draw an HTML/SVG mockup to a picture (for the phone). */
  mockup(source: string, svg: boolean) {
    return this.request<{ id: string; width: number; height: number }>('POST', '/mockups', { source, svg }, 60000);
  }
  /** The picture's URL; needs the Authorization header. */
  mockupUrl(id: string): string {
    return `${this.creds.url}/mockups/${encodeURIComponent(id)}`;
  }

  // ----- push -----
  registerPushToken(token: string) {
    return this.request<{ ok: boolean; push_enabled: boolean }>('POST', '/push-tokens', { token });
  }
  removePushToken(token: string) {
    return this.request<{ ok: boolean }>('DELETE', '/push-tokens', { token });
  }
}
