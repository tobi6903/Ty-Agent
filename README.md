# TY-Agent
An Agent 🤖  that really helps you


## Run

Needs Node 22 or later.

```bash
npm install
export ANTHROPIC_API_KEY="your-key"
npm start -- --dir /path/to/project
```

Options: `--model <id>`, `-c` (continue the latest session), `-r <id>` (resume one), `--yolo` (run tools without asking), `--proof`, `--no-sandbox`, `--compact-at <tokens>`.
In the chat: `/proof`, `/model`, `/compact`, `/race`, `/undo`, `/evidence`, `/new`, `/sessions`, `/resume <id>`, `/help`, `/exit`. Ctrl+C stops a reply.

Sessions are saved under `~/.ty-agent/sessions/`, one folder per project.

`npm test` and `npm run typecheck` check the code.

## Undo

`/undo` takes back your last prompt: the chat and the files that changed during it, including changes made by commands. It shows the list and asks first. Repeat it to go further back. It needs `git` installed; your project does not have to be a git repository, and if it is, that repository is not touched.

Not covered:

- files ignored by `.gitignore`, and `node_modules`, `dist`, virtual environments
- files inside nested git repositories
- anything outside the project directory
- effects other than files, such as a database change or a `git push`

A file you edited after the turn is left as it is. An edit you make while Ty is still working counts as part of the turn.

## In the chat

Type `/` to see the commands; the list narrows as you type and `Tab` completes. `@path` attaches a file. `!command` runs a command and shows Ty the output, and `!!command` keeps the output to yourself. These commands are yours, so they run outside the sandbox.

`/name`, `/session`, `/clone`, `/copy` and `/export` manage the current chat.

Type to narrow the list, use `↑` `↓` to choose, `Enter` to take the choice, `Tab` to only fill it in and `Esc` to close it.

## Going back to an earlier message

`/model`, `/sessions`, `/resume`, `/tree`, `/branch` and `/skills` open a list: move with `↑` `↓`, press `Enter` to choose or `Esc` to cancel.

`/branch` lists your messages. `/branch 2` starts a new chat from just before the second one, puts that message on the input line to edit, and offers to put files back too. The old chat is kept, and `/tree` shows how chats branch.

## MCP servers

Give Ty more tools by listing MCP servers in `~/.ty-agent/mcp.json` (all projects) or `.ty/mcp.json` (one project):

```json
{
  "mcpServers": {
    "files": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "."] },
    "remote": { "url": "https://example.com/mcp", "headers": { "Authorization": "Bearer ${MY_TOKEN}" } }
  }
}
```

Restart Ty, then `/mcp` lists their tools. Ty asks before each tool call, and before starting a server that a project defines. Servers run outside the sandbox with your access, so only add ones you trust. Only tools are supported, not resources, prompts, sign-in (OAuth) or the older HTTP+SSE transport.

## Your own commands and skills

- A file `.ty/prompts/review.md` becomes `/review`. `$1` is the first word after the command and `$@` is all of them.
- A file `.ty/skills/<name>/SKILL.md` with a `description:` line at the top is a skill. Ty reads it when a task matches, or run it with `/skill:<name>`.

Put them in `~/.ty-agent/` to use them in every project.

## Proof of done

Off by default; turn it on with `--proof` or `/proof`. In our evals with Haiku 4.5 it cost about three times as much and did not raise the pass rate overall. It helped most with input that has many edge cases. `/race` always agrees checks first.

When it is on, before changing files Ty proposes a contract: commands that show whether the work is right. You accept or decline it. Ty runs the checks itself before the work and after it; if they fail, the output goes back to the model, for up to three rounds. It then prints a report:

- **Proven**: a check that failed before now passes.
- **Checks pass, but prove little**: none was seen failing before the changes.
- **Not done**: a check still fails.
- **Not verified**: no checks were agreed, or the run was stopped.

If a check turns out to be wrong, the model can propose replacements. You have to accept them, and the report says which checks were replaced.

After each prompt Ty shows the tokens used, how much of the input came from cache, and what it would cost at API prices. Race attempts are totalled separately.

Prompt caching is always on. A cached part expires after 5 minutes without use, and Haiku 4.5 only caches prompts of 4,096 tokens or more.

