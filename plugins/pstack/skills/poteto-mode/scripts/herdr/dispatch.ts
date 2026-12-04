#!/usr/bin/env bun

import {
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { connect, type Socket } from "node:net";
import { constants, homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { ensureDependenciesInstalled, loadCommander } from "../bootstrap.ts";
import {
  CONFIG_HOMES,
  expandHome,
  isDefaultConfigHome,
  loadRoutes,
  modelKind,
  type AgentKind,
  type Profile,
  type RoutesConfig,
} from "./config.ts";

export type AgentStatus = "idle" | "working" | "blocked" | "done" | "unknown";

export interface DispatchOptions {
  role: string;
  name: string;
  prompt?: string;
  promptFile?: string;
  cwd: string;
  profile?: string;
  kind?: AgentKind;
  model?: string;
  effort?: string;
  wait: boolean;
  keepPane: boolean;
  timeout?: number;
  readonly: boolean;
  direction: "right" | "down";
  placement: Placement;
  routes?: string;
}

export type Placement = "tab" | "split";

export interface DispatchHandle {
  agent: string;
  pane: string;
  profile: string;
  kind: AgentKind;
  depth: number;
}

export interface Settlement {
  status: AgentStatus;
  blocked: boolean;
  paneClosed: boolean;
  output: string;
}

export interface DispatchSettled extends DispatchHandle, Settlement {}

export type DispatchResult = DispatchHandle | DispatchSettled;

export interface CollectOptions {
  name: string;
  timeout?: number;
  keepPane: boolean;
  routes?: string;
}

export interface CollectResult extends Settlement {
  agent: string;
  pane: string;
  kind: AgentKind;
}

export interface NextOptions {
  names: string[];
  timeout?: number;
  keepPane: boolean;
  routes?: string;
}

export interface CollectFailure {
  agent: string;
  error: string;
}

export interface NextResult {
  settled: Array<CollectResult | CollectFailure>;
  pending: string[];
}

// Wakes the caller when Herdr reports a status change on a watched pane. `live` is
// false once the subscription is gone, and the caller reads on a timer instead.
export interface StatusWatch {
  readonly live: boolean;
  changed(ms: number): Promise<void>;
  close(): void;
}

export type WatchStatus = (
  panes: string[],
  env: NodeJS.ProcessEnv
) => Promise<StatusWatch>;

export interface CommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export type HerdrExec = (args: string[]) => Promise<CommandResult>;

export interface TurnEvidenceQuery {
  kind: AgentKind;
  prompt: string;
  since: number;
  sessionId?: string;
  env?: NodeJS.ProcessEnv;
  home?: string;
}

// True when a worker transcript written since `since` records the prompt.
export type TurnEvidence = (query: TurnEvidenceQuery) => boolean;

// Herdr 0.9.2+ reads a finished Codex turn as `unknown` and 0.9.1 can read a running one
// as `idle`, so a Codex turn ends when its rollout records `task_complete` after the prompt.
export type CodexTurn =
  | { state: "absent" }
  | { state: "running" }
  | { state: "complete"; message: string | undefined };

// `root` is the worker's `$CODEX_HOME/sessions`; `needle` is the marker line unique to this dispatch.
export interface CodexTurnQuery {
  root: string;
  needle: string;
  since: number;
}

interface CodexTurnRecord extends CodexTurnQuery {
  pane: string;
}

export class HerdrError extends Error {
  readonly command: string;
  readonly code: string | undefined;

  constructor(command: string, detail: string, code: string | undefined) {
    super(`herdr ${command} failed: ${detail}`);
    this.name = "HerdrError";
    this.command = command;
    this.code = code;
  }
}

export interface DispatchPlan {
  profile: string;
  kind: AgentKind;
  depth: number;
  timeout: number;
  startTimeout: number;
  deliveryWindow: number;
  prompt: string;
  placeArgs: string[];
  startTail: string[];
  codexTurn?: Omit<CodexTurnQuery, "since">;
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const AGENT_NAME = /^[a-z][a-z0-9_-]{0,31}$/;
// A freshly split pane needs a moment to reach its interactive shell prompt, and
// `herdr agent start` rejects the pane until it does. Herdr's own readiness wait
// defaults to 30s, so give the shell the same budget.
const SHELL_READY_TIMEOUT_MS = 30000;
const SHELL_READY_POLL_MS = 250;
const PANE_NOT_READY = /agent_pane_busy|not an available shell/;
const READONLY_PREFIX =
  "Read-only worker. Do not write files, commit, or mutate the workspace.\n\n";
const SCREEN_LINES = 24;
// `herdr agent start` rejects a larger timeout outright; the wait budget is not capped.
const START_TIMEOUT_MAX_MS = 300000;
// A prompt typed into a CLI that is still starting is lost, and Herdr's own `--wait`
// then matches the startup turn's completion over an empty composer. So the dispatcher
// waits for idle before typing and counts the prompt delivered once the agent leaves idle.
const DELIVERY_WINDOW_MS = 8000;
const DELIVERY_POLL_MS = 500;
const PROMPT_ATTEMPTS = 2;
const LONG_ARG_CHARS = 120;
// Herdr reads a pane that never ran its prompt as `done`: a CLI that booted but stalled
// (the machine slept mid-dispatch) shows a static banner, which the status classifier
// takes for a finished turn. The transcript the CLI writes is the ground truth, so a
// `done` or `idle` verdict is only believed when one written after the prompt contains it.
const EVIDENCE_SKEW_MS = 2000;
const EVIDENCE_NEEDLE_CHARS = 120;
const TURN_POLL_MS = 1000;
// A live status subscription wakes `--next` on every change; this only bounds a missed event.
const WATCH_HEARTBEAT_MS = 10000;
const SUBSCRIBE_TIMEOUT_MS = 2000;
// Herdr 0.9.3 reads a fresh Codex composer as `done`, so `done` cannot prove a Codex
// prompt landed; its rollout quoting the marker does.
const SETTLED_BEFORE_PROMPT: Record<AgentKind, AgentStatus[]> = {
  claude: ["idle", "blocked"],
  codex: ["idle", "blocked", "unknown", "done"],
};
const DELIVERED: Record<AgentKind, AgentStatus[]> = {
  claude: ["working", "blocked", "done"],
  codex: ["working", "blocked"],
};

export function asObject(
  value: unknown,
  label: string
): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function optionalNonNegativeInt(
  value: unknown,
  label: string
): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new Error(`${label} must be a non-negative integer`);
  }
  return value;
}

export function parseAgentStatus(value: unknown): AgentStatus {
  switch (value) {
    case "idle":
    case "working":
    case "blocked":
    case "done":
    case "unknown":
      return value;
    default:
      throw new Error(
        `Herdr agent get returned invalid result.agent.agent_status: ${String(value)}`
      );
  }
}

function parseNonNegativeInt(
  raw: string | undefined,
  fallback: number,
  label: string
): number {
  if (raw === undefined || raw === "") return fallback;
  if (!/^\d+$/.test(raw))
    throw new Error(`${label} must be a non-negative integer`);
  return Number(raw);
}

export function stableIndex(seed: string, size: number): number {
  let hash = 2166136261;
  for (const char of seed) {
    hash ^= char.charCodeAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) % size;
}

export function selectProfileName(
  config: RoutesConfig,
  role: string,
  workerName: string,
  kind?: AgentKind
): string | undefined {
  const route = config.roles?.[role];
  const all = route?.profiles ?? [];
  if (all.length === 0) return undefined;
  const pool = kind
    ? all.filter((name) => config.profiles?.[name]?.kind === kind)
    : all;
  if (pool.length === 0)
    throw new Error(
      `role ${role} has no ${kind} profile (pool: ${all.join(", ")})`
    );
  const strategy = route?.strategy ?? "first";
  switch (strategy) {
    case "spread":
      return pool[stableIndex(workerName, pool.length)];
    case "first":
      return pool[0];
    default: {
      const exhaustive: never = strategy;
      throw new Error(`unhandled route strategy: ${String(exhaustive)}`);
    }
  }
}

export function inferParentKind(
  env: NodeJS.ProcessEnv = process.env
): AgentKind | undefined {
  const explicit = env.PSTACK_HERDR_PARENT_KIND;
  if (explicit === "claude" || explicit === "codex") return explicit;
  if (
    env.CLAUDECODE === "1" ||
    env.CLAUDE_CODE_ENTRYPOINT ||
    env.CLAUDE_CONFIG_DIR
  )
    return "claude";
  if (env.CODEX_THREAD_ID || env.CODEX_HOME) return "codex";
  return undefined;
}

// Validated worker environment entries with `~` expanded, for either runtime.
export function checkedEnv(
  env: Record<string, string>
): Array<[string, string]> {
  return Object.entries(env).map(([key, value]) => {
    if (!ENV_NAME.test(key))
      throw new Error(`invalid environment variable name: ${key}`);
    if (/[\r\n]/.test(value))
      throw new Error(`environment ${key} contains a newline`);
    return [key, expandHome(value)];
  });
}

export function envFlags(env: Record<string, string>): string[] {
  return checkedEnv(env).flatMap(([key, value]) => [
    "--env",
    `${key}=${value}`,
  ]);
}

export function readonlyAgentArgs(kind: AgentKind): string[] {
  switch (kind) {
    case "claude":
      return ["--disallowedTools", "Write,Edit"];
    case "codex":
      return ["--sandbox", "read-only"];
    default: {
      const exhaustive: never = kind;
      throw new Error(`unhandled agent kind: ${String(exhaustive)}`);
    }
  }
}

export function applyReadonlyPrompt(prompt: string, readonly: boolean): string {
  return readonly ? `${READONLY_PREFIX}${prompt}` : prompt;
}

// Claude Code moves its onboarding state to `$CLAUDE_CONFIG_DIR/.claude.json` once the
// variable is set, so a worker given the default home boots into first-run onboarding.
// The default is dropped only when the pane would inherit it anyway; an ambient value
// naming another account must still be overridden.
export function workerEnv(
  kind: AgentKind,
  profileEnv: Record<string, string> = {},
  home: string = homedir(),
  ambient: NodeJS.ProcessEnv = process.env
): Record<string, string> {
  const env = { ...profileEnv };
  const { key } = CONFIG_HOMES[kind];
  const value = env[key];
  if (value === undefined || !isDefaultConfigHome(kind, value, home))
    return env;
  const inherited = ambient[key];
  if (inherited === undefined || isDefaultConfigHome(kind, inherited, home))
    delete env[key];
  return env;
}

export function effortAgentArgs(
  kind: AgentKind,
  effort: string | undefined
): string[] {
  if (!effort) return [];
  switch (kind) {
    case "claude":
      return ["--effort", effort];
    case "codex":
      return ["-c", `model_reasoning_effort="${effort}"`];
    default: {
      const exhaustive: never = kind;
      throw new Error(`unhandled agent kind: ${String(exhaustive)}`);
    }
  }
}

// The CLI flags a worker starts with; both Herdr runtimes pass them unchanged.
export function agentArgs(
  kind: AgentKind,
  model: string | undefined,
  effort: string | undefined,
  readonly: boolean
): string[] {
  const args = readonly ? readonlyAgentArgs(kind) : [];
  if (model && model !== "inherit" && model !== "auto")
    args.push("--model", model);
  args.push(...effortAgentArgs(kind, effort));
  return args;
}

function agentStartTail(
  kind: AgentKind,
  model: string | undefined,
  effort: string | undefined,
  readonly: boolean
): string[] {
  const args = agentArgs(kind, model, effort, readonly);
  return args.length === 0 ? [] : ["--", ...args];
}

async function spawnHerdr(args: string[]): Promise<CommandResult> {
  const proc = Bun.spawn(["herdr", ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, exitCode };
}

// A prompt body can run to kilobytes; the error names its size, not its text.
function argSummary(args: string[]): string {
  return args
    .map((arg) => (arg.length > LONG_ARG_CHARS ? `<${arg.length} chars>` : arg))
    .join(" ");
}

// A socket connect refused by the sandbox: Node reports `connect E...` (the app
// runtime), and the herdr binary reports a bare `kind: PermissionDenied` OS error.
const SANDBOX_DENIAL =
  /connect (ECONNREFUSED|EPERM|EACCES)\b|kind: PermissionDenied/;

// Both Herdr runtimes are reached over a local socket, which Codex's sandbox blocks
// while its network is off. Codex marks such a command with
// CODEX_SANDBOX_NETWORK_DISABLED=1, so a denial there gets the fix appended.
export function sandboxHint(
  detail: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  if (
    env.CODEX_SANDBOX_NETWORK_DISABLED !== "1" ||
    !SANDBOX_DENIAL.test(detail)
  )
    return detail;
  return `${detail}\nThe Codex sandbox blocks the Herdr socket while its network is off. A Codex worker that delegates (a subcoordinator) needs network_access = true under [sandbox_workspace_write] in its $CODEX_HOME/config.toml, or a Claude profile for that role.`;
}

function herdrErrorCode(detail: string): string | undefined {
  try {
    const error = asObject(
      asObject(JSON.parse(detail), "herdr error").error,
      "error"
    );
    return typeof error.code === "string" ? error.code : undefined;
  } catch {
    return undefined;
  }
}

async function runHerdrCommand(
  args: string[],
  exec: HerdrExec = spawnHerdr
): Promise<CommandResult> {
  const result = await exec(args);
  if (result.exitCode !== 0) {
    const detail =
      result.stderr.trim() || result.stdout.trim() || `exit ${result.exitCode}`;
    throw new HerdrError(
      argSummary(args),
      sandboxHint(detail),
      herdrErrorCode(detail)
    );
  }
  return result;
}

async function runHerdrJson(
  args: string[],
  exec: HerdrExec = spawnHerdr
): Promise<unknown> {
  const result = await runHerdrCommand(args, exec);
  const text = result.stdout.trim();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(
      `herdr ${argSummary(args)} returned non-JSON output where JSON was expected: ${text}`,
      { cause: error }
    );
  }
}

async function runHerdrText(
  args: string[],
  exec: HerdrExec = spawnHerdr
): Promise<string> {
  const result = await runHerdrCommand(args, exec);
  return result.stdout.replace(/\s+$/, "");
}

// `pane split` reports the new pane as result.pane; `tab create` reports it as
// result.root_pane. Everything downstream only needs the id.
export function paneId(
  payload: unknown,
  placement: Placement = "split"
): string {
  const key = placement === "tab" ? "root_pane" : "pane";
  const command = placement === "tab" ? "herdr tab create" : "herdr pane split";
  const root = asObject(payload, command);
  const pane = asObject(asObject(root.result, "result")[key], `result.${key}`);
  const id = pane.pane_id;
  if (typeof id !== "string" || id.length === 0) {
    throw new Error(`${command} returned no result.${key}.pane_id`);
  }
  return id;
}

function agentRecord(payload: unknown): Record<string, unknown> {
  const root = asObject(payload, "herdr agent get");
  return asObject(asObject(root.result, "result").agent, "result.agent");
}

export function agentStatus(payload: unknown): AgentStatus {
  return parseAgentStatus(agentRecord(payload).agent_status);
}

function agentLocation(payload: unknown): { pane: string; kind: AgentKind } {
  const agent = agentRecord(payload);
  const pane = agent.pane_id;
  if (typeof pane !== "string" || pane === "") {
    throw new Error("herdr agent get returned no result.agent.pane_id");
  }
  if (agent.agent !== "claude" && agent.agent !== "codex") {
    throw new Error(
      `herdr agent get returned an agent kind pstack cannot collect: ${String(agent.agent)}`
    );
  }
  return { pane, kind: agent.agent };
}

// Herdr reports a Claude worker's session id, which names its transcript file.
export function agentSessionId(payload: unknown): string | undefined {
  try {
    const root = asObject(payload, "herdr agent get");
    const agent = asObject(
      asObject(root.result, "result").agent,
      "result.agent"
    );
    const session = agent.agent_session;
    if (typeof session !== "object" || session === null) return undefined;
    const value = (session as Record<string, unknown>).value;
    return typeof value === "string" && value !== "" ? value : undefined;
  } catch {
    return undefined;
  }
}

// The prompt's first line, JSON-escaped as a transcript stores it. The read-only prefix
// is skipped because every read-only worker shares it.
export function promptNeedle(prompt: string): string {
  const body = prompt.startsWith(READONLY_PREFIX)
    ? prompt.slice(READONLY_PREFIX.length)
    : prompt;
  const firstLine = body.split("\n").find((line) => line.trim() !== "") ?? "";
  return JSON.stringify(firstLine.slice(0, EVIDENCE_NEEDLE_CHARS)).slice(1, -1);
}

function configHome(
  kind: AgentKind,
  env: NodeJS.ProcessEnv,
  home: string
): string {
  const { key, defaultDir } = CONFIG_HOMES[kind];
  const raw = env[key];
  return raw ? resolve(expandHome(raw, home)) : resolve(home, defaultDir);
}

function transcriptsSince(root: string, since: number): string[] {
  const found: string[] = [];
  const walk = (dir: string) => {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(dir, entry);
      let stats;
      try {
        stats = statSync(path);
      } catch {
        continue;
      }
      if (stats.isDirectory()) walk(path);
      else if (entry.endsWith(".jsonl") && stats.mtimeMs >= since)
        found.push(path);
    }
  };
  walk(root);
  return found;
}

