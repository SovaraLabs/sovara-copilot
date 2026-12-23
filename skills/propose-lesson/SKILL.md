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
the lesson's content through a quoted heredoc, so backticks and `$` in the rule stay literal. In the
commands below, replace both `LESSON_xxxxxxxx` with `LESSON_` and eight random letters, so no line of
the lesson can end the heredoc early. Write the lesson and that closing line without indentation.

1. List what every lesson is about with the Sovara `lessons_shell` tool. Its
   arguments are `{"project": "<project name>", "body": {"command": "<shell command>"}}`.
   Command: `find . -maxdepth 1 -name '*.md' -exec awk 'FNR==1{n=0; print FILENAME} /^---$/{n++} n<2' {} +`.
   If a lesson seems to cover the rule already, read it in full, such as `cat 1a2b3c4d*.md`. If it
   does, update that lesson in step 4 instead of creating a duplicate. If the list was cut off,
   search for the rule's subject with `grep -il` and several terms, and list the folders with
   `grep -h '^folder:' *.md | sort -u`. If the tool isn't available or fails, skip this check and
   say so.
2. Choose its folder from the same list: pick the one whose lessons are closest in subject. Use the
   root only if the project has no folders; if none fits, use a new folder with a short, clear name.
   Without the list, leave out `-p` unless the user named a folder.
3. Look for existing code in this repository that breaks the rule (search it). Don't change that code.
   If you find some, add one sentence to the lesson so it is clear for existing code, such as
   "Existing inline styles in index.html predate this rule; move them into styles.css when you
   touch them."
4. Create it, with the rule (specific and self-contained) as the content:
   ```
   sovara lessons create --project-id '<project>' -p '<folder>' -n '<short title>' \
     --when-to-use '<the situations it applies to>' --trace-id '<trace id>' --content-file - <<'LESSON_xxxxxxxx'
   <the rule>
   LESSON_xxxxxxxx
   ```
   Or update the lesson you found; options you leave out keep their values:
   ```
   sovara lessons update '<lesson id>' --project-id '<project>' --trace-id '<trace id>' \
     --content-file - <<'LESSON_xxxxxxxx'
   <the whole updated lesson, without the front matter>
   LESSON_xxxxxxxx
   ```
   The trace ID is the part after `/trace/` in this session's trace link from the status; it shows reviewers
   where the rule came from. Write the lesson so someone without this conversation can apply it.
5. Reply in a few lines:
   - that it was saved as a proposal, in which folder, with the link
     `<origin>/open/<project id>/proposal/<proposal id>` (origin and project ID from the project
     page above);
   - the existing code that breaks the rule, with file and line, or that you found none;
   - that it reaches prompts once someone applies the proposal in Sovara.
