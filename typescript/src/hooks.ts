/**
 * Record a GitHub Copilot session in Sovara from its hook events.
 *
 * Copilot runs `sovara-copilot hook <event>` as a new process for each hook, so each agent's
 * recording is shared through a handle (`openRecording`) kept in its state file. The session is
 * one trace; each subagent is a child trace of the turn that started it. Model calls come from
 * the session transcript (transcript.ts) and are recorded, in order, before the tool call that
 * follows them and when the agent stops. A hook never blocks Copilot: failures are swallowed, and
 * recording requests run inside withShortRetries(), which gives each up after 5 s. Lesson
 * retrieval asks the organization's helper model and gets longer.
 */
import {
  closeRecording,
  exportRecording,
  getTraceId,
  openRecording,
  RecordingError,
  recordStep,
  resumeRecording,
  retrieveLessons,
  SovaraClient,
  SovaraConfigError,
  startTurn,
  type Call,
  type Execution,
  type JsonObject,
  type Message,
  type Outcome,
} from "@sovara/sdk";
import { flushRecordings, jsonValue, withShortRetries } from "@sovara/sdk/integration";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { cwdOf, projectChoice } from "./project.js";
import {
  load,
  loadAgent,
  NO_SESSION,
  prune,
  remove,
  save,
  withLock,
  type AgentState,
  type Lessons,
  type SessionState,
} from "./state.js";
import { hookMark, readEntries, transcriptPath, transcriptSize, type ModelCall } from "./transcript.js";

export type HookEvent = { sessionId?: string; agentId?: string; parentAgentId?: string; [field: string]: unknown };
type Options = { fetch?: typeof globalThis.fetch };
type SessionEvent = HookEvent & { sessionId: string };
type Handler = (event: SessionEvent, options: Options) => Promise<string | null>;

/**
 * Lesson retrieval, retries included, ends this long after the hook starts, which leaves room in
 * the 30 s the plugin gives userPromptSubmitted (com.github.copilot/hooks/hooks.json).
 */
export const LESSONS_TIMEOUT_MS = 15_000;
/** How long a hook waits, before exiting, for reports the SDK sends in the background. */
const FLUSH_MS = 5_000;
const SOURCE = "copilot";
/**
 * Copilot writes the transcript in the background, so a hook may run before the events that led
 * to it are in the file. It waits this long for its own hook.start event, then reads what is there.
 */
const TRANSCRIPT_WAIT_MS = 3_000;

/**
 * Added to the context at session start, so the agent relies on the lessons the hooks add
 * instead of searching for them.
 */
const sessionContext = (project: string) =>
  `Sovara project: ${project}. Sovara adds the lessons that apply to each prompt to the context `
  + "automatically. To look up lessons for a different question during the task, run "
  + '`sovara-copilot find-lessons "<question>"` once instead of searching with the sovara CLI.';
export const SWITCHED = "a switch in this session";
export const NO_SESSION_ID = "Copilot did not pass the session ID (COPILOT_AGENT_SESSION_ID); update Copilot.";
export const NO_LESSONS = "No Sovara lessons apply to this question.";
/** This plugin's informational skills; /sovara:propose-lesson and /sovara:fix-issue are real tasks. */
const INFO_COMMANDS = new Set(["status", "projects", "use-project", "find-lessons"].map((name) => `/sovara:${name}`));

/** Whether the prompt runs one of this plugin's informational skills. */
export function infoCommand(prompt: string): boolean {
  return INFO_COMMANDS.has(prompt.trim().split(/\s+/, 1)[0] ?? "");
}

/** Lesson retrieval did not finish in time. */
export class LessonsTimeout extends Error {
  override name = "LessonsTimeout";
}

/** Errors meaning the recording no longer exists; an unknown write token is a 403 SovaraConfigError. */
const LOST_RECORDING = new Set(["recording_inactive", "not_found"]);

function textMessage(role: "user" | "assistant", text: string): Message {
  return { role, content: [{ type: "text", text }] };
}

