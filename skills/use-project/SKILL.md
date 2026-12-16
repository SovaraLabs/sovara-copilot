---
name: use-project
description: Record this Copilot session to another Sovara project from the next prompt; --save keeps the choice for new sessions.
---

Arguments: $ARGUMENTS

Run `sovara-copilot use-project` with the arguments above: the project name as one single-quoted
argument (write a ' inside it as '\''), then any `--save local|team|user` or `--create` options as
given. If no name was given, ask for one and suggest /sovara:projects. Reply with the command's
output exactly as it is, and nothing else; if it fails, show its message.