// Codex writes `$CODEX_HOME/sessions/<date>/rollout-*.jsonl`; Claude writes
// `${CLAUDE_CONFIG_DIR:-$HOME/.claude}/projects/<cwd-slug>/<session-id>.jsonl`. Both store the user
// turn as a JSON string, so the escaped first line of the prompt is what to look for.
// Two concurrent workers given the same first line and the same CLI can vouch for each
// other; a Claude worker is pinned to its own session id when Herdr reports one.
export function turnEvidence(query: TurnEvidenceQuery): boolean {
  const env = query.env ?? process.env;
  const home = query.home ?? homedir();
  const root =
    query.kind === "codex"
      ? join(configHome("codex", env, home), "sessions")
      : join(configHome("claude", env, home), "projects");
  const needle = promptNeedle(query.prompt);
  if (needle === "") return true;
  const files = transcriptsSince(root, query.since);
  const candidates = query.sessionId
    ? files.filter((file) => basename(file) === `${query.sessionId}.jsonl`)
    : files;
  return candidates.some((file) => {
    try {
      return readFileSync(file, "utf8").includes(needle);
    } catch {
      return false;
    }
  });
}

function taskCompleteMessage(
  line: string
): { message: string | undefined } | undefined {
  if (!line.includes('"task_complete"')) return undefined;
  try {
    const entry = JSON.parse(line);
    const payload = entry?.payload;
    if (entry?.type !== "event_msg" || payload?.type !== "task_complete")
      return undefined;
    const message = payload.last_agent_message;
    return { message: typeof message === "string" ? message : undefined };
  } catch {
    return undefined;
  }
}

