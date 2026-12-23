# Changelog

## Unreleased

- Look up lessons with the Sovara connector's `lessons_shell` tool, and remove the
  `sovara-copilot find-lessons` command. The `find-lessons` skill stays. Update the plugin and the
  `@sovara/copilot` package together.

## 0.1.0

- Record Copilot CLI and VS Code agent mode sessions in Sovara: prompts, model calls with token
  usage, tool calls and subagents.
- Add the lessons that apply to each prompt, the prompts of subagents included.
- Skills to see and switch the project, find lessons, propose a lesson, and list and fix issues.
