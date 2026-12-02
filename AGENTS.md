# AGENTS.md

alice-core turns one GitHub issue into a judged pull request, in a terminal, using pi for the two
agents. README.md explains the flow; this file is about changing the code.

## Shape

- Six services (`Process`, `FileSystem`, `Config`, `Github`, `Pi`, `Notify`), each a small
  interface plus a `live` layer. Anything above them is a plain program.
- `Task.ts` gathers the services into one `Deps` record. Keep it that way: the attempt loop must be
  testable with fakes, never with real `git`, `gh`, or pi.
- `effect` is the only runtime dependency. `git`, `gh`, and `pi` are programs run through
  `Process`.
- The roles are the **builder** (writes the change) and the **judge** (checks it). Use those words
  in code, output, and prose; do not invent a third.
- One exception: `state/switches.json` is shared with other runners, so in that file a paused
  builder switch is stored as `"workers"` and a paused judge switch as `"reviewers"`. Those words
  appear only in the file's schema (`src/Domain.ts`) and the mapping (`src/Switches.ts`).

## Rules

- No fallbacks. A command that exits non-zero becomes a tagged failure and the task ends at
  `status:failed`. Do not retry, do not swallow, do not guess.
- Never force-push. If a pushed commit was rewritten, fail the task.
- Resources are scoped: a child process belongs to its stream, a worktree to `Effect.ensuring`.
- Do not block a fiber. No `spawnSync` in a loop, no sleep loops, no `while (true)` without an
  interruptible suspension. `Effect.sleep` is the only wait.
- GitHub labels are the whole task state. The only local files are the switches and the peer
  file, read on every gate. No local database, no cache that decides behaviour (the conflict
  memory in `Deps` only decides whether a Telegram note goes out).
- The gate is a pure function in `src/Switches.ts`; every file it needs is read through
  `FileSystem` first, so tests feed it fakes.
- The judge's answer is a JSON object validated by `Schema`. If it does not parse, the task fails;
  do not add a textual fallback.
- Keep personal data out: no employer names, repos, or internals in this repo. Project files live
  in `~/.config/alice-core/projects/`, worktrees and logs under `~/.local/share/alice-core/`.
- Before committing: `bun run check` and `bun test`.