export function codexTurn(query: CodexTurnQuery): CodexTurn {
  let turn: CodexTurn = { state: "absent" };
  for (const file of transcriptsSince(query.root, query.since)) {
    let lines: string[];
    try {
      lines = readFileSync(file, "utf8").split("\n");
    } catch {
      continue;
    }
    const asked = lines.findIndex((line) => line.includes(query.needle));
    if (asked === -1) continue;
    for (const line of lines.slice(asked + 1)) {
      const complete = taskCompleteMessage(line);
      if (complete) return { state: "complete", ...complete };
    }
    turn = { state: "running" };
  }
  return turn;
}

function turnRecordPath(name: string, env: NodeJS.ProcessEnv): string {
  return join(env.TMPDIR ?? tmpdir(), "pstack-herdr", `${name}.json`);
}

function saveTurnRecord(
  name: string,
  record: CodexTurnRecord,
  env: NodeJS.ProcessEnv
): void {
  const path = turnRecordPath(name, env);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(record));
}

function loadTurnRecord(
  name: string,
  pane: string,
  env: NodeJS.ProcessEnv
): CodexTurnRecord {
  try {
    const record = JSON.parse(readFileSync(turnRecordPath(name, env), "utf8"));
    if (
      record.pane === pane &&
      typeof record.root === "string" &&
      typeof record.needle === "string" &&
      typeof record.since === "number"
    )
      return record;
  } catch {}
  throw new Error(
    `no dispatch record for ${name} in pane ${pane}, so its Codex turn cannot be checked; read it with herdr agent read ${name} --source visible`
  );
}

