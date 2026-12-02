import { Cause, Console, Effect, Exit } from "effect"
import { join } from "node:path"
import { WORKTREES_DIR } from "./Config.ts"
import {
  baseBranch as baseBranchOf,
  branchName as branchNameOf,
  hasTypeLabel,
  MAX_REVIEW_ROUNDS,
  NO_CHANGE_MARKER,
  opensWith,
  OWNER_DECISION_MARKER,
  REVIEW_MARKER,
  STATUSES,
  taskType as taskTypeOf,
  type Issue,
  type Project,
  type Review,
} from "./Domain.ts"
import {
  AgentFailed,
  attempt,
  CommandFailed,
  ConfigError,
  IOException,
  message,
  NotifyFailed,
  TaskError,
} from "./Errors.ts"
import type { FileSystemService } from "./FileSystem.ts"
import { FileSystem } from "./FileSystem.ts"
import type { GithubService } from "./Github.ts"
import { Github } from "./Github.ts"
import { logPathFor, parseVerdict, Pi, BUILDER_TOOLS, JUDGE_TOOLS, type AgentResult, type PiService } from "./Pi.ts"
import type { ProcessService } from "./Process.ts"
import { Process } from "./Process.ts"
import type { NotifyService } from "./Telegram.ts"
import { Notify } from "./Telegram.ts"
import { gate, plural, readPeer, readSwitches, type Gate, type Role } from "./Switches.ts"

/** The services a task needs, as plain values, so a test can hand over fakes. */
export interface Deps {
  readonly github: GithubService
  readonly pi: PiService
  readonly process: ProcessService
  readonly fs: FileSystemService
  readonly notify: NotifyService
  /**
   * Gate conflicts already announced on Telegram, as "<project>/<role>". It only decides whether a
   * note goes out (one when a conflict starts, one when it ends), never what the runner does.
   */
  readonly conflicts: Set<string>
}

/** Fresh memory for `Deps.conflicts`. */
export const noConflicts = (): Set<string> => new Set<string>()

export type TaskFailure = TaskError | CommandFailed | ConfigError | IOException | AgentFailed | NotifyFailed

export interface RunOptions {
  /** Merge the pull request when the judge accepts, instead of leaving it to the owner. */
  readonly merge: boolean
  /** Pick up a task that a stopped run left at status:in-progress. */
  readonly resume: boolean
}

/** Prints one timestamped line. The only user-facing output of a run. */
export const step = (line: string): Effect.Effect<void> =>
  Effect.flatMap(Effect.sync(() => new Date().toLocaleTimeString("en-GB")), (clock) => Console.log(`[${clock}] ${line}`))

const check = <A>(evaluate: () => A): Effect.Effect<A, TaskError> =>
  attempt((cause) => new TaskError({ message: message(cause) }), evaluate)

const bullets = (items: ReadonlyArray<string>): string => items.map((item) => `- ${item}`).join("\n")

/** The issue, the house rules, and the bar every task has to clear. Shared by both briefs. */
const issueBlock = (project: Project, issue: Issue): ReadonlyArray<string> => [
  `### #${issue.number} — ${issue.title}`,
  `Kind: ${taskTypeOf(issue)}`,
  "",
  issue.body,
  "",
  "### House rules",
  bullets(project.rules),
  "",
  "### The bar for every task here",
  bullets(project.acceptanceCriteria),
]

