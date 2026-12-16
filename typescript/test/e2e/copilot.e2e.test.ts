import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, symlinkSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "vitest";

/**
 * Real GitHub Copilot CLI with this plugin against a real Sovara exec server: sovara's
 * `tests.integration_backend`, run from a sovara checkout (SOVARA_SOURCE_DIR, else
 * ../../sovara next to this repository) with `uv sync` done and the dev Postgres up. It accepts
 * any token and always returns the lesson "Prefer small diffs." Copilot runs offline against a
 * local OpenAI-compatible model that asks for a subagent, which runs a shell command; no paid
 * model is called, and the plugin's hosted MCP server is turned off. Run with `npm run test:e2e`.
 */
const plugin = resolve(import.meta.dirname, "../../..");
const copilot = process.env.COPILOT_BIN ?? join(plugin, "typescript", "node_modules", ".bin", "copilot");
const source = resolve(process.env.SOVARA_SOURCE_DIR ?? [join(plugin, "../.."), join(plugin, "../sovara")].find((dir) => existsSync(join(dir, "tests", "integration_backend.py"))) ?? ".");
const available = existsSync(join(source, "tests", "integration_backend.py")) && existsSync(copilot);

async function startBackend(): Promise<{ url: string; stop: () => Promise<void> }> {
  const python = join(source, ".venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
  const backend: ChildProcess = spawn(python, ["-m", "tests.integration_backend"], { cwd: source, stdio: ["ignore", "pipe", "inherit"] });
  const url = String((await once(backend.stdout!, "data"))[0]).trim();
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(url)) throw new Error("The integration backend did not start.");
  return {
    url,
    async stop() {
      if (backend.exitCode !== null) return;
      backend.kill();
      await once(backend, "exit");
    },
  };
}

/** Asks for a subagent, which runs a shell command; answers once a tool result is in. */
async function scriptedModel() {
  const requests: any[] = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    if (req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ object: "list", data: [{ id: "fake-model", object: "model" }] }));
      return;
    }
    const body = JSON.parse(raw);
    requests.push(body);
    const usage = { prompt_tokens: 11, completion_tokens: 5, total_tokens: 16 };
    if (!body.stream) {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: "c", object: "chat.completion", model: body.model, choices: [{ index: 0, message: { role: "assistant", content: "Title" }, finish_reason: "stop" }], usage }));
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    const send = (choice: unknown, extra: Record<string, unknown> = {}) =>
      res.write(`data: ${JSON.stringify({ id: `chatcmpl-${requests.length}`, object: "chat.completion.chunk", created: 1, model: body.model, choices: choice ? [choice] : [], ...extra })}\n\n`);
    const tools: string[] = (body.tools ?? []).map((tool: any) => tool.function.name);
    const prompt = JSON.stringify(body.messages.filter((message: any) => message.role === "user"));
    const answered = body.messages.some((message: any) => message.role === "tool");
    const call = !answered && (tools.includes("task") && prompt.includes("Delegate")
      ? ["task", { agent_type: "general-purpose", name: "reader", description: "Read the notes", prompt: "Run: cat notes.txt", mode: "sync" }]
      : !answered && tools.includes("bash") && prompt.includes("Run:") ? ["bash", { command: "cat notes.txt", description: "Read the notes" }] : null);
    if (call) {
      send({ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: `call_${call[0]}`, type: "function", function: { name: call[0], arguments: JSON.stringify(call[1]) } }] }, finish_reason: null });
      send({ index: 0, delta: {}, finish_reason: "tool_calls" });
    } else {
      send({ index: 0, delta: { role: "assistant", content: "The notes say 42." }, finish_reason: null });
      send({ index: 0, delta: {}, finish_reason: "stop" });
    }
    send(null, { usage });
    res.end("data: [DONE]\n\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { server, requests, url: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1` };
}

/** Run a command asynchronously, so this process can keep serving the model. */
async function run(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) {
  const child = spawn(command, args, { cwd, env });
  let stderr = "";
  let stdout = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const [status] = await once(child, "exit");
  return { status: status as number | null, stdout, stderr };
}

