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
   this task was already merged, the task is closed as done and nothing else happens. Then the
   [builder gate](#switches-and-a-peer) has to say "start"; otherwise `run` fails with the reason.
2. **Claim.** The issue is read again. Only `status:ready` or `status:changes-requested` (or
   `status:in-progress` with `--resume`) is claimed; anything else stops the task with one line.
   The claim moves the label to `status:in-progress`, adds `runner:alice-core`, and removes any
   other `runner:*` label (the runner label is created on the repo if it is missing). Telegram gets
   one line saying the task started.
3. **Branch and worktree.** `<kind>/<issue>-<slug>` is cut from `baseBranch` (or from a
   `base:<branch>` label) into `~/.local/share/alice-core/worktrees/<project>-<issue>-builder`.
   `feature` shortens to `feat`; every other kind keeps its name.
   A task at `status:changes-requested` continues its open branch and pull request, and the
   builder brief says that a reviewer asked for changes: the builder reads the newest review and
   its comments with `gh` before it changes anything.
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
6. **Judge.** The label moves to `status:in-review`. When the judge gate does not say "start",
   the attempt ends here, without a verdict and without a merge: Telegram gets one note ("waiting
   for the `<peer>` review" or "judges paused"), and the label stays `status:in-review`. Otherwise a
   second pi session starts in a *detached*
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
| `status:changes-requested` | A reviewer (such as a peer's judge) asked for changes on the open pull request; picked up like `ready` |
| `status:in-progress` | A builder is on it, or a dead run left it there (`--resume`) |
| `status:in-review` | A pull request is open and judged; waiting on you or on `--merge` |
| `status:blocked` | A decision is needed, or three attempts were rejected |
| `status:failed` | Something threw; read the comment, then relabel to `ready` to try again |
| `status:done` | Merged, or closed as not planned |

`type:<kind>` and `base:<branch>` sit next to them. Only the status labels are mutually exclusive:
every status change removes the other six.

`runner:alice-core` says which runner claimed the task. The claim adds it and removes any other
`runner:*` label, so two runners on one repo can tell their tasks apart.

## Looping over the queue

```
bun run src/main.ts scan [--merge]
bun run src/main.ts loop [--merge] [--interval <seconds>]
```

`scan` reads every project file and, per repo, reports tasks stuck at `status:in-progress` (except
those carrying another runner's `runner:*` label), closes tasks whose pull request was merged by
hand, then runs each `status:ready` and `status:changes-requested` issue assigned to your `gh`
login — one at a time, lowest number first. An issue with no `type:*` label is skipped with one
line of output; a task that fails does not stop the next one. When the project's builder gate does
not say "start", no task of that project starts, and the pass prints one line saying why.

`loop` repeats that pass, pausing `--interval` seconds after a pass ends (60 by default, never
below 10), until Ctrl+C. Project files are re-read every pass. The loop lives only as long as the
terminal: close it, or let the Mac sleep, and it stops. Ctrl+C in the middle of a task leaves that
issue at `status:in-progress`; `--resume` adopts it.

## Switches and a peer

Two switches, **builders** and **judges**, both on by default. Each can be turned off globally or
for one project:

```
bun run src/main.ts pause <builders|judges|all> [--project <name>]
bun run src/main.ts resume <builders|judges|all> [--project <name>]
```

Without `--project` the global level changes. `resume` clears only its own level: a global pause
plus a project resume is still paused. An unknown project is an error. `projects` prints the
paused switches next to each project, with their level.

The state is `~/.config/alice-core/state/switches.json`; no file means everything is on. The file
uses the format other runners use, so a peer can read it:

```json
{
  "global": ["workers"],
  "workspaces": {},
  "projects": {
    "<name>": ["reviewers"]
  }
}
```

In that file, and only there, a paused builder switch is stored as `"workers"` and a paused judge
switch as `"reviewers"`. `workspaces` stays empty: alice-core has no workspaces. A project whose list
becomes empty leaves the file.

A **peer** is another runner on the same machine that shares some repos. It is described in the
optional `~/.config/alice-core/peer.json`:

```json
{ "name": "<peer>", "stateDir": "~/.config/<peer>/state", "projects": ["<name>"], "workspace": "<peer workspace>" }
```

`projects` lists the projects both runners have, by the same name. `workspace` (optional) is the
peer's workspace for those projects, so the peer's workspace-level switches count too. No file
means no peer; a file that does not parse is an error. The peer's `switches.json` is only read,
never written.

Before a role starts, alice-core reads both files and takes the **gate**:

| Own switch | Peer's switch (any level) | Gate | What happens |
| --- | --- | --- | --- |
| on | no peer, or the project is not shared | start | alice-core runs it |
| off | no peer, or the project is not shared | paused | nobody runs it |
| on | off | start | alice-core runs it |
| off | on | peer | the peer runs it |
| off | off | paused | nobody runs it |
| on | on | conflict | nobody runs it |

A missing peer `switches.json` means all on there; a peer file that cannot be read counts as a
conflict too. A conflict prints one line each time it is seen and sends one Telegram note when it
starts, and one more when it ends. That memory lives only as long as the process and decides
nothing but the notes.

## Setup

1. `~/.config/alice-core/projects/<name>.json`, one file per repo — see `project.example.json`.
   `localPath` is a clone with an `origin` pointing at GitHub.
2. `~/.config/alice-core/telegram.json` — see `telegram.example.json`. `tokenFile` holds a
   `TELEGRAM_BOT_TOKEN=...` line, and `threadId` is a forum topic id or `null`.
3. `bun run src/main.ts labels <project>` stamps the `status:*`, `runner:alice-core`, `type:*`, and
   `base:*` labels onto the repo.
4. Optional: `~/.config/alice-core/peer.json`, when another runner shares repos with this one (see
   [Switches and a peer](#switches-and-a-peer)).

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
| `src/Cli.ts` | argument parsing and the seven commands |
| `src/Domain.ts` | labels, signals, path of a task, schemas |
| `src/Switches.ts` | switches, the peer file, and the gate (a pure function) |
| `src/Errors.ts` | the six failures, and the two helpers that turn throws into them |
| `src/Process.ts` | run a program, read its exit code, stream its output |
| `src/FileSystem.ts` | read, write, append, exists, mkdir, remove, readdir |
| `src/Config.ts` | project files, telegram file, directories, switch and peer paths |
| `src/Github.ts` | issues, labels, comments, pull requests — all through `gh` |
| `src/Pi.ts` | one pi run: arguments, event stream, progress, last message, verdict parsing |
| `src/Telegram.ts` | `sendMessage` |
| `src/Task.ts` | the whole attempt loop and its outcomes |
| `src/Scan.ts` | one pass over the projects, and the loop |
| `test/` | 52 tests over fakes; no git, no `gh`, no pi, no network |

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
- **Inputs are parsed.** Project files, the telegram file, `switches.json`, `peer.json`, and the
  judge's verdict go through `Schema`. A broken config is an error with the path and the field,
  not a `undefined` three steps later.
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
bun test          # 52 tests
```

## License

MIT — see [LICENSE](LICENSE).
