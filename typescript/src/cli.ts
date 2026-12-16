#!/usr/bin/env node
/**
 * Command line for the Copilot plugin.
 *
 * `sovara-copilot hook <event>` reads one Copilot hook event from stdin. The other commands are
 * for people and the agent: `status`, `projects`, `use-project` and `find-lessons`.
 */
const USAGE = `usage: sovara-copilot <command>

  status                                    the session's project, links and lessons
  projects                                  the current project and the ones you can use
  use-project NAME [--save local|team|user] [--create]
                                            record this session to NAME; --save keeps it
  find-lessons QUESTION                     the team's lessons for a question
  hook EVENT                                run by the plugin's hooks`;

async function readEvent(): Promise<Record<string, unknown>> {
  let input = "";
  for await (const chunk of process.stdin) input += chunk;
  try {
    const event = JSON.parse(input || "{}");
    return event && typeof event === "object" && !Array.isArray(event) ? event : {};
  } catch {
    return {};
  }
}

/** Run a hook and print its output for Copilot; always exits 0. */
async function hook(name: string): Promise<number> {
  const event = await readEvent();
  if (!Object.keys(event).length) return 0;
  const { handle } = await import("./hooks.js");
  const output = await handle(name, event);
  if (output) process.stdout.write(`${output}\n`);
  return 0;
}

/** Run a command that talks to the person; print its result, or its error and exit 1. */
async function run(command: string, args: string[]): Promise<number> {
  const { projects, status, useProject, UsageError } = await import("./commands.js");
  const { findLessons } = await import("./hooks.js");
  try {
    if (command === "status") process.stdout.write(`${status()}\n`);
    else if (command === "projects") process.stdout.write(`${projects()}\n`);
    else if (command === "use-project") process.stdout.write(`${await useProject(args)}\n`);
    else process.stdout.write(`${await findLessons(args.join(" ").trim())}\n`);
    return 0;
  } catch (error) {
    if (error instanceof UsageError) console.error(error.message);
    else console.error(`Sovara could not complete \`${command}\` (${error instanceof Error ? error.name : typeof error}).`);
    return 1;
  }
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const [command = "", ...rest] = args;
  if (command === "hook" && rest.length === 1) return hook(rest[0]!);
  if (["status", "projects", "use-project"].includes(command) || (command === "find-lessons" && rest.join(" ").trim())) {
    return run(command, rest);
  }
  console.error(USAGE);
  return 1;
}

// A hook always exits 0, so a Sovara problem never interrupts Copilot.
main().then((code) => process.exit(code), () => process.exit(0));