function resolvedPrompt(options: DispatchOptions): string {
  if (options.prompt && options.promptFile) {
    throw new Error("use either --prompt or --prompt-file, not both");
  }
  if (options.promptFile)
    return readFileSync(resolve(options.promptFile), "utf8");
  if (options.prompt) return options.prompt;
  throw new Error("set --prompt or --prompt-file");
}

export function defaultTimeout(
  config: RoutesConfig,
  timeout: number | undefined
): number {
  return (
    optionalNonNegativeInt(timeout, "--timeout") ??
    config.orchestration?.default_timeout_ms ??
    180000
  );
}

function depth(
  config: RoutesConfig,
  env: NodeJS.ProcessEnv = process.env
): {
  current: number;
  next: number;
  max: number;
} {
  const current = parseNonNegativeInt(
    env.PSTACK_HERDR_DEPTH,
    0,
    "PSTACK_HERDR_DEPTH"
  );
  const max = config.orchestration?.max_depth ?? 3;
  if (current >= max) {
    throw new Error(
      `Herdr delegation depth ${current} reached configured max_depth ${max}`
    );
  }
  return { current, next: current + 1, max };
}

function chooseProfile(
  config: RoutesConfig,
  options: DispatchOptions,
  env: NodeJS.ProcessEnv = process.env
): { name: string; profile: Profile } {
  if (options.profile) {
    const profile = config.profiles?.[options.profile];
    if (!profile)
      throw new Error(`unknown Herdr route profile: ${options.profile}`);
    if (options.kind && options.kind !== profile.kind)
      throw new Error(
        `--profile ${options.profile} runs ${profile.kind}, not --kind ${options.kind}`
      );
    return { name: options.profile, profile };
  }
  const routedName = selectProfileName(
    config,
    options.role,
    options.name,
    options.kind
  );
  if (routedName) {
    const profile = config.profiles?.[routedName];
    if (!profile)
      throw new Error(
        `role ${options.role} references unknown profile ${routedName}`
      );
    return { name: routedName, profile };
  }
  const kind = options.kind ?? inferParentKind(env);
  if (!kind) {
    throw new Error(
      "no route matched and parent CLI could not be inferred; set --kind claude|codex or PSTACK_HERDR_PARENT_KIND"
    );
  }
  return {
    name: "parent",
    profile: { kind, model: options.model ?? "inherit", env: {} },
  };
}

// A background tab keeps the worker off the caller's screen; a split puts it
// beside the caller, which is what you want when watching the worker matters.
// `tab create` without --workspace opens in whichever workspace is focused, so a
// worker follows its caller's workspace (HERDR_WORKSPACE_ID) instead.
// `pane split --current` already splits the caller's own pane.
export function placementArgs(
  options: Pick<DispatchOptions, "placement" | "direction" | "name">,
  cwd: string,
  env: string[],
  workspace?: string
): string[] {
  switch (options.placement) {
    case "tab":
      return [
        "tab",
        "create",
        ...(workspace ? ["--workspace", workspace] : []),
        "--cwd",
        cwd,
        "--label",
        options.name,
        "--no-focus",
        ...env,
      ];
    case "split":
      return [
        "pane",
        "split",
        "--current",
        "--direction",
        options.direction,
        "--cwd",
        cwd,
        "--no-focus",
        ...env,
      ];
    default: {
      const exhaustive: never = options.placement;
      throw new Error(`unhandled placement: ${String(exhaustive)}`);
    }
  }
}

// The runtime-independent half of a dispatch: which profile, CLI, model, and
// effort run the worker, at what depth, with what environment and prompt.
export interface WorkerPlan {
  profile: string;
  kind: AgentKind;
  model: string | undefined;
  effort: string | undefined;
  depth: number;
  timeout: number;
  childEnv: Record<string, string>;
  prompt: string;
}

// `inherited` is the environment the worker starts from, which decides whether a
// default config home must be passed or can be dropped (see workerEnv). A TUI pane
// starts from the caller's; an app terminal starts from herdr-core's.
export function planWorker(
  options: DispatchOptions,
  env: NodeJS.ProcessEnv = process.env,
  inherited: NodeJS.ProcessEnv = env
): WorkerPlan {
  if (!AGENT_NAME.test(options.name))
    throw new Error("--name must match [a-z][a-z0-9_-]{0,31}");
  const config = loadRoutes(options.routes, env);
  const chosen = chooseProfile(config, options, env);
  const nesting = depth(config, env);
  const timeout = defaultTimeout(config, options.timeout);
  const kind = chosen.profile.kind;
  const model = options.model ?? chosen.profile.model;
  const owner = model ? modelKind(model) : undefined;
  if (owner && owner !== kind)
    throw new Error(
      `model ${model} is a ${owner} model, but profile ${chosen.name} runs ${kind}`
    );
  return {
    profile: chosen.name,
    kind,
    model,
    effort: options.effort ?? chosen.profile.effort,
    depth: nesting.next,
    timeout,
    childEnv: {
      ...workerEnv(kind, chosen.profile.env, homedir(), inherited),
      PSTACK_HERDR_DEPTH: String(nesting.next),
      PSTACK_HERDR_PARENT_KIND: kind,
    },
    prompt: applyReadonlyPrompt(resolvedPrompt(options), options.readonly),
  };
}

