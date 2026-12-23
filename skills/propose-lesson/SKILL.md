---
name: propose-lesson
description: Propose a rule or correction as a Sovara lesson for your team to review; it reaches prompts once someone applies it.
---

Run `sovara-copilot status` to find the session's Sovara project, its page and this session's
trace link.

Save this as one Sovara lesson proposal for that project: "$ARGUMENTS". If that is empty, use
the correction or rule the user gave most recently in this conversation. Keep the rule as the user
stated it: don't weaken or reinterpret it.

Quote every argument you pass to the CLI in single quotes (write a ' inside one as '\''), and pass
the lesson's content through a quoted heredoc, so backticks and `$` in the rule stay literal.

1. Check for a lesson that already covers it. List the ID, folder, title and use of every lesson:
   ```
   sovara lessons shell --project-id '<project>' "awk 'FNR==1{n=0} /^---\$/{n++} n<2' *.md"
   ```
   If the output is cut off, search instead, for example with `"grep -il refund *.md"`. Read the
   lessons that may cover the rule in full with `"cat <lesson-id>.md"`. If one does, update that
   lesson with `sovara lessons update` (content through `--content-file -` as below) instead of
   creating a duplicate.
2. Choose its folder: pick the one whose lessons are closest in subject; `sovara lessons ls -R
   --project-id '<project>'` also shows empty folders. Use the root only if the project has no folders; if
   none fits, use a new folder with a short, clear name.
3. Look for existing code in this repository that breaks the rule (search it). Don't change that code.
   If you find some, add one sentence to the lesson so it is clear for existing code, such as
   "Existing inline styles in index.html predate this rule; move them into styles.css when you
   touch them."
4. Create it, with the rule (specific and self-contained) as the content:
   ```
   sovara lessons create --project-id '<project>' -p '<folder>' -n '<short title>' \
     --when-to-use '<the situations it applies to>' --trace-id '<trace id>' --content-file - <<'LESSON'
   <the rule>
   LESSON
   ```
   The trace ID is the part after `/trace/` in this session's trace link from the status; it shows reviewers
   where the rule came from. Write the lesson so someone without this conversation can apply it.
5. Reply in a few lines:
   - that it was saved as a proposal, in which folder, with the link
     `<origin>/open/<project id>/proposal/<proposal id>` (origin and project ID from the project
     page above);
   - the existing code that breaks the rule, with file and line, or that you found none;
   - that it reaches prompts once someone applies the proposal in Sovara.
