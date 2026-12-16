import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { projects, status, useProject, UsageError } from "../src/commands.js";
import { handle } from "../src/hooks.js";
import { projectChoice } from "../src/project.js";
import { load } from "../src/state.js";
import { fakeServer } from "./support.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sovara-copilot-"));
  vi.stubEnv("HOME", dir);
  vi.stubEnv("COPILOT_HOME", "");
  vi.stubEnv("SOVARA_SERVER_URL", "http://exec.test");
  vi.stubEnv("SOVARA_PROJECT", "");
  vi.stubEnv("COPILOT_AGENT_SESSION_ID", "");
});

const event = (fields: Record<string, unknown> = {}) => ({ sessionId: "s1", cwd: "/work/my-repo", ...fields });

describe("plugin commands", () => {
  it("shows the project, where it came from, the trace and the lessons", async () => {
    const server = fakeServer();
    vi.stubEnv("SOVARA_PROJECT", "Lending team");
    await handle("sessionStart", event({ source: "new" }), { fetch: server.fetch });
    await handle("userPromptSubmitted", event({ prompt: "hi" }), { fetch: server.fetch });
    vi.stubEnv("COPILOT_AGENT_SESSION_ID", "s1");

    expect(status().replace(/https?:\/\/[^/\s]+\/project\//g, "<server>/project/").split("\n")).toEqual([
      "Sovara project: Lending team (from the SOVARA_PROJECT environment variable)",
      "Project page: <server>/project/project-1",
      "This session's trace: <server>/project/project-1/trace/trace-1",
      "Lessons added to 1 of 1 prompts in this session.",
      "Switch project: /sovara:use-project <name> [--save local|team|user]",
    ]);
  });

  it("gives the plugin's own skills no lessons and doesn't count them", async () => {
    const server = fakeServer();
    await handle("sessionStart", event({ source: "new" }), { fetch: server.fetch });
    const output = await handle("userPromptSubmitted", event({ prompt: "/sovara:status" }), { fetch: server.fetch });

    expect(output).toBeNull();
    expect(server.requests.some((r) => r.path.endsWith("/lesson-retrievals"))).toBe(false);
    expect(load("s1")!.prompts).toBe(0);
  });

  it("switches the session to another project at the next prompt and saves the choice", async () => {
    const server = fakeServer();
    vi.stubGlobal("fetch", server.fetch);
    const repo = join(dir, "repo");
    execFileSync("git", ["init", "-q", repo]);
    mkdirSync(join(repo, ".github"));
    writeFileSync(join(repo, ".github", "sovara.json"), '{"note": "kept"}');
    await handle("sessionStart", event({ source: "new", cwd: repo }), { fetch: server.fetch });
    vi.stubEnv("COPILOT_AGENT_SESSION_ID", "s1");

    expect(await useProject(["Lending", "team", "--save", "team"])).toContain("This session records to Lending team from your next prompt.");
    const opened = () => server.requests.filter((r) => r.path === "/exec/traces").map((r) => r.body.project_name);
    expect(opened()).toEqual(["repo"]);
    await handle("userPromptSubmitted", event({ prompt: "Next task", cwd: repo }), { fetch: server.fetch });
    expect(opened()).toEqual(["repo", "Lending team"]);
    expect(server.paths()).toContain("/complete");
    expect(JSON.parse(readFileSync(join(repo, ".github", "sovara.json"), "utf8"))).toEqual({ note: "kept", project: "Lending team" });
    expect(projects().split("\n")[0]).toBe("This session records to: Lending team (from a switch in this session)");

    await useProject(["Mine", "--save", "local", "--create"]);
    expect(readFileSync(join(repo, ".git", "info", "exclude"), "utf8")).toContain("/.github/sovara.local.json");
    await expect(useProject(["x", "--save", "everywhere"])).rejects.toBeInstanceOf(UsageError);
    vi.unstubAllGlobals();
  });

  it("chooses the project from the environment, then saved choices, then the repository", () => {
    const repo = join(dir, "repo");
    execFileSync("git", ["init", "-q", repo]);
    execFileSync("git", ["-C", repo, "remote", "add", "origin", "git@github.com:acme/payments-api.git"]);
    const save = (path: string, value: string) => {
      mkdirSync(join(path, ".."), { recursive: true });
      writeFileSync(path, JSON.stringify({ project: value }));
    };

    expect(projectChoice({ cwd: repo })).toEqual(["payments-api", "the Git origin's name"]);
    save(join(dir, ".sovara", "copilot", "settings.json"), "Mine everywhere");
    expect(projectChoice({ cwd: repo })).toEqual(["Mine everywhere", "~/.sovara/copilot/settings.json"]);
    save(join(repo, ".github", "sovara.json"), "Team");
    expect(projectChoice({ cwd: repo })).toEqual(["Team", ".github/sovara.json"]);
    save(join(repo, ".github", "sovara.local.json"), "Mine here");
    expect(projectChoice({ cwd: repo })).toEqual(["Mine here", ".github/sovara.local.json"]);
    vi.stubEnv("SOVARA_PROJECT", "From env");
    expect(projectChoice({ cwd: repo })).toEqual(["From env", "the SOVARA_PROJECT environment variable"]);
  });
});