export const builderBrief = (
  project: Project,
  issue: Issue,
  feedback: string | null,
  conflicts: ReadonlyArray<string>,
  changesRequested = false,
): string => {
  const lines = [
    `You are the builder on "${project.name}". The change you are asked for belongs to this worktree;`,
    "nothing else does.",
    "",
    ...issueBlock(project, issue),
  ]

  if (changesRequested) {
    lines.push(
      "",
      "### A reviewer asked for changes",
      "A pull request for this task is already open on this branch, and a reviewer asked for changes on it.",
      `Before you change anything, read the newest review and its comments with \`gh\` (for example`,
      "`gh pr view --comments` and `gh api repos/{owner}/{repo}/pulls/<number>/reviews`). Then address every point.",
    )
  }

  if (feedback !== null) {
    lines.push(
      "",
      "### Why the last attempt was sent back",
      "An earlier attempt is already on this branch. It was not accepted; this is what it missed:",
      "",
      feedback,
    )
  }

  if (conflicts.length > 0) {
    lines.push(
      "",
      "### A merge is waiting for you",
      "The base branch was pulled into this branch and these paths disagree:",
      bullets(conflicts),
      "Settle them so both intentions survive, then close the merge with `git commit --no-edit`.",
      "Do not start the merge over and do not rebase.",
    )
  }

  lines.push(
    "",
    "### Closing the round",
    "- Commit on the branch you are on, conventional messages, as many commits as the work needs.",
    "- No push, no pull request, no branch switch: the runner does all three.",
    "- Do not rewrite what is already on the branch. Corrections are new commits, never an amend, a squash, or a rebase.",
    "- Stay inside this worktree. Deploys, migrations against a non-local database, credentials, and cloud",
    "  resources are out of scope; describe any such step under `## Verification` for the owner.",
    `- Nothing to do (already satisfied, or not applicable)? Make no commit, and open your last message with the`,
    `  exact word \`${NO_CHANGE_MARKER}\` followed by the argument, with evidence.`,
    `- Blocked on a decision only the owner can make? Make no commit, open your last message with exactly`,
    `  \`${OWNER_DECISION_MARKER}\`, and set out the blocker, the options, and your recommendation.`,
    "- Your last message is copied verbatim into the pull request body. Write it in English under two headings:",
    "  `## Summary` (the reason, then the concrete changes) and `## Verification` (what you ran, the outcome,",
    "  and what you deliberately did not run). Never mention an assistant, a model, or an agent.",
    "- On a later attempt that same message replaces the body. If only the text was wrong, send the body and",
    "  skip the commit.",
  )
  return lines.join("\n")
}

export const judgeBrief = (project: Project, issue: Issue, base: string): string =>
  [
    `You are judging one attempt at a task in "${project.name}". The branch to judge is checked out here.`,
    `Hold it against every criterion: the house ones and the ones written on the issue. Read the change with`,
    `\`git diff origin/${base}...HEAD\`, open the files, and run whatever a criterion names.`,
    "Also read the pull request body with `gh pr view`.",
    "",
    "You are read-only. No edits, no commits, no branch switch.",
    "What is already pushed is final, because nothing here force-pushes. Never ask for an amend, a reword, a",
    "squash, or a rebase; a weak commit message is worth a note in `summary`, not a rejection on its own.",
    "",
    ...issueBlock(project, issue),
    "",
    "### How to answer",
    "Send exactly one JSON object, with no prose and no code fence:",
    '{"pass": false, "criteria": [{"criterion": "...", "met": false, "evidence": "..."}], "summary": "..."}',
    "- `pass` is true only when nothing at all is missing.",
    "- `evidence` is a command together with its output, or a file and a line number.",
    "- `summary` is the note the builder will work from when `pass` is false.",
  ].join("\n")

export const verdictComment = (review: Review): string =>
  [
    REVIEW_MARKER,
    review.pass ? "Verdict: **pass**" : "Verdict: **changes requested**",
    "",
    ...review.criteria.map((item) => `- ${item.met ? "met" : "missing"}: ${item.criterion}\n  ${item.evidence}`),
    "",
    review.summary,
  ].join("\n")

const worktreeOf = (project: Project, issue: Issue, role: "builder" | "judge"): string =>
  join(WORKTREES_DIR, `${project.name}-${issue.number}-${role}`)

const git = (deps: Deps, where: string, args: ReadonlyArray<string>) =>
  deps.process.run(["git", "-C", where, ...args])

const dropWorktree = (deps: Deps, project: Project, path: string): Effect.Effect<void, CommandFailed> =>
  deps.fs.exists(path).pipe(
    Effect.flatMap((present) =>
      present ? git(deps, project.localPath, ["worktree", "remove", "--force", path]).pipe(Effect.asVoid) : Effect.void,
    ),
    Effect.flatMap(() => git(deps, project.localPath, ["worktree", "prune"]).pipe(Effect.asVoid)),
  )

const branchIsPushed = (deps: Deps, project: Project, branch: string): Effect.Effect<boolean, CommandFailed> =>
  git(deps, project.localPath, ["ls-remote", "--heads", "origin", branch]).pipe(
    Effect.map((result) => result.stdout !== ""),
  )

