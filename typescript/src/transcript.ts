/**
 * Read model calls and tool results from a Copilot session's transcript.
 *
 * Copilot writes each session's events to `session-state/<session ID>/events.jsonl`, one JSON
 * object per line, a subagent's events marked with its `agentId`. Hooks don't carry the model,
 * the reply or token usage, so they come from here. The format is Copilot's own and not a public
 * API: anything unexpected is skipped, so a changed format loses only the model and usage, never
 * the session's recording. Checked against Copilot CLI 1.0.128 (test/fixtures).
 */
import { closeSync, fstatSync, openSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { JsonValue, Usage } from "@sovara/sdk";

export type ToolRequest = { call_id: string | null; name: string; arguments: JsonValue };

/** One model request and its reply. */
export type ModelCall = {
  kind: "call";
  id: string | null;
  model: string | null;
  text: string;
  tool_requests: ToolRequest[];
  usage: Usage | null;
  latency_seconds: number | null;
};

/** The result of a tool call, as the model saw it. */
export type ToolResult = { kind: "result"; call_id: string; output: string; is_error: boolean };

export type Entry = ModelCall | ToolResult;

/** Tool output kept in a model call's input; the tool's own step keeps all of it. */
const RESULT_CHARS = 4_000;

/** The transcript Copilot keeps for a session, under COPILOT_HOME when it is set. */
export function transcriptPath(sessionId: string): string {
  const home = process.env.COPILOT_HOME?.trim() || join(homedir(), ".copilot");
  return join(home, "session-state", sessionId, "events.jsonl");
}

/** The transcript's size, where events after now start; fallback when it can't be read. */
export function transcriptSize(path: string, fallback: number): number {
  try {
    return statSync(path).size;
  } catch {
    return fallback;
  }
}

const record = (value: unknown): Record<string, any> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, any>) : null;

const count = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);

function usageOf(raw: Record<string, any>): { usage: Usage; seconds: number | null } {
  const duration = count(raw.duration);
  return {
    usage: {
      input_tokens: count(raw.inputTokens),
      output_tokens: count(raw.outputTokens),
      cache_read_tokens: count(raw.cacheReadTokens),
      cache_write_tokens: count(raw.cacheWriteTokens),
    },
    seconds: duration === null ? null : duration / 1000,
  };
}

function toolRequests(value: unknown): ToolRequest[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    const request = record(item);
    if (!request || typeof request.name !== "string") return [];
    return [{
      call_id: typeof request.toolCallId === "string" ? request.toolCallId : null,
      name: request.name,
      arguments: clipArguments(request.arguments ?? null),
    }];
  });
}

/**
 * Large arguments, such as a file written whole, show clipped: the turn's conversation carries
 * them into every later model call, and the tool step records them in full.
 */
function clipArguments(value: unknown): JsonValue {
  const text = JSON.stringify(value);
  return text !== undefined && text.length > RESULT_CHARS ? `${text.slice(0, RESULT_CHARS)}…` : value as JsonValue;
}

function resultText(result: unknown): string {
  const value = record(result);
  const content = value ? value.content ?? value.textResultForLlm : result;
  const text = typeof content === "string" ? content : JSON.stringify(content ?? null);
  return text.length > RESULT_CHARS ? `${text.slice(0, RESULT_CHARS)}…` : text;
}

/**
 * Identifies a hook run in the transcript: Copilot writes a `hook.start` event, with the hook's
 * input, before it runs the hook, so once it is in the file, everything before it is too.
 */
export const hookMark = (name: string, timestamp: unknown) => `${name}:${String(timestamp)}`;

/**
 * The agent's model calls and tool results in the transcript's complete lines after offset, in
 * order, the offset after the last complete line and the hook runs it records (hookMark()).
 * agentId selects a subagent's events; null selects the main agent's. An unreadable transcript
 * yields nothing and keeps the offset.
 */
export function readEntries(
  path: string, offset: number, agentId: string | null,
): { entries: Entry[]; end: number; hooks: Set<string> } {
  let data: Buffer;
  try {
    const fd = openSync(path, "r");
    try {
      data = Buffer.alloc(Math.max(fstatSync(fd).size - offset, 0));
      readSync(fd, data, 0, data.length, offset);
    } finally {
      closeSync(fd);
    }
  } catch {
    return { entries: [], end: offset, hooks: new Set() };
  }
  // A line still being written is read next time.
  const complete = data.subarray(0, data.lastIndexOf(0x0a) + 1);
  const entries: Entry[] = [];
  const hooks = new Set<string>();
  const usages = new Map<string, { usage: Usage; seconds: number | null }>();
  for (const line of complete.toString("utf8").split("\n")) {
    let event: Record<string, any> | null;
    try {
      event = record(JSON.parse(line));
    } catch {
      continue;
    }
    if (!event || (event.agentId ?? null) !== agentId) continue;
    const data = record(event.data);
    if (!data) continue;
    if (event.type === "session.usage_record") {
      const usage = record(data.usage);
      const id = record(usage?.accounting)?.usageId;
      if (usage && typeof id === "string") usages.set(id, usageOf(usage));
    } else if (event.type === "assistant.message") {
      const apiCallId = typeof data.apiCallId === "string" ? data.apiCallId : null;
      const measured = apiCallId ? usages.get(apiCallId) : undefined;
      entries.push({
        kind: "call",
        // Copilot's ID for the message; the provider's apiCallId isn't unique with every provider.
        id: typeof data.messageId === "string" ? data.messageId : apiCallId,
        model: typeof data.model === "string" && data.model ? data.model : null,
        text: typeof data.content === "string" ? data.content : "",
        tool_requests: toolRequests(data.toolRequests),
        usage: measured?.usage ?? null,
        latency_seconds: measured?.seconds ?? null,
      });
    } else if (event.type === "hook.start") {
      hooks.add(hookMark(String(data.hookType), record(data.input)?.timestamp));
    } else if (event.type === "tool.execution_complete" && typeof data.toolCallId === "string") {
      entries.push({ kind: "result", call_id: data.toolCallId, output: resultText(data.result), is_error: data.success === false });
    }
  }
  return { entries, end: offset + complete.length, hooks };
}