The report is only as good as the checks, so read them before accepting. It points out changes to test files and other files the checks depend on.

## Race

`/race <task>` tries a task three ways at once (`/race 2 <task>` for two). You agree on the checks first. Each attempt works in its own copy of the project, and Ty runs the checks in each. It ranks them (passing, then leaving tests alone, then the smaller change) and asks which to apply. Your project is only changed then, and `/undo` reverts it.

- A race costs about as much as three or more normal prompts.
- Attempts can edit files in their copy but cannot run commands. With `--yolo` they can, without asking; a copy is not a sandbox.
- The accepted checks run code that the attempts wrote, on your machine.
- Checks that use a fixed port, database or other shared resource can clash, since attempts run at the same time.
- Changes to ignored files and `node_modules` are not carried over.

## Project instructions

Put an `AGENTS.md` file in a project and Ty follows it there. One in `~/.ty-agent/` applies to every project.

## One task, and the `ty` command

`npm start -- -p "explain this project"` does one task and exits, with status 1 if it failed. Nothing is there to answer approval questions, so add `--yolo` if it should change files or run commands.

To start Ty from any folder, link the script onto your PATH, for example:

```bash
ln -s "$PWD/bin/ty" /usr/local/bin/ty
```

## Evals

`npm run eval` gives the model eight small tasks in temporary folders and checks each with a script it never sees. Use `--model <id>`, `--repeat <n>` or task names to narrow it. `--compare` runs every task both without and with proof of done, accepting every contract, and reports pass rate, cost, time, and how often "proven" was wrong. It runs without approval, uses the sandbox, and costs real tokens.

## Usage numbers

Ty records time, tokens, cost, tool counts and outcome for each prompt in `~/.ty-agent/telemetry.jsonl`, and `/stats` summarizes them. They stay on your machine and hold no prompts, code or paths. Turn it off with `--no-telemetry` or `TY_TELEMETRY=0`. Race attempts and evals are not recorded.

## Gemini and Groq

Set the key in your terminal, then pick a model with `--model` or `/model`:

```bash
export GEMINI_API_KEY="your-key"   # models: gemini-3.8-flash, gemini-3.5-flash-lite
export GROQ_API_KEY="your-key"     # models: openai/gpt-oss-120b, openai/gpt-oss-20b
npm start -- --model openai/gpt-oss-120b --dir /path/to/project
```

Any other model of theirs works as `gemini:<id>` or `groq:<id>`, with its cost shown as zero. These two providers take text only. Groq's free plan allows few tokens per minute, so longer tasks may stop with a rate limit error.

## Sandbox

On macOS, commands and checks can write only inside the project, temporary folders and package caches. They cannot read folders that usually hold secrets, such as `~/.ssh`, `~/.aws` and `~/.pi`, and cannot change the project's git hooks or git config.

It does not block the network, and commands can still read your other files. On other systems there is no sandbox, and Ty says so when it starts. `--no-sandbox` turns it off.

## Long sessions

When a conversation reaches 70% of the model's window, or 150,000 tokens, Ty replaces it with a summary and carries on. `/compact` does this whenever you like. Details can be lost in a summary; the full conversation stays in the session file.

## When the model is stuck

Ty refuses a call that has already failed three times in the same prompt, and stops further changes after you decline three times. `/model` lists models and switches between them.

## Layout

- `packages/ai`: talks to the model
- `packages/agent`: the chat and tool loop
- `packages/cli`: terminal interface, tools and sessions

Inside `packages/cli/src`:

| Folder | What is in it |
|---|---|
| `main.ts` | Start-up and the input loop |
| `app/` | Options and state, the input line, approvals, running a request |
| `actions/` | What the slash commands do |
| `ui/` | Colours, the suggestion menu, how messages are shown, help text |
| `tools/` | Read, search, write, edit, bash and the sandbox |
| `session/` | Saved chats, file snapshots, summaries, usage numbers |
| `proof/` | Proof of done, `/race` and stuck detection |
| `extensions/` | MCP, your own commands and skills, `AGENTS.md` |
| `eval/` | Evaluation tasks and runner |

## Credits

The model layer follows the design of [pi](https://pi.dev) by Earendil Inc., used under the MIT License. See [NOTICE](NOTICE).