/** Pulls origin/<base> into the worktree and reports the paths that clash, if any. */
const foldInBase = (deps: Deps, where: string, base: string): Effect.Effect<ReadonlyArray<string>, CommandFailed | TaskError> =>
  deps.process.attempt(["git", "-C", where, "merge", "--no-edit", `origin/${base}`]).pipe(
    Effect.flatMap((merge) => {
      if (merge.exitCode === 0) return Effect.succeed<ReadonlyArray<string>>([])
      return git(deps, where, ["diff", "--name-only", "--diff-filter=U"]).pipe(
        Effect.flatMap((clash) =>
          clash.stdout === ""
            ? Effect.fail(new TaskError({ message: `Merging origin/${base} failed, yet no path is in conflict:\n${merge.stderr}` }))
            : Effect.succeed(clash.stdout.split("\n")),
        ),
      )
    }),
  )

type RoundResult = { readonly _tag: "Pr"; readonly prUrl: string } | { readonly _tag: "Finished" }

/** One builder attempt: commits on the task branch, pushes it, and makes sure a PR exists. */
const builderRound = (
  deps: Deps,
  project: Project,
  issue: Issue,
  branch: string,
  base: string,
  feedback: string | null,
  changesRequested: boolean,
): Effect.Effect<RoundResult, TaskFailure> => {
  const path = worktreeOf(project, issue, "builder")
  return Effect.gen(function* () {
    // A worktree abandoned by an earlier crash is thrown away before a new one is cut.
    yield* dropWorktree(deps, project, path).pipe(Effect.ignore)

    // A branch that exists on the remote carries earlier attempts; the round continues it.
    const continuing = yield* branchIsPushed(deps, project, branch)
    const from = continuing ? branch : base
    yield* git(deps, project.localPath, ["fetch", "origin", base, from])
    yield* deps.fs.mkdirp(WORKTREES_DIR)
    yield* git(deps, project.localPath, ["worktree", "add", "-B", branch, path, `origin/${from}`])
    const conflicts = continuing ? yield* foldInBase(deps, path, base) : []
    yield* step(`builder ${project.builderModel} at ${path}${continuing ? ", on the branch that is already pushed" : ""}`)

    const built: AgentResult = yield* deps.pi.run({
      role: "builder",
      prompt: builderBrief(project, issue, feedback, conflicts, changesRequested),
      model: project.builderModel,
      cwd: path,
      tools: BUILDER_TOOLS,
      extraArgs: project.builderArgs,
      logPath: logPathFor(project, issue, "builder"),
    })
    const body = built.text
    const commits = Number((yield* git(deps, path, ["rev-list", "--count", `origin/${from}..HEAD`])).stdout)
    const openPr = yield* deps.github.findOpenPullRequest(project, branch)

    if (commits === 0 && openPr === null) {
      if (opensWith(body, NO_CHANGE_MARKER)) {
        const why = body.trim().slice(NO_CHANGE_MARKER.length).trim()
        yield* deps.github.setStatus(project, issue, STATUSES.done)
        yield* deps.github.commentOnIssue(project, issue.number, `Not needed.\n\n${why}`)
        yield* deps.github.closeIssueNotPlanned(project, issue.number)
        yield* step("nothing to change: issue closed as not planned")
        yield* deps.notify.send(`✅ ${project.repo}#${issue.number} needed no change\n${issue.url}`).pipe(Effect.ignore)
        return { _tag: "Finished" } as const
      }
      if (opensWith(body, OWNER_DECISION_MARKER)) {
        const question = body.trim().slice(OWNER_DECISION_MARKER.length).trim()
        yield* deps.github.setStatus(project, issue, STATUSES.blocked)
        yield* deps.github.commentOnIssue(project, issue.number, `A decision is needed.\n\n${question}`)
        yield* step("the builder is waiting for your decision; see the issue comment")
        yield* deps.notify
          .send(`❓ ${project.repo}#${issue.number} needs a decision from you\n${question.slice(0, 300)}\n${issue.url}`)
          .pipe(Effect.ignore)
        return { _tag: "Finished" } as const
      }
      return yield* Effect.fail(
        new TaskError({ message: `No commit and no signal in the builder's last message:\n\n${body}` }),
      )
    }

    if (continuing) {
      const intact = yield* deps.process.attempt([
        "git",
        "-C",
        path,
        "merge-base",
        "--is-ancestor",
        `origin/${branch}`,
        "HEAD",
      ])
      if (intact.exitCode !== 0) {
        return yield* Effect.fail(
          new TaskError({ message: "The builder rewrote commits that are already pushed, and this runner never force-pushes." }),
        )
      }
    }
    if (commits > 0) yield* git(deps, path, ["push", "-u", "origin", branch])

    const prBody = `${body}\n\nCloses #${issue.number}`
    let prUrl = openPr
    if (prUrl !== null) {
      yield* deps.github.updatePullRequestBody(project, prUrl, prBody)
    } else {
      const subjects = yield* git(deps, path, ["log", "--reverse", "--format=%s", `origin/${from}..HEAD`])
      const title = subjects.stdout.split("\n")[0] ?? issue.title
      prUrl = yield* deps.github.createPullRequest(project, branch, base, title, prBody)
    }
    yield* step(`builder finished with ${commits} commit(s), pull request at ${prUrl}`)
    return { _tag: "Pr", prUrl } as const
  }).pipe(Effect.ensuring(dropWorktree(deps, project, path).pipe(Effect.ignore)))
}