const context = (additionalContext: string) => JSON.stringify({ additionalContext });

/** A step ID derived from Copilot's ID for the call, so a repeated report records it once. */
function stepUuid(...parts: string[]): string {
  const hex = createHash("sha256").update(parts.join("\0")).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** Open a recording of the session's trace; the same session always gets the same trace. */
export function open(project: string, sessionId: string, options: Options): Promise<string> {
  return withShortRetries(() => openRecording({
    projectName: project,
    name: "Copilot session",
    traceId: `copilot:${sessionId}`,
    fetch: options.fetch,
  }));
}

/** Open the session's recording and save its state; the project is kept for the session. */
async function newState(event: SessionEvent, options: Options): Promise<SessionState> {
  const [project, source] = projectChoice(event);
  const state: SessionState = {
    session: await open(project, event.sessionId, options),
    project,
    project_source: source,
    turn: null,
    prompt: null,
    offset: 0,
    input_projects: [],
    project_dir: process.env.COPILOT_PROJECT_DIR?.trim() || cwdOf(event),
  };
  save(event.sessionId, state);
  return state;
}

/** The state of the session's open recording, opening or reopening it as needed. */
async function active(event: SessionEvent, options: Options): Promise<SessionState> {
  const state = load(event.sessionId);
  if (!state) return newState(event, options);
  if (!state.closed) return state;
  const reopened = { ...state, session: await open(state.project, event.sessionId, options), turn: null, closed: false };
  save(event.sessionId, reopened);
  return reopened;
}

/**
 * Move the session to the project use-project chose, at the start of a turn. The project is part
 * of the trace's identity, so the session continues in a trace there; the current recording is
 * closed. A project the server refuses is dropped with a note for the agent; a failure that may
 * pass leaves the switch for the next prompt.
 */
async function switchProject(
  event: SessionEvent, state: SessionState, options: Options,
): Promise<[SessionState, string | null]> {
  const project = state.pending_project!;
  let session: string;
  try {
    session = await open(project, event.sessionId, options);
  } catch (error) {
    if (error instanceof SovaraConfigError) {
      const kept = { ...state, pending_project: null };
      save(event.sessionId, kept);
      return [kept, `Sovara couldn't switch this session to the project ${project}: the server refused `
        + `it (check the name and your access). The session still records to ${state.project}.`];
    }
    if (error instanceof RecordingError) return [state, null];
    throw error;
  }
  try {
    await withShortRetries(() => closeRecording(state.session, { fetch: options.fetch }));
  } catch {
    // The old recording expires on its own.
  }
  const switched = {
    ...state, session, project, project_source: SWITCHED, pending_project: null, turn: null, lessons: null,
  };
  save(event.sessionId, switched);
  return [switched, null];
}

/**
 * Set the trace input or output in the resumed recording; a failure only leaves it unset. The
 * SDK's integration module has no helper for it, so this uses SovaraClient.log() with the
 * signed-in credential.
 */
async function logTraceIo(project: string, field: "traceInput" | "traceOutput", text: string, options: Options) {
  const traceId = getTraceId();
  if (!traceId) return;
  try {
    await new SovaraClient({ projectName: project, fetch: options.fetch }).log({ traceId, [field]: text });
  } catch (error) {
    const type = error instanceof Error ? error.name : typeof error;
    console.error(`[sovara] Failed to send the trace ${field} error_type=${type}`);
  }
}

/**
 * The lessons for a question, retrieved in the handle's recording. The SDK retries a timed-out
 * retrieval, so this waits only until deadline (epoch ms); the process exits soon after.
 */
async function retrieve(handle: string, question: string, options: Options, deadline: number) {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new LessonsTimeout()), deadline - Date.now());
  });
  try {
    return await Promise.race([
      resumeRecording(handle, () => retrieveLessons(question), { fetch: options.fetch }),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Lessons for the prompt, or null when none apply, retrieval fails or it runs out of time. */
async function lessonsFor(handle: string, prompt: string, options: Options, deadline: number): Promise<Lessons | null> {
  try {
    const found = await retrieve(handle, prompt, options, deadline);
    return found ? { text: found.text, retrieval_id: found.retrieval_id } : null;
  } catch (error) {
    const expected = error instanceof RecordingError || error instanceof SovaraConfigError || error instanceof LessonsTimeout;
    if (!expected) throw error;
    return null;
  }
}

/** Open the session's recording at start, resume and clear, with context naming its project. */
async function sessionStart(event: SessionEvent, options: Options) {
  prune();
  const state = await withLock(event.sessionId, () => active(event, options));
  return context(sessionContext(state.project));
}

function beginTurn(handle: string, prompt: string, onFirst: (() => Promise<void>) | null, options: Options) {
  return withShortRetries(() => resumeRecording(handle, async () => {
    await startTurn(prompt);
    if (onFirst) await onFirst();
    return exportRecording();
  }, { fetch: options.fetch }));
}

/** Start a turn in the agent's recording, reopening a recording the exec server lost. */
async function startAgentTurn(
  handle: string, prompt: string, onFirst: (() => Promise<void>) | null, reopen: () => Promise<string>, options: Options,
): Promise<[string, string | null]> {
  try {
    return [handle, await beginTurn(handle, prompt, onFirst, options)];
  } catch (error) {
    // Only a recording the exec server lost (e.g. after a restart) is reopened; a passing
    // failure must not open a second recording of the session.
    const lost = (error instanceof SovaraConfigError && error.status === 403)
      || (error instanceof RecordingError && LOST_RECORDING.has(error.code));
    if (!lost) throw error;
    const reopened = await reopen();
    return [reopened, await beginTurn(reopened, prompt, onFirst, options)];
  }
}

/** Start a turn for the prompt and resolve to the lessons that match it as extra context. */
async function userPromptSubmitted(event: SessionEvent, options: Options) {
  if (event.parentAgentId) return subagentPrompt(event, options);
  const deadline = Date.now() + LESSONS_TIMEOUT_MS;
  const saved = await withLock(event.sessionId, async () => {
    // sessionStart may not have opened the recording; the trace key is stable, so open it now.
    let state = await active(event, options);
    let note: string | null = null;
    if (state.pending_project) [state, note] = await switchProject(event, state, options);
    const prompt = String(event.prompt ?? "");
    // The plugin's informational skills are recorded but get no lessons and don't count. One
    // sets the trace input only until the first real prompt replaces it.
    const ownCommand = infoCommand(prompt);
    const first = !state.input_projects.includes(state.project);
    const project = state.project;
    const [session, turn] = await startAgentTurn(
      state.session, prompt, first ? () => logTraceIo(project, "traceInput", prompt, options) : null,
      () => open(project, event.sessionId, options), options,
    );
    // A transcript written before this turn belongs to earlier turns.
    const transcript = String(state.transcript ?? transcriptPath(event.sessionId));
    const next: SessionState = {
      ...state,
      session,
      turn,
      prompt,
      lessons: null,
      calls: 0,
      conversation: [textMessage("user", prompt)],
      transcript,
      offset: transcriptSize(transcript, state.offset),
      prompts: (state.prompts ?? 0) + (ownCommand ? 0 : 1),
    };
    if (first && !ownCommand) next.input_projects = [...next.input_projects, project];
    save(event.sessionId, next);
    return { state: next, note, ownCommand };
  });
  const { state, note, ownCommand } = saved;
  const lessons = state.prompt && !ownCommand
    ? await lessonsFor(state.turn ?? state.session, state.prompt, options, deadline)
    : null;
  if (!lessons) return note ? context(note) : null;
  // Kept until the turn's first model call is recorded, as part of its input.
  await withLock(event.sessionId, async () => {
    const current = load(event.sessionId);
    if (current) {
      save(event.sessionId, {
        ...current, lessons, prompts_with_lessons: (current.prompts_with_lessons ?? 0) + 1,
      });
    }
  });
  return context(note ? `${note}\n\n${lessons.text}` : lessons.text);
}

/** A subagent's prompt: a turn in its child trace, with the lessons that match it. */
async function subagentPrompt(event: SessionEvent, options: Options) {
  const deadline = Date.now() + LESSONS_TIMEOUT_MS;
  const id = event.sessionId;
  const state = await withLock(id, async () => {
    const agent = loadAgent(id) ?? await openSubagent(id, String(event.parentAgentId), options);
    if (!agent) return null;
    const prompt = String(event.prompt ?? "");
    // A child trace the exec server lost can't be reopened: its parent's turn has moved on.
    const [session, turn] = await startAgentTurn(agent.session, prompt, null, async () => agent.session, options);
    const next: AgentState = {
      ...agent, session, turn, prompt, lessons: null, calls: 0, conversation: [textMessage("user", prompt)],
    };
    save(id, next);
    return next;
  });
  if (!state?.prompt) return null;
  const lessons = await lessonsFor(state.turn ?? state.session, state.prompt, options, deadline);
  if (!lessons) return null;
  await withLock(id, async () => {
    const current = loadAgent(id);
    if (current) save(id, { ...current, lessons });
  });
  return context(lessons.text);
}

/** Open a subagent's child trace under the session's current turn; null without a session. */
async function openSubagent(agentId: string, parentId: string, options: Options): Promise<AgentState | null> {
  const parent = load(parentId);
  if (!parent) return null;
  const session = await withShortRetries(() => openRecording({ parent: parent.turn ?? parent.session, name: "Copilot subagent", fetch: options.fetch }));
  // The subagent's events start after what the main agent has read, in the same transcript.
  const agent: AgentState = {
    session, turn: null, prompt: null, offset: parent.offset, parent: parentId,
    ...(parent.no_wait ? { no_wait: true } : {}),
  };
  save(agentId, agent);
  return agent;
}

/**
 * Open a subagent's child trace. The model call that started it is recorded first, so the steps
 * stay in order.
 */
async function subagentStart(event: SessionEvent, options: Options) {
  const id = String(event.agentId ?? "");
  if (!id) return null;
  await withLock(event.sessionId, async () => {
    const parent = load(event.sessionId);
    if (parent) await recordCalls(event.sessionId, parent, options, null, { ...event, hook: "subagentStart" });
  });
  await withLock(id, async () => {
    if (!loadAgent(id)) await openSubagent(id, event.sessionId, options);
  });
  return null;
}

/** Close a subagent's child trace once it has answered. */
async function subagentStop(event: SessionEvent, options: Options) {
  const id = String(event.agentId ?? "");
  if (!id) return null;
  await withLock(id, async () => {
    const agent = loadAgent(id);
    if (!agent) return;
    await recordCalls(id, agent, options, id);
    remove(id);
    await withShortRetries(() => closeRecording(agent.session, { fetch: options.fetch }));
  });
  return null;
}

/** The conversation after a model call: its reply, with any tool calls it asked for. */
function reply(call: ModelCall): Message {
  return {
    role: "assistant",
    content: [
      ...(call.text ? [{ type: "text" as const, text: call.text }] : []),
      ...call.tool_requests.map((request) => ({
        type: "tool_call" as const,
        call_id: request.call_id,
        name: request.name,
        arguments: jsonValue(request.arguments),
      })),
    ],
  };
}

/** Record a step in the agent's current turn. */
async function record(agent: AgentState, call: Call, outcome: Outcome, options: Options, extra: {
  execution?: Execution; latencySeconds?: number; stepUuid?: string; traceOutput?: [string, string];
} = {}) {
  await withShortRetries(() => resumeRecording(agent.turn ?? agent.session, async () => {
    await recordStep(call, outcome, { execution: extra.execution, latencySeconds: extra.latencySeconds, stepUuid: extra.stepUuid });
    if (extra.traceOutput) await logTraceIo(extra.traceOutput[0], "traceOutput", extra.traceOutput[1], options);
  }, { fetch: options.fetch }));
}

/** How much of a turn's conversation each model step carries in full, newest messages first. */
const CONVERSATION_CHARS = 64_000;
/** How much of each part of an older message the conversation keeps. */
const OLDER_PART_CHARS = 200;
/** How many shortened older messages the conversation keeps after the prompt. */
const OLDER_MESSAGES = 100;
const OMITTED = "Earlier messages of this turn are omitted.";

const shorten = (text: string) => (text.length > OLDER_PART_CHARS ? `${text.slice(0, OLDER_PART_CHARS)}…` : text);
/** A value as shortened text; text, such as an already shortened value, is not encoded again. */
const shortText = (value: unknown) => shorten(typeof value === "string" ? value : JSON.stringify(value ?? null));

function shortened(message: Message): Message {
  return {
    ...message,
    content: message.content.map((part) => {
      if (part.type === "text") return { ...part, text: shorten(part.text) };
      if (part.type === "tool_result") return { ...part, output: shortText(part.output) };
      if (part.type === "tool_call") return { ...part, arguments: shortText(part.arguments) };
      return part;
    }),
  } as Message;
}

/**
 * The conversation bounded in size, so a long turn costs each model step, and the state file, at
 * most about CONVERSATION_CHARS plus OLDER_MESSAGES short messages: the newest messages within
 * CONVERSATION_CHARS stay whole, the OLDER_MESSAGES before them are shortened, and the rest,
 * except the prompt, are replaced by one note. The earlier calls' model steps and the tool steps
 * keep them in full.
 */
function bounded(conversation: Message[]): Message[] {
  const isNote = (message: Message) => message.role === "system" && message.content[0]?.type === "text" && message.content[0].text === OMITTED;
  const noted = conversation.some(isNote);
  const messages = noted ? conversation.filter((message) => !isNote(message)) : conversation;
  let budget = CONVERSATION_CHARS;
  let whole = messages.length;
  while (whole > 0) {
    const size = JSON.stringify(messages[whole - 1]).length;
    if (size > budget) break;
    budget -= size;
    whole--;
  }
  if (whole === 0) return conversation;
  const older = messages.slice(1, whole);
  const omitted = older.length > OLDER_MESSAGES || noted;
  return [
    shortened(messages[0]!),
    ...(omitted ? [{ role: "system", content: [{ type: "text", text: OMITTED }] } as Message] : []),
    ...older.slice(-OLDER_MESSAGES).map(shortened),
    ...messages.slice(whole),
  ];
}

/** The model step of one model call; the turn's first carries the lessons added to its prompt. */
function modelStep(agent: AgentState, model: string | null, messages: Message[]): { call: Call; execution?: Execution } {
  const call: Call = {
    kind: "llm",
    provider: null,
    model,
    input: { format: "conversation", messages },
    metadata: { source: SOURCE },
  };
  const lessons = agent.lessons;
  // Copilot added the lessons to the prompt. Reporting them as a user message after it, as the
  // SDK expects, ties the retrieval to this step.
  const execution = lessons && !agent.calls
    ? { input: { format: "conversation" as const, messages: [...messages, textMessage("user", lessons.text)] }, injected_retrieval_id: lessons.retrieval_id }
    : undefined;
  return { call, execution };
}

/**
 * Record the agent's model calls written to the transcript since it was last read, and save the
 * agent's state. id is the agent's state file; agentId selects its transcript events (null for the
 * main agent).
 */
async function recordCalls(
  id: string, agent: AgentState, options: Options, agentId: string | null, until?: HookEvent & { hook: string },
): Promise<AgentState> {
  const transcript = (agent as SessionState).transcript
    ?? (agent.parent ? load(agent.parent)?.transcript : undefined)
    ?? transcriptPath(agent.parent ?? id);
  const { entries, end, missed } = await readUntil(
    transcript, agent.offset, agentId, agent.no_wait ? undefined : until,
  );
  let state: AgentState = {
    ...agent, conversation: bounded(agent.conversation ?? []), ...(missed ? { no_wait: true } : {}),
  };
  for (const entry of entries) {
    if (entry.kind === "result") {
      state.conversation = bounded([...state.conversation!, { role: "tool", content: [{ type: "tool_result", call_id: entry.call_id, output: entry.output, is_error: entry.is_error }] }]);
      continue;
    }
    const { call, execution } = modelStep(state, entry.model, state.conversation!);
    const outcome: Outcome = {
      status: "success",
      output: { message: reply(entry), usage: entry.usage },
    };
    await record(state, call, outcome, options, {
      execution,
      latencySeconds: entry.latency_seconds ?? undefined,
      stepUuid: entry.id ? stepUuid(id, entry.id) : undefined,
    });
    state = { ...state, calls: (state.calls ?? 0) + 1, lessons: null, conversation: bounded([...state.conversation!, reply(entry)]) };
  }
  state.offset = end;
  save(id, state);
  return state;
}

/**
 * Read the agent's new entries once the hook that is running is in the transcript, or in time.
 * Without a transcript or a timestamp to look for, it reads at once; ``missed`` says the wait
 * ran out, so the session stops waiting.
 */
async function readUntil(path: string, offset: number, agentId: string | null, until?: HookEvent & { hook: string }) {
  const deadline = Date.now() + TRANSCRIPT_WAIT_MS;
  const waits = until !== undefined && until.timestamp !== undefined && until.timestamp !== null && existsSync(path);
  const mark = waits ? hookMark(until.hook, until.timestamp) : null;
  for (;;) {
    const read = readEntries(path, offset, agentId);
    if (!mark || read.hooks.has(mark)) return { ...read, missed: false };
    if (Date.now() >= deadline) return { ...read, missed: true };
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** The state file and transcript filter of the agent that sent an event. */
function agentOf(event: SessionEvent): { id: string; agentId: string | null; state: AgentState | null } {
  if (event.parentAgentId) return { id: event.sessionId, agentId: event.sessionId, state: loadAgent(event.sessionId) };
  return { id: event.sessionId, agentId: null, state: load(event.sessionId) };
}

function toolCall(event: HookEvent): Call {
  const args = jsonValue(event.toolArgs);
  return {
    kind: "tool",
    name: String(event.toolName ?? "tool"),
    arguments: (args && typeof args === "object" && !Array.isArray(args) ? args : { input: args }) as JsonObject,
    call_id: String(event.toolCallId ?? "").trim() || null,
    metadata: { source: SOURCE },
  };
}

/**
 * Record the model calls that led to a tool call, then the tool call. Only reading the model
 * calls needs the agent's lock; the tool step's ID is Copilot's, so parallel tool hooks record
 * their tool steps at once.
 */
async function toolDone(hook: string, event: SessionEvent, outcome: Outcome, options: Options) {
  const { id, agentId } = agentOf(event);
  const state = await withLock(id, async () => {
    const agent = agentOf(event).state;
    return agent ? recordCalls(id, agent, options, agentId, { ...event, hook }) : null;
  });
  if (!state) return null;
  const callId = String(event.toolCallId ?? "");
  await record(state, toolCall(event), outcome, options, { stepUuid: callId ? stepUuid(id, "tool", callId) : undefined });
  return null;
}

function postToolUse(event: SessionEvent, options: Options) {
  const result = event.toolResult as Record<string, unknown> | undefined;
  const failed = result?.resultType === "failure" || result?.resultType === "denied";
  const output = jsonValue(result?.textResultForLlm ?? result ?? null);
  const outcome: Outcome = failed
    ? { status: "error", error: { type: "ToolError", message: typeof output === "string" ? output : "" }, output }
    : { status: "success", output };
  return toolDone("postToolUse", event, outcome, options);
}

function postToolUseFailure(event: SessionEvent, options: Options) {
  const error = event.error as unknown;
  const message = typeof error === "string" ? error : String((error as { message?: unknown } | null)?.message ?? "");
  return toolDone("postToolUseFailure", event, { status: "error", error: { type: "ToolError", message } }, options);
}

/**
 * Record the agent's last model calls when it stops. For the main agent, its final reply becomes
 * the trace output. If the transcript gave no model call for the turn (its format changed), the
 * turn still gets a model step, without the model and usage, so its lessons are recorded.
 */
async function agentStop(event: SessionEvent, options: Options) {
  if (event.stop_hook_active) return null;
  const { id, agentId } = agentOf(event);
  await withLock(id, async () => {
    const agent = agentOf(event).state;
    if (!agent) return;
    if (!agentId && typeof event.transcriptPath === "string" && event.transcriptPath) {
      (agent as SessionState).transcript = event.transcriptPath;
    }
    const state = await recordCalls(id, agent, options, agentId, { ...event, hook: "agentStop" });
    const main = agentId ? null : (state as SessionState);
    const last = [...(state.conversation ?? [])].reverse().find((message) => message.role === "assistant");
    const text = last?.content.find((block) => block.type === "text");
    if (!state.calls && state.prompt) {
      const { call, execution } = modelStep(state, null, state.conversation ?? [textMessage("user", state.prompt)]);
      const outcome: Outcome = { status: "success", output: { message: { role: "assistant", content: [] }, usage: null } };
      await record(state, call, outcome, options, { execution });
      save(id, { ...state, calls: 1, lessons: null });
    } else if (main && text && text.type === "text" && !infoCommand(main.prompt ?? "")) {
      // A skill's output, such as /sovara:status, isn't the session's result.
      await withShortRetries(() => resumeRecording(main.session, () => logTraceIo(main.project, "traceOutput", text.text, options), { fetch: options.fetch }));
    }
  });
  return null;
}

/**
 * Close the session's recording, keeping its state for `copilot --resume`: a resumed session
 * reopens its trace in the same project, and prune() forgets the state after a week.
 */
async function sessionEnd(event: SessionEvent, options: Options) {
  await withLock(event.sessionId, async () => {
    const state = load(event.sessionId);
    if (!state || state.closed) return;
    save(event.sessionId, { ...state, closed: true });
    await withShortRetries(() => closeRecording(state.session, { fetch: options.fetch }));
  });
  return null;
}

const HANDLERS: Record<string, Handler> = {
  sessionStart,
  userPromptSubmitted,
  postToolUse,
  postToolUseFailure,
  subagentStart,
  subagentStop,
  agentStop,
  sessionEnd,
};

/** The hook events the plugin handles. */
export const EVENTS = Object.keys(HANDLERS);

/**
 * Run the handler for one hook event; resolve to the JSON to print for Copilot, or null.
 *
 * Never rejects: a failure is logged by type only and the session continues unrecorded.
 */
export async function handle(name: string, event: HookEvent, options: Options = {}): Promise<string | null> {
  const handler = HANDLERS[name];
  if (!handler || !event.sessionId) return null;
  try {
    const output = await handler(event as SessionEvent, options);
    // The hook process exits right after; let reports queued in the background finish.
    await flushRecordings(FLUSH_MS);
    return output;
  } catch (error) {
    const type = error instanceof Error ? error.name : typeof error;
    console.error(`[sovara] Copilot hook failed event=${name} error_type=${type}`);
    return null;
  }
}

/**
 * Resolve to the lessons for a question, retrieved in the calling session's recording, or reject
 * with LessonsTimeout. Copilot passes the session ID to the commands the agent runs in
 * COPILOT_AGENT_SESSION_ID.
 */
export async function findLessons(question: string, options: Options = {}): Promise<string> {
  const deadline = Date.now() + LESSONS_TIMEOUT_MS;
  const sessionId = process.env.COPILOT_AGENT_SESSION_ID?.trim();
  if (!sessionId) return NO_SESSION_ID;
  const state = load(sessionId);
  if (!state) return NO_SESSION;
  const found = await retrieve(state.turn ?? state.session, question, options, deadline);
  return found ? found.text : NO_LESSONS;
}
