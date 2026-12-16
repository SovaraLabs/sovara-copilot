/**
 * State shared by the hook processes of one GitHub Copilot session.
 *
 * Copilot runs a new process for every hook, so each agent keeps a JSON file: the main agent one
 * named after the session ID, and each subagent one named after its agent ID. A file holds the
 * agent's recording handles, which carry a write token, so it is private (0600), written
 * atomically and never logged. Hooks of one agent can run at the same time (parallel tool calls),
 * so changes go through withLock().
 */
import { closeSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { Message } from "@sovara/sdk";

export type Lessons = { text: string; retrieval_id: string };

export type AgentState = {
  /** Handle of the agent's recording: the session's trace, or a subagent's child trace. */
  session: string;
  /** Handle of the current turn, or null before the first prompt. */
  turn: string | null;
  /** The current turn's prompt. */
  prompt: string | null;
  /** Lessons added to the current prompt; recorded with the turn's first model call. */
  lessons?: Lessons | null;
  /** Bytes of the transcript already read for this agent. */
  offset: number;
  /** Model calls recorded in the current turn. */
  calls?: number;
  /** The current turn's conversation so far, the input of its next model call. */
  conversation?: Message[];
  /** The main session's ID, for a subagent. */
  parent?: string;
  /** Whether the recording was closed; a resumed session reopens it. */
  closed?: boolean;
  /**
   * Set once a hook's own line never appeared in the transcript, such as when the host keeps none
   * or changed its format: later hooks read what is there without waiting.
   */
  no_wait?: boolean;
};

export type SessionState = AgentState & {
  /** The Sovara project the session records to. */
  project: string;
  /** Where the project came from, e.g. ".github/sovara.json" or "a switch in this session". */
  project_source: string;
  /** Prompts in this session, and how many of them got lessons; the plugin's commands aside. */
  prompts?: number;
  prompts_with_lessons?: number;
  /** Projects whose trace input this session has set; switching back to one keeps it. */
  input_projects: string[];
  /** A project use-project chose; the session switches to it at the next prompt. */
  pending_project?: string | null;
  /** The folder Copilot started in. */
  project_dir?: string;
  /** The session's transcript (events.jsonl). */
  transcript?: string;
};

/** Shown when a session has no state, e.g. Sovara was off or not signed in when it started. */
export const NO_SESSION = "Sovara is not recording this Copilot session, so no lessons are available.";

/** A session whose sessionEnd never ran (a crash) is forgotten after this long. */
const STALE_AFTER_MS = 7 * 24 * 3600 * 1000;
const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;
/** A lock older than this was left by a hook that died; Copilot ends hooks within 30 s. */
const LOCK_STALE_MS = 60_000;
const LOCK_WAIT_MS = 10_000;

/** The state directory, `~/.sovara/copilot`, shared by hooks and the commands the agent runs. */
export function stateDir(): string {
  return join(homedir(), ".sovara", "copilot");
}

function statePath(id: string, suffix = ".json"): string {
  if (!SAFE_ID.test(id)) throw new Error("Unsupported Copilot session ID.");
  return join(stateDir(), `${id}${suffix}`);
}

function read<T>(id: string): T | null {
  try {
    const state = JSON.parse(readFileSync(statePath(id), "utf8"));
    return state && typeof state === "object" ? (state as T) : null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** The main session's state, or null when it has none. */
export function load(sessionId: string): SessionState | null {
  const state = read<SessionState>(sessionId);
  return state && "project" in state ? state : null;
}

/** A subagent's state, or null when it has none. */
export function loadAgent(agentId: string): AgentState | null {
  const state = read<AgentState>(agentId);
  return state && state.parent ? state : null;
}

export function save<T extends AgentState>(id: string, state: T): void {
  const path = statePath(id);
  mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
  const tmp = join(stateDir(), `.tmp-${randomUUID()}`);
  try {
    writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
    renameSync(tmp, path);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

export function remove(id: string): void {
  rmSync(statePath(id), { force: true });
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Run fn while holding the agent's lock, so hooks of one agent read and write its state one at a
 * time. A lock left by a hook that died is taken over; after LOCK_WAIT_MS, fn runs anyway rather
 * than lose the event.
 */
export async function withLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
  const path = statePath(id, ".lock");
  mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + LOCK_WAIT_MS;
  let held = false;
  while (!held && Date.now() < deadline) {
    try {
      closeSync(openSync(path, "wx", 0o600));
      held = true;
    } catch {
      try {
        if (Date.now() - statSync(path).mtimeMs > LOCK_STALE_MS) rmSync(path, { force: true });
      } catch {
        // Released meanwhile.
      }
      if (!held) await sleep(25);
    }
  }
  try {
    return await fn();
  } finally {
    if (held) rmSync(path, { force: true });
  }
}

/** Delete state files of sessions that ended without sessionEnd. */
export function prune(): void {
  const cutoff = Date.now() - STALE_AFTER_MS;
  let names: string[];
  try {
    names = readdirSync(stateDir());
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.endsWith(".json") && !name.endsWith(".lock")) continue;
    try {
      const path = join(stateDir(), name);
      if (statSync(path).mtimeMs < cutoff) rmSync(path, { force: true });
    } catch {
      continue;
    }
  }
}