interface Judged {
  readonly review: Review
  readonly comment: string
  readonly commentUrl: string
}

/** The judge gets a clean checkout of the pushed branch and never sees the builder's worktree. */
const judgeRound = (
  deps: Deps,
  project: Project,
  issue: Issue,
  branch: string,
  base: string,
  prUrl: string,
): Effect.Effect<Judged, TaskFailure> => {
  const path = worktreeOf(project, issue, "judge")
  return Effect.gen(function* () {
    yield* dropWorktree(deps, project, path).pipe(Effect.ignore)
    yield* git(deps, project.localPath, ["fetch", "origin", base, branch])
    yield* deps.fs.mkdirp(WORKTREES_DIR)
    yield* git(deps, project.localPath, ["worktree", "add", "--detach", path, `origin/${branch}`])
    yield* step(`judge ${project.judgeModel} at ${path}`)

    const judged = yield* deps.pi.run({
      role: "judge",
      prompt: judgeBrief(project, issue, base),
      model: project.judgeModel,
      cwd: path,
      tools: JUDGE_TOOLS,
      extraArgs: project.judgeArgs,
      logPath: logPathFor(project, issue, "judge"),
    })
    const review = yield* parseVerdict(judged.text)
    const comment = verdictComment(review)
    const commentUrl = yield* deps.github.commentOnIssue(project, issue.number, comment)
    yield* deps.github.commentOnPullRequest(project, prUrl, `The verdict lives on the issue: ${commentUrl}\n\n${comment}`)
    for (const item of review.criteria) {
      yield* step(`  ${item.met ? "met" : "missing"}: ${item.criterion}`)
    }
    return { review, comment, commentUrl }
  }).pipe(Effect.ensuring(dropWorktree(deps, project, path).pipe(Effect.ignore)))
}

/**
 * A pull request the owner merged by hand no longer has anything to do, but nothing in the runner
 * would notice. This closes that gap, and also stops `--resume` from starting a builder on a
 * branch that is already in the base.
 */
export const closeIfMerged = (
  deps: Deps,
  project: Project,
  issue: Issue,
): Effect.Effect<boolean, TaskFailure> =>
  Effect.gen(function* () {
    if (!issue.labels.includes(STATUSES.inReview)) return false
    if (!hasTypeLabel(issue)) return false
    const branch = yield* check(() => branchNameOf(issue))
    const merged = yield* deps.github.pullRequestMerged(project, branch)
    if (!merged) return false
    yield* deps.github.setStatus(project, issue, STATUSES.done)
    yield* step(`${project.repo}#${issue.number} was merged already: marked done`)
    yield* deps.notify.send(`🧹 ${project.repo}#${issue.number} was merged already, task closed\n${issue.url}`).pipe(Effect.ignore)
    return true
  })

export interface GateResult {
  readonly gate: Gate
  /** The peer's name, when a peer.json exists. */
  readonly peer: string | null
}

/** One line that says why a role does not start. Empty for "start". */
export const gateLine = (project: Project, role: Role, result: GateResult): string => {
  const peer = result.peer ?? "the peer"
  switch (result.gate) {
    case "start":
      return ""
    case "paused":
      return `${project.name}: ${plural(role)} are paused`
    case "peer":
      return `${project.name}: ${plural(role)} are paused here and on for ${peer}, so ${peer} runs them`
    case "conflict":
      return `${project.name}: ${role} conflict, ${plural(role)} are on here and for ${peer} (or its switches cannot be read); no ${role} starts until one side pauses them`
  }
}

