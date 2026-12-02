import { Cause, Duration, Effect, Exit } from "effect"
import { Config } from "./Config.ts"
import { hasTypeLabel, heldByOtherRunner, STATUSES, type Project } from "./Domain.ts"
import { message, type CommandFailed, type ConfigError, type IOException } from "./Errors.ts"
import { FileSystem } from "./FileSystem.ts"
import type { FileSystemService } from "./FileSystem.ts"
import { Github } from "./Github.ts"
import type { GithubService } from "./Github.ts"
import { Pi } from "./Pi.ts"
import type { PiService } from "./Pi.ts"
import { Process } from "./Process.ts"
import type { ProcessService } from "./Process.ts"
import type { Deps, TaskFailure } from "./Task.ts"
import { closeIfMerged, executeTaskWith, gateFor, gateLine, noConflicts, step } from "./Task.ts"
import { Notify } from "./Telegram.ts"
import type { NotifyService } from "./Telegram.ts"

const depsFromContext: Effect.Effect<Deps, never, GithubService | PiService | ProcessService | FileSystemService | NotifyService> = Effect.gen(
  function* () {
    return {
      github: yield* Github,
      pi: yield* Pi,
      process: yield* Process,
      fs: yield* FileSystem,
      notify: yield* Notify,
      conflicts: noConflicts(),
    }
  },
)

const failureLine = (exit: Exit.Exit<unknown, unknown>): string =>
  Exit.isFailure(exit) ? message(Cause.squash(exit.cause)).split("\n")[0] ?? "" : ""

/**
 * One pass over every project. Tasks run one at a time, lowest issue first: a foreground runner
 * never has two builders in flight over the same checkout.
 */
export const scanWith = (
  deps: Deps,
  projects: ReadonlyArray<Project>,
  merge: boolean,
): Effect.Effect<void, TaskFailure> =>
  Effect.gen(function* () {
    for (const project of projects) {
      const stuck = yield* deps.github.listIssues(project, STATUSES.inProgress, { assignedToMe: true })
      for (const issue of stuck) {
        // Another runner's task is that runner's business.
        if (heldByOtherRunner(issue)) continue
        yield* step(
          `${project.repo}#${issue.number} is still marked ${STATUSES.inProgress}; if nothing is working on it, start it with run ${project.name} ${issue.number} --resume`,
        )
      }

      // A pull request merged by hand finishes its task here, before anything else looks at it.
      const waiting = yield* deps.github.listIssues(project, STATUSES.inReview, { assignedToMe: true })
      for (const issue of waiting) {
        if (!hasTypeLabel(issue)) continue
        const checked = yield* Effect.exit(closeIfMerged(deps, project, issue))
        if (Exit.isFailure(checked)) {
          yield* step(`${project.repo}#${issue.number} could not be checked for a merged pull request: ${failureLine(checked)}`)
        }
      }

      // Both gates are read every pass, so a conflict that ends is noticed even when no task runs.
      const builderGate = yield* gateFor(deps, project, "builder")
      yield* gateFor(deps, project, "judge")

      const ready = yield* deps.github.listIssues(project, STATUSES.ready, { assignedToMe: true })
      const changesRequested = yield* deps.github.listIssues(project, STATUSES.changesRequested, { assignedToMe: true })
      const queue = [...ready, ...changesRequested].sort((a, b) => a.number - b.number)
      yield* step(`${project.name}: ${queue.length} task(s) waiting`)
      if (builderGate.gate !== "start") {
        yield* step(`${gateLine(project, "builder", builderGate)}; no builder starts this pass`)
        continue
      }
      for (const issue of queue) {
        if (!hasTypeLabel(issue)) {
          yield* step(`${project.repo}#${issue.number} skipped: it carries no type:* label`)
          continue
        }
        const ran = yield* Effect.exit(executeTaskWith(deps, project, issue, { merge, resume: false }))
        if (Exit.isFailure(ran)) {
          yield* step(`${project.repo}#${issue.number} stopped: ${failureLine(ran)}`)
        }
      }
    }
  })

/** One pass over the project files on disk, then exit. */
export const scan = (merge: boolean) =>
  Effect.gen(function* () {
    const config = yield* Config
    const deps = yield* depsFromContext
    const projects = yield* config.projects
    yield* scanWith(deps, projects, merge)
  })

/**
 * Repeats the pass in this terminal until Ctrl+C. The pause starts once a pass is over, so two
 * passes never overlap, and project files are re-read every time.
 */
export const loop = (merge: boolean, intervalSeconds: number) =>
  Effect.gen(function* () {
    const config = yield* Config
    const deps = yield* depsFromContext
    yield* step(`loop: another pass every ${intervalSeconds} s, counted from the end of the previous one. Ctrl+C ends it.`)
    for (;;) {
      const pass = yield* Effect.exit(
        Effect.gen(function* () {
          const projects = yield* config.projects
          yield* scanWith(deps, projects, merge)
        }),
      )
      if (Exit.isFailure(pass)) {
        // A GitHub or network hiccup ends one pass, not the loop; the next pass tries again.
        yield* step(`that pass failed: ${failureLine(pass)}`)
      }
      yield* Effect.sleep(Duration.seconds(intervalSeconds))
    }
  })

export type ScanFailure = CommandFailed | ConfigError | IOException | TaskFailure