test.skipIf(!available)(
  "Copilot records a session with lessons, tools and a subagent in a real Sovara server",
  { timeout: 180_000 },
  async () => {
    const backend = await startBackend();
    const model = await scriptedModel();
    try {
      // A fresh home: no Copilot sign-in, settings or Sovara session take part.
      const home = mkdtempSync(join(tmpdir(), "sovara-copilot-e2e-"));
      const repo = join(home, "notes-repo");
      mkdirSync(repo);
      spawnSync("git", ["init", "-q", repo]);
      spawnSync("sh", ["-c", "echo 42 > notes.txt"], { cwd: repo });
      const bin = join(home, "bin");
      mkdirSync(bin);
      const cli = join(plugin, "typescript", "dist", "cli.js");
      chmodSync(cli, 0o755);
      symlinkSync(cli, join(bin, "sovara-copilot"));
      const env: NodeJS.ProcessEnv = {
        PATH: `${bin}:${process.env.PATH}`,
        HOME: home,
        COPILOT_HOME: join(home, ".copilot"),
        COPILOT_OFFLINE: "true",
        COPILOT_PROVIDER_BASE_URL: model.url,
        COPILOT_MODEL: "fake-model",
        COPILOT_PROVIDER_MAX_PROMPT_TOKENS: "100000",
        COPILOT_PROVIDER_MAX_OUTPUT_TOKENS: "4000",
        SOVARA_SERVER_URL: backend.url,
        SOVARA_AGENT_TOKEN: "e2e-test",
      };
      for (const args of [["plugin", "marketplace", "add", plugin], ["plugin", "install", "sovara@sovara-copilot"]]) {
        const { status, stderr } = await run(copilot, args, repo, env);
        assert.equal(status, 0, stderr);
      }

      const { status, stderr } = await run(copilot, ["-p", "Delegate reading the notes", "--allow-all", "--disable-mcp-server", "sovara"], repo, env);
      assert.equal(status, 0, stderr);
      assert.doesNotMatch(stderr, /\[sovara\]/);
      // The lessons reached the model with the prompt, the subagent's included.
      const prompts = model.requests.map((request) => JSON.stringify(request.messages.filter((message: any) => message.role === "user")));
      assert.ok(prompts.every((prompt) => prompt.includes("Prefer small diffs.")), "every request has the lessons");

      const [sessionId] = readdirSync(join(home, ".copilot", "session-state")).filter((name) => !name.startsWith("."));
      const recording = await (await fetch(`${backend.url}/e2e/recordings/copilot:${sessionId}`)).json();
      const steps = recording.steps.map((step: any) => [step.step_type, step.status]);
      assert.deepEqual(steps, [["llm_call", "success"], ["subtrace", "success"], ["tool_call", "success"], ["llm_call", "success"]], JSON.stringify(steps));
      const [first] = recording.steps;
      assert.equal(first.model_id, "fake-model");
      assert.equal(first.input_tokens, 11);
      assert.ok(recording.lesson_retrievals.some((row: any) => row.step_uuid === first.step_uuid && row.applied_lessons.length));
      assert.equal(recording.turns[0].turn_input, "Delegate reading the notes");

      const child = recording.steps.find((step: any) => step.step_type === "subtrace").child_trace_id;
      const subagent = await (await fetch(`${backend.url}/e2e/recordings/${child}`)).json();
      assert.deepEqual(subagent.steps.map((step: any) => [step.step_type, step.status]), [["llm_call", "success"], ["tool_call", "success"], ["llm_call", "success"]]);
      // Every recording, the subagent's included, is closed before Copilot exits.
      const statuses = [...recording.recordings, ...subagent.recordings].map((row: any) => row.status);
      assert.ok(statuses.length >= 2 && statuses.every((value: string) => value === "completed"), JSON.stringify(statuses));
    } finally {
      model.server.close();
      await backend.stop();
    }
  },
);