/**
 * Reads both switch files and decides whether this runner may start the role. A conflict prints
 * one line every time it is seen, and sends one Telegram note when it starts and one when it ends.
 */
export const gateFor = (
  deps: Deps,
  project: Project,
  role: Role,
): Effect.Effect<GateResult, ConfigError | IOException> =>
  Effect.gen(function* () {
    const own = yield* readSwitches(deps.fs)
    const peer = yield* readPeer(deps.fs)
    const result: GateResult = { gate: gate(own, peer, project.name, role), peer: peer?.name ?? null }
    const key = `${project.name}/${role}`
    if (result.gate === "conflict") {
      const line = gateLine(project, role, result)
      yield* step(line)
      if (!deps.conflicts.has(key)) {
        deps.conflicts.add(key)
        yield* deps.notify.send(`⚠️ ${project.repo}: ${line}`).pipe(Effect.ignore)
      }
    } else if (deps.conflicts.has(key)) {
      deps.conflicts.delete(key)
      yield* deps.notify
        .send(`✅ ${project.repo}: the ${role} conflict with ${result.peer ?? "the peer"} is over (${result.gate})`)
        .pipe(Effect.ignore)
    }
    return result
  })

/** Everything that reports a failure is best effort; the original error is what escapes. */
const reportFailure = (deps: Deps, project: Project, issue: Issue, error: unknown): Effect.Effect<void> =>
  Effect.gen(function* () {
    yield* deps.github.setStatus(project, issue, STATUSES.failed).pipe(Effect.ignore)
    yield* deps.github
      .commentOnIssue(project, issue.number, `The run stopped.\n\n${message(error).slice(0, 3000)}`)
      .pipe(Effect.ignore)
    yield* deps.notify
      .send(`❌ ${project.repo}#${issue.number} stopped\n${message(error).slice(0, 500)}\n${issue.url}`)
      .pipe(Effect.ignore)
  })

