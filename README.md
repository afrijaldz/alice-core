# alice-core

A foreground runner for GitHub issues. Take one issue, hand it to a coding agent, have a second
agent judge the result, and end with a pull request you can merge. Two commands do everything: one
task, or a loop over every ready task. It is written with
[Effect](https://effect.website/docs/v4/onboarding) 4 and drives [pi](https://pi.dev) for both
agents.

GitHub labels carry the state. There is no database, no daemon, and no UI, so stopping the process
loses nothing but the terminal output.

## A run, end to end

```
bun run src/main.ts run <project> <issue> [--type <kind>] [--merge] [--resume]
```

1. **Gate.** The issue has to be open, carry a `type:<kind>` label (or take `--type`), and not be
   `status:done`. A task left at `status:in-progress` needs `--resume`. If the pull request for
   this task was already merged, the task is closed as done and nothing else happens.
2. **Claim.** The label moves to `status:in-progress`, and Telegram gets one line saying the task
   started.
3. **Branch and worktree.** `<kind>/<issue>-<slug>` is cut from `baseBranch` (or from a
   `base:<branch>` label) into `~/.local/share/alice-core/worktrees/<project>-<issue>-builder`.
   `feature` shortens to `feat`; every other kind keeps its name.
4. **Builder.** A fresh pi session works in that worktree:

   ```
   pi --mode json --model <builderModel> --no-session --no-approve \
      --tools read,bash,edit,write,grep,find,ls -- <brief>
   ```

   Every event is printed as it arrives and appended to a `.jsonl` file under
   `~/.local/share/alice-core/logs/`. The builder commits; it does not push, does not open a pull
   request, and does not rewrite history.
5. **Pull request.** The branch is pushed and a pull request opens with `Closes #<issue>`, or the
   body of the open one is replaced. The title is the subject of the first new commit. The
   builder's **last message becomes the body verbatim**.
6. **Judge.** The label moves to `status:in-review`. A second pi session starts in a *detached*
   worktree of the pushed branch, with a different model and no tool that can modify files:

   ```
   pi --mode json --model <judgeModel> --no-session --no-approve \
      --tools read,bash,grep,find,ls -- <brief>
   ```

   It answers with a single JSON object: `pass`, one entry per acceptance criterion with evidence,
   and a summary. That object is parsed and validated with `Schema`, then posted on the issue and on
   the pull request. A reply that is not a verdict fails the task; nothing is inferred from prose.
7. **Outcome.** Accepted: with `--merge` the pull request is merged and the label becomes
   `status:done`; without it the label stays `status:in-review` until you merge. Rejected: the label
   returns to `status:in-progress`, the verdict becomes the builder's feedback, and the next attempt
   starts on the same branch. Three rejections park the task at `status:blocked`.
8. **Early stops.** No commit plus a message that opens with `NO_CHANGE_NEEDED`: the reason is
   commented, the issue closes as not planned, `status:done`. No commit plus `OWNER_DECISION_NEEDED`:
   the question is commented and the task waits at `status:blocked`. A committed-but-empty round is
   a failure, not a success.
9. **Anything else.** `status:failed`, the error lands on the issue and in Telegram, the command
   exits 1.

An attempt that finds its branch already on the remote continues it: the base branch is folded in
first, and any clash is left in the worktree for the builder to settle.

## The labels

| Label | Meaning |
| --- | --- |
| `status:ready` | Waiting to be picked up by a pass |
| `status:in-progress` | A builder is on it, or a dead run left it there (`--resume`) |
| `status:in-review` | A pull request is open and judged; waiting on you or on `--merge` |
| `status:blocked` | A decision is needed, or three attempts were rejected |
| `status:failed` | Something threw; read the comment, then relabel to `ready` to try again |
| `status:done` | Merged, or closed as not planned |

`type:<kind>` and `base:<branch>` sit next to them. Only the status labels are mutually exclusive:
every status change removes the other five.

## Looping over the queue

```
bun run src/main.ts scan [--merge]
bun run src/main.ts loop [--merge] [--interval <seconds>]
```

`scan` reads every project file and, per repo, reports tasks stuck at `status:in-progress`, closes
tasks whose pull request was merged by hand, then runs each `status:ready` issue assigned to your
`gh` login — one at a time, lowest number first. An issue with no `type:*` label is skipped with one
line of output; a task that fails does not stop the next one.

`loop` repeats that pass, pausing `--interval` seconds after a pass ends (60 by default, never
below 10), until Ctrl+C. Project files are re-read every pass. The loop lives only as long as the
terminal: close it, or let the Mac sleep, and it stops. Ctrl+C in the middle of a task leaves that
issue at `status:in-progress`; `--resume` adopts it.

## Setup

1. `~/.config/alice-core/projects/<name>.json`, one file per repo — see `project.example.json`.
   `localPath` is a clone with an `origin` pointing at GitHub.
2. `~/.config/alice-core/telegram.json` — see `telegram.example.json`. `tokenFile` holds a
   `TELEGRAM_BOT_TOKEN=...` line, and `threadId` is a forum topic id or `null`.
3. `bun run src/main.ts labels <project>` stamps the `status:*`, `type:*`, and `base:*` labels onto
   the repo.

On the PATH: `bun`, `git`, `gh` (logged in), `pi` (logged in, with a provider that works).
`builderModel` and `judgeModel` take anything pi accepts, such as `sonnet:high` or
`provider/model:low`.

Telegram is not optional: every run reports its start, each verdict, and its end. Only
`sendMessage` is ever called, so the bot may also belong to something else that polls. A note that
fails to send never fails the task.

## Layout

| Path | What |
| --- | --- |
| `src/main.ts` | assembles the layers, runs one command |
| `src/Cli.ts` | argument parsing and the five commands |
| `src/Domain.ts` | labels, signals, path of a task, schemas |
| `src/Errors.ts` | the six failures, and the two helpers that turn throws into them |
| `src/Process.ts` | run a program, read its exit code, stream its output |
| `src/FileSystem.ts` | read, write, append, exists, mkdir, remove, readdir |
| `src/Config.ts` | project files, telegram file, directories |
| `src/Github.ts` | issues, labels, comments, pull requests — all through `gh` |
| `src/Pi.ts` | one pi run: arguments, event stream, progress, last message, verdict parsing |
| `src/Telegram.ts` | `sendMessage` |
| `src/Task.ts` | the whole attempt loop and its outcomes |
| `src/Scan.ts` | one pass over the projects, and the loop |
| `test/` | 23 tests over fakes; no git, no `gh`, no pi, no network |

Six services, declared with `Context.Service` and built with `Layer.effect`: `Process`,
`FileSystem`, `Config`, `Github`, `Pi`, `Notify`. Everything above them is a program. `Task.ts`
collects them into one `Deps` record and passes it down, so the whole attempt loop can be exercised
with stubs.

## What Effect buys here

- **Failures are values.** `CommandFailed`, `AgentFailed`, `TaskError`, `NotifyFailed`,
  `IOException`, `ConfigError`. "A failing command fails the task" is enforced by the compiler, not
  by a convention in a markdown file.
- **Nothing is left behind.** The pi process is owned by its stream (`Stream.unwrap` +
  `Effect.acquireRelease`), so an interrupt kills it; the worktree is dropped by
  `Effect.ensuring` on success, failure, and interrupt alike.
- **Inputs are parsed.** Project files, the telegram file, and the judge's verdict go through
  `Schema`. A broken config is an error with the path and the field, not a `undefined` three steps
  later.
- **One bad task does not end a pass.** Each attempt runs under `Effect.exit`, its cause is
  reported, and the pass moves on.
- **Waiting is a fiber suspension.** `Effect.sleep(Duration)` for the pause; nothing blocks.

## Deliberate limits

- One task at a time. No parallelism, no builder pool, no resource check before a run.
- No background process. The runner is the terminal you started.
- No retry of a failed task. Relabel it `status:ready` yourself.
- Attempts are counted in memory. `--resume` therefore starts with a fresh count of three and
  without the previous verdict.
- No review of pull requests that this runner did not open.
- A pull request merged by hand is noticed by the next `scan` (or the start of `run`), not
  immediately.

## Checks

```
bun run check     # tsc --noEmit, strict
bun test          # 23 tests
```

## License

MIT — see [LICENSE](LICENSE).
