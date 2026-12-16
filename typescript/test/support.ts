import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { vi } from "vitest";
import { handle } from "../src/hooks.js";

const TOKEN = "write-token-secret";
const HEALTH = {
  status: "ok",
  service: "sovara-exec-server",
  compatibility: { component: "exec-server", contracts: { "runner-api": [6] } },
};

/** A fake exec server answering the runner-api 6 routes the hooks use. */
export function fakeServer(lessonText: string | null = "Run the tests first.") {
  const requests: Array<{ path: string; body: Record<string, any> }> = [];
  const state = { lessons: lessonText, lostTurns: 0, down: false, traces: 0 };
  const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    if (state.down) throw new TypeError("fetch failed");
    const path = new URL(String(input)).pathname;
    if (path === "/exec/health") return Response.json(HEALTH);
    const body = JSON.parse(String(init?.body ?? "{}"));
    for (const key of ["call", "outcome", "execution"]) {
      if (body[key]?.storage === "inline") body[key] = body[key].value;
    }
    requests.push({ path, body });
    const recording = () => {
      state.traces += 1;
      return {
        trace_id: `trace-${state.traces}`, recording_id: `rec-${state.traces}`, project_id: "project-1",
        appended: false, trace_write_token: TOKEN,
      };
    };
    if (path === "/exec/traces") return Response.json(recording());
    if (path.endsWith("/subtraces")) {
      const { project_id: _, ...child } = recording();
      return Response.json(child);
    }
    if (path.endsWith("/turns")) {
      if (state.lostTurns > 0) {
        state.lostTurns -= 1;
        return Response.json({ error: "recording_inactive", message: "Not active." }, { status: 409 });
      }
      const trace = /^\/exec\/traces\/trace-(\d+)\//.exec(path)?.[1] ?? "1";
      return Response.json({ turn_id: `turn-${requests.length}`, recording_id: `rec-${trace}` });
    }
    if (path.endsWith("/lesson-retrievals")) {
      const context = state.lessons ? { text: state.lessons, retrieval_id: "r1" } : null;
      return Response.json({ ok: true, lesson_context: context });
    }
    if (path.endsWith("/steps/record")) return Response.json({ ok: true, step_uuid: body.step_uuid });
    return Response.json({ ok: true });
  }) as unknown as typeof globalThis.fetch;
  /** Requests to the trace, with the trace prefix dropped. */
  const paths = () => requests.map((r) => r.path.replace(/^\/exec\/traces\/trace-\d+/, "") || r.path);
  /** Recorded steps of one trace, as [kind, name or model, status]. */
  const steps = (trace = "trace-1") => requests
    .filter((r) => r.path.startsWith(`/exec/traces/${trace}/`) && r.path.endsWith("/steps/record"))
    .map((r) => r.body);
  return { fetch, requests, paths, steps, state };
}

export const FIXTURES = join(import.meta.dirname, "fixtures", "copilot-1.0.128");

type Hook = { name: string; payload: Record<string, any>; line: number };

/**
 * The hooks of a recorded Copilot run, in order, from the transcript's hook.start events. Copilot
 * passes a subagent's hooks its agentId and parentAgentId, which the transcript's copy of the
 * input leaves out for some events, so they are added back.
 */
export function hooksOf(lines: string[], transcript: string, parent: string): Hook[] {
  const hooks: Hook[] = [];
  lines.forEach((line, index) => {
    const event = JSON.parse(line);
    if (event.type !== "hook.start") return;
    const payload = { ...event.data.input, cwd: "/work/my-repo" };
    if (event.agentId) Object.assign(payload, { sessionId: event.agentId, agentId: event.agentId, parentAgentId: parent });
    if (payload.transcriptPath) payload.transcriptPath = transcript;
    hooks.push({ name: event.data.hookType, payload, line: index });
  });
  return hooks;
}

/**
 * Replay a recorded run: before each hook, the transcript holds what Copilot had written by then.
 * transform may change the transcript lines (e.g. to an unknown format).
 */
export async function replay(
  run: "tool" | "subagent",
  dir: string,
  fetch: typeof globalThis.fetch,
  transform: (line: string) => string = (line) => line,
) {
  const lines = readFileSync(join(FIXTURES, `${run}.events.jsonl`), "utf8").trimEnd().split("\n");
  const sessionId = JSON.parse(lines[0]!).data.sessionId as string;
  const transcript = join(dir, ".copilot", "session-state", sessionId, "events.jsonl");
  const { mkdirSync } = await import("node:fs");
  mkdirSync(join(transcript, ".."), { recursive: true });
  writeFileSync(transcript, "");
  const outputs: Record<string, string | null> = {};
  let written = 0;
  for (const hook of hooksOf(lines, transcript, sessionId)) {
    appendFileSync(transcript, lines.slice(written, hook.line + 1).map((line) => `${transform(line)}\n`).join(""));
    written = hook.line + 1;
    const key = hook.payload.agentId && hook.name !== "subagentStart" && hook.name !== "subagentStop" ? `sub:${hook.name}` : hook.name;
    outputs[key] = await handle(hook.name, hook.payload, { fetch });
  }
  return { sessionId, transcript, outputs };
}