export const executeTaskWith = (
  deps: Deps,
  project: Project,
  listed: Issue,
  options: RunOptions,
): Effect.Effect<void, TaskFailure> =>
  Effect.gen(function* () {
    let issue = listed
    const kind = yield* check(() => taskTypeOf(issue))
    if (!project.taskTypes.includes(kind)) {
      return yield* Effect.fail(
        new TaskError({ message: `"${kind}" is not a task kind here. Known: ${project.taskTypes.join(", ")}` }),
      )
    }
    if (issue.labels.includes(STATUSES.done)) {
      return yield* Effect.fail(new TaskError({ message: `#${issue.number} is already done.` }))
    }
    if (issue.labels.includes(STATUSES.inProgress) && !options.resume) {
      return yield* Effect.fail(
        new TaskError({ message: `#${issue.number} still looks busy (${STATUSES.inProgress}); add --resume if that run is gone.` }),
      )
    }
    const branch = yield* check(() => branchNameOf(issue))
    const base = yield* check(() => baseBranchOf(project, issue))

    // Nothing is started when the work already landed.
    if (yield* closeIfMerged(deps, project, issue)) return

    const builderGate = yield* gateFor(deps, project, "builder")
    if (builderGate.gate !== "start") {
      return yield* Effect.fail(
        new TaskError({ message: `No builder starts for #${issue.number}. ${gateLine(project, "builder", builderGate)}` }),
      )
    }

    // Labels may have moved since the issue was listed; the claim goes by what is on it now.
    const fresh = yield* deps.github.viewIssue(project, issue.number)
    const claimable =
      fresh.labels.includes(STATUSES.ready) ||
      fresh.labels.includes(STATUSES.changesRequested) ||
      (options.resume && fresh.labels.includes(STATUSES.inProgress))
    if (!claimable) {
      const current = fresh.labels.filter((label) => label.startsWith("status:")).join(", ") || "no status label"
      yield* step(`${project.repo}#${issue.number} not claimed: it now carries ${current}`)
      return
    }
    const changesRequested = fresh.labels.includes(STATUSES.changesRequested)

    yield* step(`${project.repo}#${issue.number} — ${issue.title}`)
    yield* step(`branch ${branch}, cut from ${base}`)
    issue = yield* deps.github.claim(project, fresh)
    yield* deps.notify
      .send(
        `▶️ ${project.repo}#${issue.number} started (builder ${project.builderModel}, judge ${project.judgeModel})\n${issue.title}\n${issue.url}`,
      )
      .pipe(Effect.ignore)

    const rounds = Effect.gen(function* () {
      let feedback: string | null = null
      for (let attempt = 1; attempt <= MAX_REVIEW_ROUNDS; attempt++) {
        yield* step(`attempt ${attempt} of ${MAX_REVIEW_ROUNDS}`)
        const built: RoundResult = yield* builderRound(deps, project, issue, branch, base, feedback, changesRequested)
        if (built._tag === "Finished") return
        yield* deps.github.setStatus(project, issue, STATUSES.inReview)

        const judgeGate = yield* gateFor(deps, project, "judge")
        if (judgeGate.gate !== "start") {
          yield* step(`no judge here, left at ${STATUSES.inReview}: ${built.prUrl}`)
          if (judgeGate.gate === "peer") {
            yield* deps.notify
              .send(`👀 ${project.repo}#${issue.number} waiting for the ${judgeGate.peer ?? "peer"} review\n${built.prUrl}`)
              .pipe(Effect.ignore)
          } else if (judgeGate.gate === "paused") {
            yield* deps.notify
              .send(`⏸️ ${project.repo}#${issue.number} judges paused, left at ${STATUSES.inReview}\n${built.prUrl}`)
              .pipe(Effect.ignore)
          }
          return
        }
        const judged: Judged = yield* judgeRound(deps, project, issue, branch, base, built.prUrl)

        if (judged.review.pass) {
          if (options.merge) {
            yield* deps.github.mergePullRequest(project, built.prUrl)
            yield* deps.github.setStatus(project, issue, STATUSES.done)
            yield* step(`accepted and merged: ${built.prUrl}`)
            yield* deps.notify
              .send(`✅ ${project.repo}#${issue.number} accepted and merged\n${built.prUrl}\nVerdict: ${judged.commentUrl}`)
              .pipe(Effect.ignore)
          } else {
            yield* step(`accepted, waiting for you: ${built.prUrl}`)
            yield* deps.notify
              .send(
                `✅ ${project.repo}#${issue.number} accepted, pull request is yours to merge\n${built.prUrl}\nVerdict: ${judged.commentUrl}`,
              )
              .pipe(Effect.ignore)
          }
          return
        }

        if (attempt === MAX_REVIEW_ROUNDS) {
          yield* deps.github.setStatus(project, issue, STATUSES.blocked)
          yield* step(`parked after ${attempt} rejections: ${built.prUrl}`)
          yield* deps.notify
            .send(
              `⛔ ${project.repo}#${issue.number} parked after ${attempt} rejections\n${built.prUrl}\nVerdict: ${judged.commentUrl}`,
            )
            .pipe(Effect.ignore)
          return
        }

        yield* step(`sent back: ${judged.review.summary.slice(0, 200)}`)
        yield* deps.notify
          .send(
            `🔁 ${project.repo}#${issue.number} attempt ${attempt} of ${MAX_REVIEW_ROUNDS} was rejected, another one starts\n${judged.review.summary.slice(0, 500)}\n${built.prUrl}`,
          )
          .pipe(Effect.ignore)
        yield* deps.github.setStatus(project, issue, STATUSES.inProgress)
        feedback = judged.comment
      }
    })

    const finished = yield* Effect.exit(rounds)
    if (Exit.isSuccess(finished)) return
    const error = Cause.squash(finished.cause)
    yield* reportFailure(deps, project, issue, error)
    yield* step(`stopped: ${message(error).split("\n")[0] ?? ""}`)
    return yield* Effect.fail(error as TaskFailure)
  })

/** The same program, with the six services taken from the context. */
export const executeTask = (
  project: Project,
  issue: Issue,
  options: RunOptions,
): Effect.Effect<void, TaskFailure, GithubService | PiService | ProcessService | FileSystemService | NotifyService> =>
  Effect.gen(function* () {
    const deps: Deps = {
      github: yield* Github,
      pi: yield* Pi,
      process: yield* Process,
      fs: yield* FileSystem,
      notify: yield* Notify,
      conflicts: noConflicts(),
    }
    return yield* executeTaskWith(deps, project, issue, options)
  })