// Herdr's terminal UI sets HERDR_ENV=1 in its panes; the Herdr app's terminals
// (herdr-core) carry HC_TERMINAL_ID instead. A TUI pane inside an app terminal
// is the inner runtime, so the TUI wins when both are set.
export type HerdrRuntime = "tui" | "app";

export function herdrRuntime(
  env: NodeJS.ProcessEnv = process.env
): HerdrRuntime | undefined {
  if (env.HERDR_ENV === "1") return "tui";
  if (env.HC_TERMINAL_ID) return "app";
  return undefined;
}

export const OUTSIDE_HERDR =
  "herdr-dispatch runs inside Herdr: a Herdr TUI pane (HERDR_ENV=1) or a Herdr app terminal (HC_TERMINAL_ID)";

// Everything the dispatch needs to know before it talks to Herdr.
export function planDispatch(
  options: DispatchOptions,
  env: NodeJS.ProcessEnv = process.env
): DispatchPlan {
  if (env.HERDR_ENV !== "1")
    throw new Error("herdr-dispatch requires HERDR_ENV=1");
  const worker = planWorker(options, env);
  const { kind, childEnv, timeout } = worker;
  const prompt = worker.prompt;
  const turn =
    kind === "codex"
      ? {
          root: join(
            configHome("codex", { ...env, ...childEnv }, homedir()),
            "sessions"
          ),
          needle: `[pstack-herdr turn ${options.name}-${Date.now().toString(36)}]`,
        }
      : undefined;
  return {
    profile: worker.profile,
    kind,
    depth: worker.depth,
    timeout,
    startTimeout: Math.min(timeout, START_TIMEOUT_MAX_MS),
    deliveryWindow: parseNonNegativeInt(
      env.PSTACK_HERDR_DELIVERY_WINDOW_MS,
      DELIVERY_WINDOW_MS,
      "PSTACK_HERDR_DELIVERY_WINDOW_MS"
    ),
    prompt: turn ? `${prompt}\n\n${turn.needle}` : prompt,
    ...(turn ? { codexTurn: turn } : {}),
    placeArgs: placementArgs(
      options,
      resolve(options.cwd),
      envFlags(childEnv),
      env.HERDR_WORKSPACE_ID || undefined
    ),
    startTail: agentStartTail(
      kind,
      worker.model,
      worker.effort,
      options.readonly
    ),
  };
}

function startArgs(name: string, pane: string, plan: DispatchPlan): string[] {
  return [
    "agent",
    "start",
    name,
    "--kind",
    plan.kind,
    "--pane",
    pane,
    "--timeout",
    String(plan.startTimeout),
    ...plan.startTail,
  ];
}

export function isPaneNotReady(message: string): boolean {
  return PANE_NOT_READY.test(message);
}

// `agent wait` reports `timeout` when the caller's budget runs out; the worker is
// still running and its pane must stay open.
export function isWaitTimeout(error: unknown): boolean {
  return error instanceof HerdrError && error.code === "timeout";
}

function sleep(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

async function startAgent(args: string[], exec: HerdrExec): Promise<void> {
  const deadline = Date.now() + SHELL_READY_TIMEOUT_MS;
  for (;;) {
    try {
      await runHerdrCommand(args, exec);
      return;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!isPaneNotReady(message) || Date.now() >= deadline) throw error;
      await sleep(SHELL_READY_POLL_MS);
    }
  }
}

async function closePane(pane: string, exec: HerdrExec): Promise<void> {
  try {
    await runHerdrCommand(["pane", "close", pane], exec);
  } catch {
    // Keep the original error; a failed cleanup must not replace it.
  }
}

async function visibleScreen(name: string, exec: HerdrExec): Promise<string> {
  try {
    return await runHerdrText(
      [
        "agent",
        "read",
        name,
        "--source",
        "visible",
        "--lines",
        String(SCREEN_LINES),
      ],
      exec
    );
  } catch {
    return "";
  }
}

async function settleBeforePrompt(
  name: string,
  kind: AgentKind,
  timeout: number,
  exec: HerdrExec
): Promise<void> {
  try {
    await runHerdrCommand(
      [
        "agent",
        "wait",
        name,
        ...SETTLED_BEFORE_PROMPT[kind].flatMap((status) => ["--until", status]),
        "--timeout",
        String(timeout),
      ],
      exec
    );
  } catch {
    // A start that never reports idle still gets the prompt; Herdr reports its own errors then.
  }
}

async function leftIdle(
  name: string,
  kind: AgentKind,
  windowMs: number,
  landed: () => boolean,
  exec: HerdrExec
): Promise<boolean> {
  const deadline = Date.now() + windowMs;
  for (;;) {
    if (landed()) return true;
    const status = agentStatus(
      await runHerdrJson(["agent", "get", name], exec)
    );
    if (DELIVERED[kind].includes(status)) return true;
    if (Date.now() >= deadline) return false;
    await sleep(DELIVERY_POLL_MS);
  }
}

async function deliverPrompt(
  name: string,
  kind: AgentKind,
  prompt: string,
  windowMs: number,
  landed: () => boolean,
  exec: HerdrExec
): Promise<void> {
  for (let attempt = 1; attempt <= PROMPT_ATTEMPTS; attempt += 1) {
    await runHerdrCommand(["agent", "prompt", name, prompt], exec);
    if (await leftIdle(name, kind, windowMs, landed, exec)) return;
  }
  throw new Error(
    `prompt to ${name} was not delivered after ${PROMPT_ATTEMPTS} attempts: the agent never left idle`
  );
}

// A failure to read the worker's own state leaves its pane open for inspection.
function leavesPaneOpen(error: unknown): boolean {
  return error instanceof HerdrError && error.command.startsWith("agent get ");
}

function withScreen(error: unknown, screen: string): Error {
  const base = error instanceof Error ? error : new Error(String(error));
  if (!screen.trim()) return base;
  return new Error(
    `${base.message}\nworker screen before the pane closed:\n${screen}`,
    {
      cause: base,
    }
  );
}

