# Sovara for GitHub Copilot

Bring your team's domain knowledge into GitHub Copilot and review agent sessions together with
Sovara. The plugin works in Copilot CLI and in VS Code agent mode.

## Setup

1. Install the integration (Node.js 24.22.1 or later):

   ```sh
   npm install -g @sovara/copilot
   ```

2. [Install the Sovara CLI](https://docs.sovara-labs.com/get-started/installation) and sign in
   with `sovara login --url <your Sovara URL>`.
3. Install the plugin.

   In Copilot CLI:

   ```text
   /plugin install sovara@awesome-copilot
   ```

   Or add this repository as a marketplace: `copilot plugin marketplace add SovaraLabs/sovara-copilot`,
   then `copilot plugin install sovara@sovara-copilot`.

   In VS Code, turn on agent plugins (`chat.plugins.enabled`) and hooks (`chat.useHooks`), then
   search for `@agentPlugins sovara` in the Extensions view and install it.

   Start a new session to activate the hooks. When you update the plugin, upgrade
   `@sovara/copilot` too (`npm update -g @sovara/copilot`): the plugin's skills need a matching
   version.

The plugin also connects Copilot to Sovara's hosted MCP server, so the agent can search lessons,
inspect traces and work with issues. Copilot asks you to sign in to Sovara the first time it uses
the server.

## Choosing the project

Sessions are recorded to the Sovara project named after the Git repository (the name in its
`origin` URL), so everyone working on a repository shares one project. Outside a repository, the
project is named after the folder you start Copilot in.

See and switch the project from Copilot:

```text
/sovara:projects                              # this session's project and the ones you can use
/sovara:use-project Lending team              # record this session there from your next prompt
/sovara:use-project Lending team --save team  # ...and keep it for everyone on this repository
```

`--save` keeps the choice for new sessions: `local` for you in this repository
(`.github/sovara.local.json`, kept out of Git), `team` for everyone on it (`.github/sovara.json`;
commit it) and `user` for all your repositories (`~/.sovara/copilot/settings.json`). Each file
holds the project's name:

```json
{ "project": "Lending team" }
```

The `SOVARA_PROJECT` environment variable wins over saved choices. Otherwise your choice for the
repository wins over the team's, and both win over your choice for all repositories.

## Using your team's knowledge

Store business rules and expert guidance as lessons in Sovara, including when they should apply.
Lessons that apply to a prompt are added to it automatically, including prompts Copilot gives its
subagents.

| Skill | What it does |
| --- | --- |
| `/sovara:status` | The session's project, links to it and to this session's trace, and how many prompts got lessons |
| `/sovara:projects` | The projects you can use, marking the current one |
| `/sovara:use-project <name>` | Records this session to another project from your next prompt (see above) |
| `/sovara:find-lessons <question>` | Your team's lessons for a question |
| `/sovara:propose-lesson <rule>` | Saves a rule or correction as a lesson proposal for your team to review |
| `/sovara:issues` | Lists the project's open Sovara issues |
| `/sovara:fix-issue <number>` | Fixes one of those issues in this repository and comments on it |

Copilot can also look up lessons on its own when a task turns to a new question, with
`sovara-copilot find-lessons "<question>"`.

Recorded sessions show each prompt, model call, tool call and subagent with the model, token
usage and the lessons added to the prompt, so your team can review how they were used.

If Sovara is unavailable, Copilot continues running.

## Supported versions

Copilot CLI 1.0.128 and later, and VS Code with agent plugins and hooks turned on. The model and
token usage of each call come from the session transcript Copilot keeps; if a Copilot release
changes it, sessions are still recorded, without the model and usage.

## Development

```sh
cd typescript
npm ci
npm run check      # typecheck, unit tests and build
npm run test:e2e   # real Copilot CLI against a real Sovara exec server, no paid model
```

The end-to-end test needs a [sovara](https://github.com/SovaraLabs/sovara) checkout next to this
repository (or `SOVARA_SOURCE_DIR`) with `uv sync` done and its dev Postgres running. CI runs
`npm run check` on every pull request.

Releases: bump the version in `typescript/package.json`, `plugin.json` and
`.github/plugin/marketplace.json`, merge, then push the tag `v<version>`; the release workflow
publishes `@sovara/copilot` to npm.

## License

MIT.
