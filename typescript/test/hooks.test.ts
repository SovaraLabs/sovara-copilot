import { mkdtempSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { findLessons, handle, NO_LESSONS } from "../src/hooks.js";
import { load, stateDir } from "../src/state.js";
import { fakeServer, replay } from "./support.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sovara-copilot-"));
  vi.stubEnv("HOME", dir);
  vi.stubEnv("COPILOT_HOME", "");
  vi.stubEnv("SOVARA_SERVER_URL", "http://exec.test");
  vi.stubEnv("SOVARA_PROJECT", "");
  vi.stubEnv("COPILOT_AGENT_SESSION_ID", "");
});

const summary = (body: Record<string, any>) => [
  body.call.kind,
  body.call.kind === "llm" ? body.call.model : body.call.name,
  body.outcome.status,
];

describe("Copilot hooks", () => {
  it("records a session's prompt, lessons, model calls, tool call and trace I/O", async () => {
    const server = fakeServer();
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { outputs, sessionId } = await replay("tool", dir, server.fetch);

    expect(JSON.parse(outputs.sessionStart!).additionalContext).toContain("Sovara project: my-repo.");
    expect(JSON.parse(outputs.userPromptSubmitted!)).toEqual({ additionalContext: "Run the tests first." });
    const steps = server.steps();
    expect(steps.map(summary)).toEqual([
      ["llm", "fake-model", "success"],
      ["tool", "bash", "success"],
      ["llm", "fake-model", "success"],
    ]);
    const [first, tool, last] = steps;
    // The first model call carries the lessons Copilot added to the prompt, and its token usage.
    expect(first!.call.input.messages).toEqual([{ role: "user", content: [{ type: "text", text: "USE_TOOL run echo" }] }]);
    expect(first!.execution.injected_retrieval_id).toBe("r1");
    expect(first!.execution.input.messages.at(-1).content[0].text).toBe("Run the tests first.");
    expect(first!.outcome.output.usage).toMatchObject({ input_tokens: 120, output_tokens: 7 });
    expect(first!.outcome.output.message.content[0]).toMatchObject({ type: "tool_call", name: "bash", call_id: "call_1" });
    expect(tool!.call).toMatchObject({ name: "bash", call_id: "call_1", arguments: { command: "echo probe-tool" } });
    // The next call sees the tool's result and gets no lessons.
    expect(last!.call.input.messages.at(-1).content[0]).toMatchObject({ type: "tool_result", call_id: "call_1" });
    expect(last!.execution).toBeNull();
    expect(last!.outcome.output.message.content).toEqual([{ type: "text", text: "Done: tool ran" }]);
    const logged = server.requests.filter((r) => r.path === "/exec/log-fields").map((r) => r.body.payload);
    expect(logged).toEqual([
      expect.objectContaining({ trace_input: "USE_TOOL run echo" }),
      expect.objectContaining({ trace_output: "Done: tool ran" }),
    ]);
    expect(server.paths().at(-1)).toBe("/complete");
    expect(load(sessionId)!.closed).toBe(true);
    expect(errors).not.toHaveBeenCalled();
  });

  it("records a subagent as a child trace of the turn, with its own lessons and steps", async () => {
    const server = fakeServer();
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { outputs } = await replay("subagent", dir, server.fetch);

    expect(server.requests.some((r) => r.path.endsWith("/subtraces"))).toBe(true);
    expect(JSON.parse(outputs["sub:userPromptSubmitted"]!)).toEqual({ additionalContext: "Run the tests first." });
    expect(server.steps("trace-2").map(summary)).toEqual([
      ["llm", "fake-model", "success"],
      ["tool", "bash", "success"],
      ["llm", "fake-model", "success"],
    ]);
    expect(server.steps("trace-2")[0]!.execution.injected_retrieval_id).toBe("r1");
    expect(server.steps("trace-1").map(summary)).toEqual([
      ["llm", "fake-model", "success"],
      ["tool", "task", "success"],
      ["llm", "fake-model", "success"],
    ]);
    // Both recordings are closed, and the subagent's state is gone.
    expect(server.requests.filter((r) => r.path.endsWith("/complete")).map((r) => r.path)).toEqual([
      "/exec/traces/trace-2/complete", "/exec/traces/trace-1/complete",
    ]);
    expect(readdirSync(stateDir()).filter((name) => name.endsWith(".json"))).toHaveLength(1);
    expect(errors).not.toHaveBeenCalled();
  });

  it("records the turn without the model when the transcript format is unknown", async () => {
    const server = fakeServer();
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    // A Copilot version that renamed its events: hooks still work, the transcript says nothing.
    await replay("tool", dir, server.fetch, (line) => line.replace(/"type": "(assistant|session|tool)\./g, '"type": "renamed.'));

    const steps = server.steps();
    expect(steps.map(summary)).toEqual([["tool", "bash", "success"], ["llm", null, "success"]]);
    expect(steps[1]!.execution.injected_retrieval_id).toBe("r1");
    expect(server.paths().at(-1)).toBe("/complete");
    expect(errors).not.toHaveBeenCalled();
  });

  it("waits for the transcript once per session when it never shows the hooks", { timeout: 20_000 }, async () => {
    const server = fakeServer();
    // A host that keeps a transcript without hook lines: only the first hook waits for one.
    const started = Date.now();
    await replay("tool", dir, server.fetch, (line) => (line.includes('"type": "hook.start"') ? "{}" : line));

    expect(Date.now() - started).toBeLessThan(5_000);
    expect(server.steps().map(summary)).toEqual([
      ["llm", "fake-model", "success"], ["tool", "bash", "success"], ["llm", "fake-model", "success"],
    ]);
  });

  it("records each model call once when tool hooks run at the same time", { timeout: 20_000 }, async () => {
    const server = fakeServer(null);
    const { sessionId, transcript } = await replay("tool", dir, server.fetch);
    const before = server.steps().length;
    // Copilot runs the hooks of parallel tool calls at once; each reads the same new calls.
    const payload = (id: string) => ({ sessionId, cwd: "/work/my-repo", toolCallId: id, toolName: "view", toolArgs: {}, toolResult: { resultType: "success", textResultForLlm: "x" } });
    const state = load(sessionId)!;
    writeFileSync(join(stateDir(), `${sessionId}.json`), JSON.stringify({ ...state, closed: false, offset: 0, transcript }));
    await Promise.all([handle("postToolUse", payload("a"), { fetch: server.fetch }), handle("postToolUse", payload("b"), { fetch: server.fetch })]);

    const added = server.steps().slice(before).map(summary);
    expect(added.filter(([kind]) => kind === "llm")).toHaveLength(2);
    expect(added.filter(([kind]) => kind === "tool")).toHaveLength(2);
  });

  it("keeps each model step of a long turn to a bounded size", { timeout: 20_000 }, async () => {
    const server = fakeServer(null);
    const { sessionId, transcript } = await replay("tool", dir, server.fetch);
    const before = server.steps().length;
    // A turn that already ran hundreds of tools, each with a long result.
    const results = (count: number, from: number) => Array.from({ length: count }, (_, index) => ({
      role: "tool", content: [{ type: "tool_result", call_id: `old_${from + index}`, output: "x".repeat(4_000), is_error: false }],
    }));
    const edit = { role: "assistant", content: [{ type: "tool_call", call_id: "edit", name: "edit", arguments: { path: "src/a.ts" } }] };
    const state = load(sessionId)!;
    const conversation = [{ role: "user", content: [{ type: "text", text: "USE_TOOL run echo" }] }, ...results(300, 0), edit, ...results(30, 300)];
    writeFileSync(join(stateDir(), `${sessionId}.json`), JSON.stringify({ ...state, closed: false, offset: 0, transcript, conversation }));
    await handle("postToolUse", { sessionId, cwd: "/work/my-repo", toolCallId: "call_1", toolName: "bash", toolArgs: {}, toolResult: { resultType: "success", textResultForLlm: "ok" } }, { fetch: server.fetch });

    const llm = server.steps().slice(before).filter((step) => step.call.kind === "llm");
    expect(llm).toHaveLength(2);
    for (const step of llm) expect(JSON.stringify(step.call.input.messages).length).toBeLessThan(120_000);
    const messages = llm[1]!.call.input.messages;
    // The prompt stays; the oldest results become one note; older ones are shortened once, and
    // the newest are whole.
    expect(messages[0].content[0].text).toBe("USE_TOOL run echo");
    expect(messages[1]).toEqual({ role: "system", content: [{ type: "text", text: "Earlier messages of this turn are omitted." }] });
    expect(messages.find((message: any) => message.content[0].call_id === "edit").content[0].arguments).toBe('{"path":"src/a.ts"}');
    expect(messages.at(-1).content[0]).toMatchObject({ type: "tool_result", call_id: "call_1" });
    expect(messages.at(-3).content[0].output).toHaveLength(4_000);
    expect(load(sessionId)!.conversation!.filter((message: any) => message.role === "system")).toHaveLength(1);

    // A note already in a conversation whose long prompt is all that is shortened stays single.
    const again = server.steps().length;
    const note = messages[1];
    const longPrompt = [{ role: "user", content: [{ type: "text", text: "y".repeat(70_000) }] }, note, ...results(2, 400)];
    writeFileSync(join(stateDir(), `${sessionId}.json`), JSON.stringify({ ...load(sessionId)!, offset: 0, conversation: longPrompt }));
    await handle("postToolUse", { sessionId, cwd: "/work/my-repo", toolCallId: "call_1", toolName: "bash", toolArgs: {}, toolResult: { resultType: "success", textResultForLlm: "ok" } }, { fetch: server.fetch });
    for (const step of server.steps().slice(again).filter((step) => step.call.kind === "llm")) {
      expect(step.call.input.messages.filter((message: any) => message.role === "system")).toHaveLength(1);
    }
  });

  it("keeps Copilot running, logs no content and keeps state private when Sovara is down", { timeout: 20_000 }, async () => {
    const server = fakeServer();
    server.state.down = true;
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { outputs } = await replay("tool", dir, server.fetch);

    expect(outputs.userPromptSubmitted).toBeNull();
    for (const [message] of errors.mock.calls) {
      expect(String(message)).toMatch(/^\[sovara\] [\w =]+ error_type=\w+$/);
    }
    for (const name of readdirSync(stateDir())) expect(statSync(join(stateDir(), name)).mode & 0o077).toBe(0);
  });

  it("reopens a recording the server lost at the next prompt", async () => {
    const server = fakeServer(null);
    const run = (name: string, fields: Record<string, unknown> = {}) =>
      handle(name, { sessionId: "s1", cwd: "/work/my-repo", ...fields }, { fetch: server.fetch });
    await run("sessionStart", { source: "new" });
    server.state.lostTurns = 1;
    await run("userPromptSubmitted", { prompt: "Fix the build" });

    expect(server.paths().filter((path) => path === "/exec/traces")).toHaveLength(2);
    expect(load("s1")!.turn).toBeTruthy();
  });

  it("finds lessons for a question in the agent's session", async () => {
    const server = fakeServer("Use the staging database.");
    await handle("sessionStart", { sessionId: "s1", cwd: "/work/my-repo", source: "new" }, { fetch: server.fetch });
    vi.stubEnv("COPILOT_AGENT_SESSION_ID", "s1");

    expect(await findLessons("Which database?", { fetch: server.fetch })).toBe("Use the staging database.");
    server.state.lessons = null;
    expect(await findLessons("Which database?", { fetch: server.fetch })).toBe(NO_LESSONS);
  });
});