async function awaitSettled(
  name: string,
  timeout: number,
  exec: HerdrExec
): Promise<unknown> {
  try {
    await runHerdrCommand(
      ["agent", "wait", name, "--timeout", String(timeout)],
      exec
    );
  } catch (error) {
    if (!isWaitTimeout(error)) throw error;
  }
  return runHerdrJson(["agent", "get", name], exec);
}

async function finish(
  name: string,
  pane: string,
  status: AgentStatus,
  keepPane: boolean,
  exec: HerdrExec
): Promise<Settlement> {
  // Herdr refuses an unwrapped read while the agent is working; the screen is all there is.
  const output =
    status === "working"
      ? await visibleScreen(name, exec)
      : await runHerdrText(
          [
            "agent",
            "read",
            name,
            "--source",
            "recent-unwrapped",
            "--lines",
            "240",
          ],
          exec
        );
  const paneClosed = (status === "done" || status === "idle") && !keepPane;
  if (paneClosed) await runHerdrCommand(["pane", "close", pane], exec);
  return { status, blocked: status === "blocked", paneClosed, output };
}

function neverRan(
  name: string,
  kind: AgentKind,
  status: AgentStatus,
  since: number
): Error {
  return new Error(
    `${name} reports ${status}, but no ${kind} transcript written since ` +
      `${new Date(since + EVIDENCE_SKEW_MS).toISOString()} records the prompt: the worker never ran it`
  );
}

async function settleCodex(
  name: string,
  record: CodexTurnRecord,
  timeout: number,
  keepPane: boolean,
  env: NodeJS.ProcessEnv,
  exec: HerdrExec
): Promise<Settlement> {
  const deadline = Date.now() + timeout;
  for (;;) {
    const turn = codexTurn(record);
    if (turn.state === "complete") {
      const output = turn.message ?? (await visibleScreen(name, exec));
      if (!keepPane) {
        await runHerdrCommand(["pane", "close", record.pane], exec);
        rmSync(turnRecordPath(name, env), { force: true });
      }
      return { status: "done", blocked: false, paneClosed: !keepPane, output };
    }
    const status = agentStatus(
      await runHerdrJson(["agent", "get", name], exec)
    );
    if (status === "blocked" || Date.now() >= deadline) {
      const screen = await visibleScreen(name, exec);
      if (turn.state === "absent" && (status === "done" || status === "idle")) {
        await closePane(record.pane, exec);
        throw withScreen(neverRan(name, "codex", status, record.since), screen);
      }
      const live = turn.state === "running" && status !== "blocked";
      return {
        status: live ? "working" : status,
        blocked: status === "blocked",
        paneClosed: false,
        output: screen,
      };
    }
    await sleep(TURN_POLL_MS);
  }
}

export async function dispatch(
  options: DispatchOptions,
  env: NodeJS.ProcessEnv = process.env,
  exec: HerdrExec = spawnHerdr,
  evidence: TurnEvidence = turnEvidence,
  onPane: (pane: string) => void = () => {}
): Promise<DispatchResult> {
  const plan = planDispatch(options, env);
  const pane = paneId(
    await runHerdrJson(plan.placeArgs, exec),
    options.placement
  );
  onPane(pane);
  let since = Date.now() - EVIDENCE_SKEW_MS;
  const record = () =>
    plan.codexTurn ? { ...plan.codexTurn, pane, since } : undefined;
  try {
    await startAgent(startArgs(options.name, pane, plan), exec);
    await settleBeforePrompt(options.name, plan.kind, plan.startTimeout, exec);
    since = Date.now() - EVIDENCE_SKEW_MS;
    const turn = record();
    if (turn) saveTurnRecord(options.name, turn, env);
    await deliverPrompt(
      options.name,
      plan.kind,
      plan.prompt,
      plan.deliveryWindow,
      () => turn !== undefined && codexTurn(turn).state !== "absent",
      exec
    );
  } catch (error) {
    if (leavesPaneOpen(error)) throw error;
    const screen = await visibleScreen(options.name, exec);
    await closePane(pane, exec);
    throw withScreen(error, screen);
  }
  const handle: DispatchHandle = {
    agent: options.name,
    pane,
    profile: plan.profile,
    kind: plan.kind,
    depth: plan.depth,
  };
  if (!options.wait) return handle;
  const turn = record();
  if (turn)
    return {
      ...handle,
      ...(await settleCodex(
        options.name,
        turn,
        plan.timeout,
        options.keepPane,
        env,
        exec
      )),
    };
  const agent = await awaitSettled(options.name, plan.timeout, exec);
  const status = agentStatus(agent);
  if (status === "done" || status === "idle") {
    const ran = evidence({
      kind: plan.kind,
      prompt: plan.prompt,
      since,
      sessionId: agentSessionId(agent),
      env,
    });
    if (!ran) {
      const screen = await visibleScreen(options.name, exec);
      await closePane(pane, exec);
      throw withScreen(
        neverRan(options.name, plan.kind, status, since),
        screen
      );
    }
  }
  return {
    ...handle,
    ...(await finish(options.name, pane, status, options.keepPane, exec)),
  };
}

// A Claude worker handed back as `working` already ran its prompt, so it needs no
// transcript check; a Codex worker's turn is read from the rollout its dispatch recorded.
export async function collect(
  options: CollectOptions,
  env: NodeJS.ProcessEnv = process.env,
  exec: HerdrExec = spawnHerdr,
  onPane: (pane: string) => void = () => {}
): Promise<CollectResult> {
  if (env.HERDR_ENV !== "1")
    throw new Error("herdr-dispatch requires HERDR_ENV=1");
  const timeout = defaultTimeout(
    loadRoutes(options.routes, env),
    options.timeout
  );
  const { pane, kind } = agentLocation(
    await runHerdrJson(["agent", "get", options.name], exec)
  );
  onPane(pane);
  if (kind === "codex")
    return {
      agent: options.name,
      pane,
      kind,
      ...(await settleCodex(
        options.name,
        loadTurnRecord(options.name, pane, env),
        timeout,
        options.keepPane,
        env,
        exec
      )),
    };
  const status = agentStatus(await awaitSettled(options.name, timeout, exec));
  return {
    agent: options.name,
    pane,
    kind,
    ...(await finish(options.name, pane, status, options.keepPane, exec)),
  };
}

