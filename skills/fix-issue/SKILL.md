---
name: fix-issue
description: Fix one of your Sovara project's issues in this repository and comment on the issue.
---

Issue number: "$ARGUMENTS". If it is empty, ask which issue to fix and suggest /sovara:issues to
list them.

Run `sovara-copilot status` to find the session's Sovara project. Run
`sovara issues get <number> --project-id '<project>'`, then fix what the issue describes in this
repository. Run the tests that cover what you changed, if the repository has them. Then add a
comment that says what you changed and whether the tests passed, with
`sovara issues comment <number> --project-id '<project>' --body '<summary>'`, with the summary in
single quotes (write a ' inside it as '\'') so backticks and `$` stay literal. Don't close the
issue unless the user asks.
