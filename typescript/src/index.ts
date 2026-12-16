/**
 * Record GitHub Copilot sessions in Sovara and add relevant lessons to each prompt.
 *
 * Copilot runs `sovara-copilot hook <event>` for each hook event (see the `sovara` plugin).
 * `handle(event, payload)` is the same entry point for tests.
 */
export { EVENTS, handle, type HookEvent } from "./hooks.js";