// Calls `handle` with each JSON message the socket sends, one per line. Lines that
// are not JSON are skipped. A throwing handler destroys the socket instead of
// escaping the event listener.
export function onJsonLines(
  socket: Socket,
  handle: (message: Record<string, unknown>) => void
): void {
  let buffer = "";
  socket.on("data", (chunk) => {
    buffer += chunk.toString();
    for (let at; (at = buffer.indexOf("\n")) >= 0; ) {
      const line = buffer.slice(0, at);
      buffer = buffer.slice(at + 1);
      let message: unknown;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      if (typeof message !== "object" || message === null) continue;
      try {
        handle(message as Record<string, unknown>);
      } catch (error) {
        socket.destroy(
          error instanceof Error ? error : new Error(String(error))
        );
        return;
      }
    }
  });
}

// What a subscription message means: the acknowledgement, a cue to read state
// again, a failed subscription, or nothing.
export type WatchCue = "start" | "wake" | "fail" | "skip";

// A status subscription on a socket. `changed` resolves on the next cue or after
// `ms`; once the subscription is gone `live` is false and the caller polls.
export async function socketWatch(
  path: string | undefined,
  request: Record<string, unknown>,
  classify: (message: Record<string, unknown>, started: boolean) => WatchCue
): Promise<StatusWatch> {
  let subscribed = false;
  let closed = false;
  let dirty = false;
  let wake: (() => void) | undefined;
  const signal = () => {
    if (wake) wake();
    else dirty = true;
  };
  let socket: Socket | undefined;
  if (path) {
    const opened = connect(path);
    socket = opened;
    subscribed = await new Promise<boolean>((ready) => {
      const timer = setTimeout(() => ready(false), SUBSCRIBE_TIMEOUT_MS);
      const end = () => {
        closed = true;
        clearTimeout(timer);
        ready(false);
        signal();
      };
      opened.on("error", end);
      opened.on("close", end);
      opened.on("connect", () => opened.write(`${JSON.stringify(request)}\n`));
      let started = false;
      onJsonLines(opened, (message) => {
        switch (classify(message, started)) {
          case "start":
            started = true;
            clearTimeout(timer);
            ready(true);
            return;
          case "wake":
            signal();
            return;
          case "fail":
            opened.destroy();
            return;
          case "skip":
            return;
        }
      });
    });
    if (!subscribed) socket.destroy();
  }
  // Nothing has been read yet, so a change during setup needs no extra wake-up.
  dirty = false;
  return {
    get live() {
      return subscribed && !closed;
    },
    changed(ms) {
      if (dirty) {
        dirty = false;
        return Promise.resolve();
      }
      return new Promise((done) => {
        const timer = setTimeout(finish, Math.max(0, ms));
        function finish() {
          clearTimeout(timer);
          wake = undefined;
          done();
        }
        wake = finish;
      });
    },
    close() {
      socket?.destroy();
    },
  };
}

// Herdr pushes each status change on the subscribed panes; any line after the
// acknowledgement is only a cue to read state again.
export function watchStatus(
  panes: string[],
  env: NodeJS.ProcessEnv
): Promise<StatusWatch> {
  return socketWatch(
    env.HERDR_SOCKET_PATH,
    {
      id: "pstack-herdr-next",
      method: "events.subscribe",
      params: {
        subscriptions: panes.map((pane) => ({
          type: "pane.agent_status_changed",
          pane_id: pane,
        })),
      },
    },
    (message, started) => {
      if (message.error !== undefined) return "fail";
      if (started) return "wake";
      const result = message.result as { type?: unknown } | undefined;
      return result?.type === "subscription_started" ? "start" : "skip";
    }
  );
}

interface NextWorker {
  name: string;
  pane: string;
  kind: AgentKind;
  record?: CodexTurnRecord;
}

export function failure(name: string, error: unknown): CollectFailure {
  return {
    agent: name,
    error: error instanceof Error ? error.message : String(error),
  };
}

// One read of a worker's state. A settled worker is read, and closed when it is
// done; one still running returns undefined.
async function probe(
  worker: NextWorker,
  keepPane: boolean,
  env: NodeJS.ProcessEnv,
  exec: HerdrExec
): Promise<CollectResult | undefined> {
  const { name, pane, kind, record } = worker;
  if (record) {
    if (
      codexTurn(record).state !== "complete" &&
      agentStatus(await runHerdrJson(["agent", "get", name], exec)) !==
        "blocked"
    )
      return undefined;
    const settlement = await settleCodex(name, record, 0, keepPane, env, exec);
    if (settlement.status !== "done" && !settlement.blocked) return undefined;
    return { agent: name, pane, kind, ...settlement };
  }
  const status = agentStatus(await runHerdrJson(["agent", "get", name], exec));
  if (status !== "done" && status !== "idle" && status !== "blocked")
    return undefined;
  return {
    agent: name,
    pane,
    kind,
    ...(await finish(name, pane, status, keepPane, exec)),
  };
}

// Agent names hold no spaces, so a list zsh passed as one unsplit word is split here.
export function nextNames(names: string[]): string[] {
  const unique = [
    ...new Set(names.flatMap((name) => name.split(/\s+/))),
  ].filter(Boolean);
  if (unique.length === 0) throw new Error("--next needs an agent name");
  return unique;
}

export interface NextLoop<W extends { name: string }, R> {
  // Finds a named worker; a throw settles it as a failure without waiting.
  locate(name: string): Promise<W>;
  watch(workers: W[]): Promise<StatusWatch>;
  // Reads a worker once: a settled worker is collected, a running one is undefined.
  probe(worker: W): Promise<R | undefined>;
  // How long to sleep before reading the pending workers again.
  pause(pending: W[], live: boolean): number;
}

// Waits for the first of several workers to settle, then collects every one that
// has. It only watches, so a budget that ends or a stopped `--next` leaves every
// worker open. Both runtimes run this loop with their own reads.
export async function firstSettled<W extends { name: string }, R>(
  names: string[],
  deadline: number,
  loop: NextLoop<W, R>
): Promise<{ settled: Array<R | CollectFailure>; pending: string[] }> {
  const settled: Array<R | CollectFailure> = [];
  let pending: W[] = [];
  for (const name of names) {
    try {
      pending.push(await loop.locate(name));
    } catch (error) {
      settled.push(failure(name, error));
    }
  }
  const unsettled = () => pending.map((worker) => worker.name);
  if (settled.length > 0) return { settled, pending: unsettled() };
  const watcher = await loop.watch(pending);
  try {
    for (;;) {
      const running: W[] = [];
      for (const worker of pending) {
        const result = await loop
          .probe(worker)
          .catch((error: unknown) => failure(worker.name, error));
        if (result) settled.push(result);
        else running.push(worker);
      }
      pending = running;
      const left = deadline - Date.now();
      if (settled.length > 0 || left <= 0)
        return { settled, pending: unsettled() };
      await watcher.changed(Math.min(loop.pause(pending, watcher.live), left));
    }
  } finally {
    watcher.close();
  }
}

