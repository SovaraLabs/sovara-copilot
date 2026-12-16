/**
 * Which Sovara project a Copilot session records to, and where that choice is saved.
 *
 * SOVARA_PROJECT wins. Otherwise a saved choice: your own for this repository, the team's for it
 * (committed), then yours for every repository. Otherwise the Git origin's name, the same in every
 * clone and worktree, else the repository's or working folder's name.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";

/** Where `use-project NAME --save` keeps the choice, in the order they apply. */
export const SETTINGS_FILES = {
  local: ".github/sovara.local.json",
  team: ".github/sovara.json",
  user: "~/.sovara/copilot/settings.json",
} as const;
export type SaveScope = keyof typeof SETTINGS_FILES;
export const isSaveScope = (value: string): value is SaveScope => Object.hasOwn(SETTINGS_FILES, value);

export function git(cwd: string, ...args: string[]): string {
  try {
    return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", timeout: 2_000, stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
}

/**
 * Name of the Git repository at cwd and where it comes from, or null outside Git. The origin's
 * name is the same for everyone who clones it; without an origin it is the repository folder's.
 */
export function repositoryName(cwd: string): [string, string] | null {
  const remote = git(cwd, "config", "--get", "remote.origin.url").replace(/\/+$/, "");
  const name = remote.split("/").at(-1)!.split(":").at(-1)!.replace(/\.git$/, "");
  if (name) return [name, "the Git origin's name"];
  const top = git(cwd, "rev-parse", "--show-toplevel");
  return top ? [basename(top), "the repository folder's name"] : null;
}

export const cwdOf = (event: Record<string, unknown>) => String(event.cwd ?? process.cwd());

/** The folder whose .github holds the repository's choice: the repository root, else cwd. */
function root(cwd: string): string {
  return git(cwd, "rev-parse", "--show-toplevel") || cwd;
}

/** The settings file of a save scope. */
export function settingsPath(scope: SaveScope, cwd: string): string {
  if (scope === "user") return join(homedir(), ".sovara", "copilot", "settings.json");
  return join(root(cwd), SETTINGS_FILES[scope]);
}

function readSettings(path: string): Record<string, unknown> | null {
  try {
    const settings = JSON.parse(readFileSync(path, "utf8"));
    return settings && typeof settings === "object" && !Array.isArray(settings) ? settings : null;
  } catch {
    return null;
  }
}

/** The saved project that applies at cwd, and its file. */
export function savedProject(cwd: string): [string, string] | null {
  for (const scope of ["local", "team", "user"] as const) {
    const value = String(readSettings(settingsPath(scope, cwd))?.project ?? "").trim();
    if (value) return [value, SETTINGS_FILES[scope]];
  }
  return null;
}

/** The project for a new session at the event's cwd and where it comes from. */
export function projectChoice(event: Record<string, unknown>): [string, string] {
  const cwd = cwdOf(event);
  const configured = process.env.SOVARA_PROJECT?.trim();
  if (configured) return [configured, "the SOVARA_PROJECT environment variable"];
  return savedProject(cwd) ?? repositoryName(cwd) ?? [basename(cwd) || "copilot", "the working folder's name"];
}

/**
 * Save project as the choice of a scope, keeping the file's other settings. Your own choice for a
 * repository is kept out of Git without changing a tracked file.
 */
export function saveProject(project: string, scope: SaveScope, cwd: string): string {
  const path = settingsPath(scope, cwd);
  let settings: unknown = {};
  try {
    settings = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
    throw new Error(`${path} does not hold a JSON object.`);
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify({ ...settings, project }, null, 2)}\n`);
  if (scope === "local") ignore(path);
  return path;
}

/** Exclude a file from Git in its clone (.git/info/exclude) unless Git already ignores it. */
function ignore(path: string): void {
  const top = git(dirname(path), "rev-parse", "--show-toplevel");
  if (!top || git(top, "check-ignore", path)) return;
  const exclude = resolve(top, git(top, "rev-parse", "--git-path", "info/exclude"));
  let text = existsSync(exclude) ? readFileSync(exclude, "utf8") : "";
  if (text && !text.endsWith("\n")) text += "\n";
  const entry = relative(realpathSync(top), realpathSync(path)).split(sep).join("/");
  mkdirSync(dirname(exclude), { recursive: true });
  writeFileSync(exclude, `${text}/${entry}\n`);
}