export async function next(
  options: NextOptions,
  env: NodeJS.ProcessEnv = process.env,
  exec: HerdrExec = spawnHerdr,
  watch: WatchStatus = watchStatus
): Promise<NextResult> {
  if (env.HERDR_ENV !== "1")
    throw new Error("herdr-dispatch requires HERDR_ENV=1");
  const names = nextNames(options.names);
  const deadline =
    Date.now() +
    defaultTimeout(loadRoutes(options.routes, env), options.timeout);
  return firstSettled<NextWorker, CollectResult>(names, deadline, {
    async locate(name) {
      const { pane, kind } = agentLocation(
        await runHerdrJson(["agent", "get", name], exec)
      );
      const record =
        kind === "codex" ? loadTurnRecord(name, pane, env) : undefined;
      return { name, pane, kind, record };
    },
    watch: (workers) =>
      watch(
        workers.map((worker) => worker.pane),
        env
      ),
    probe: (worker) => probe(worker, options.keepPane, env, exec),
    // Herdr cannot see a Codex turn end, so its rollout is read every second.
    pause: (pending, live) =>
      pending.some((worker) => worker.record) || !live
        ? TURN_POLL_MS
        : WATCH_HEARTBEAT_MS,
  });
}

// Signal cleanup gets this long before the dispatcher exits regardless.
const SIGNAL_CLEANUP_MS = 5000;

// Set once a signal arrives. The signal handler then owns the exit, so the
// interrupted flow neither prints a result nor exits with its own error.
let interrupted = false;

// An interrupted dispatch or collect ends its worker; nobody is left to read it.
// `cleanup` receives the owned worker (a pane, or an app terminal); a cleanup
// that fails or hangs still lets the process exit.
export function closeOnSignal(
  cleanup: (owned: string) => unknown = (pane) =>
    Bun.spawnSync(["herdr", "pane", "close", pane])
): (owned: string | undefined) => void {
  let owned: string | undefined;
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
    process.on(signal, async () => {
      interrupted = true;
      const code = 128 + constants.signals[signal];
      const target = owned;
      owned = undefined;
      if (target) {
        setTimeout(() => process.exit(code), SIGNAL_CLEANUP_MS).unref();
        try {
          await cleanup(target);
        } catch {
          // Exiting matters more than reporting a cleanup that could not finish.
        }
      }
      process.exit(code);
    });
  }
  return (target) => {
    owned = target;
  };
}

async function main(): Promise<void> {
  ensureDependenciesInstalled();
  const { Command } = await loadCommander();
  const program = new Command("herdr-dispatch")
    .description("Deterministic pstack delegation through Herdr")
    .option("--role <role>", "semantic pstack role")
    .option("--name <name>", "unique Herdr agent name")
    .option("--prompt <text>", "worker prompt")
    .option("--prompt-file <path>", "read worker prompt from a file")
    .option("--cwd <path>", "worker cwd/worktree", process.cwd())
    .option("--profile <name>", "force a configured route profile")
    .option(
      "--kind <kind>",
      "claude or codex: narrows the role's pool, or picks the CLI when no route matches"
    )
    .option("--model <slug>", "override model passed to the worker CLI")
    .option(
      "--effort <level>",
      "override reasoning effort passed to the worker CLI"
    )
    .option("--wait", "wait for settled worker state and read output", false)
    .option(
      "--keep-pane",
      "keep a completed worker pane open after --wait or --collect",
      false
    )
    .option(
      "--collect",
      "wait for, read, and close a worker that --wait left working",
      false
    )
    .option(
      "--next <names...>",
      "wait for the first of these workers to settle, then read and close every one that has"
    )
    .option(
      "--timeout <ms>",
      "timeout in milliseconds for agent start, --wait, and --collect",
      (value: string) => {
        if (!/^\d+$/.test(value))
          throw new Error("--timeout must be a non-negative integer");
        return Number(value);
      }
    )
    .option("--readonly", "disable write tools on the worker CLI", false)
    .option("--direction <direction>", "pane split direction", "right")
    .option(
      "--placement <placement>",
      "tab for a background tab, split to sit beside the caller",
      "tab"
    )
    .option("--routes <path>", "routes YAML/JSON path");
  program.parse(process.argv);
  const options = program.opts<
    DispatchOptions & { collect: boolean; next?: string[] }
  >();
  const runtime = herdrRuntime();
  if (!runtime) throw new Error(OUTSIDE_HERDR);
  // The app runtime loads only inside the Herdr app, so the TUI path never imports it.
  const app = runtime === "app" ? await import("./hc.ts") : undefined;
  const print = (result: unknown) => {
    if (!interrupted)
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  };
  if (options.next) {
    if (options.collect || options.name)
      throw new Error(
        "--next takes the agent names; drop --name and --collect"
      );
    // Nothing is owned while watching: a stopped --next leaves every worker open.
    const nextOptions = { ...options, names: options.next };
    print(app ? await app.nextApp(nextOptions) : await next(nextOptions));
    return;
  }
  if (!options.name) throw new Error("--name is required unless --next is set");
  const own = app ? app.closeAppOnSignal() : closeOnSignal();
  if (options.collect) {
    const result = app
      ? await app.collectApp(options, process.env, undefined, undefined, own)
      : await collect(options, process.env, spawnHerdr, own);
    own(undefined);
    print(result);
    return;
  }
  if (!options.role)
    throw new Error("--role is required unless --collect is set");
  if (options.kind && options.kind !== "claude" && options.kind !== "codex") {
    throw new Error("--kind must be claude or codex");
  }
  if (options.direction !== "right" && options.direction !== "down") {
    throw new Error("--direction must be right or down");
  }
  if (options.placement !== "tab" && options.placement !== "split") {
    throw new Error("--placement must be tab or split");
  }
  const result = app
    ? await app.dispatchApp(options, process.env, undefined, undefined, own)
    : await dispatch(options, process.env, spawnHerdr, turnEvidence, own);
  own(undefined);
  print(result);
}

if (import.meta.main) {
  main().catch((error) => {
    if (interrupted) return;
    process.stderr.write(
      `${error instanceof Error ? error.message : String(error)}\n`
    );
    process.exit(1);
  });
}
