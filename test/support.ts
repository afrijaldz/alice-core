import { Effect, Stream } from "effect"
import type { Issue, Project, Review, Status } from "../src/Domain.ts"
import { claimLabels, STATUSES } from "../src/Domain.ts"
import { CommandFailed, IOException } from "../src/Errors.ts"
import type { FileSystemService } from "../src/FileSystem.ts"
import type { GithubService } from "../src/Github.ts"
import type { AgentRequest, AgentResult, PiService } from "../src/Pi.ts"
import type { AttemptResult, CommandResult, ProcessService } from "../src/Process.ts"
import type { Deps } from "../src/Task.ts"
import type { NotifyService } from "../src/Telegram.ts"

export const project: Project = {
  name: "demo",
  repo: "owner/demo",
  localPath: "/repo",
  baseBranch: "main",
  otherBaseBranches: ["dev"],
  builderModel: "builder-model",
  judgeModel: "judge-model",
  builderArgs: [],
  judgeArgs: [],
  rules: ["Follow AGENTS.md."],
  acceptanceCriteria: ["It builds."],
  taskTypes: ["feature", "fix", "docs"],
}

export const issue = (labels: ReadonlyArray<string>): Issue => ({
  number: 12,
  title: "Add the CSV export!",
  body: "Export rows.",
  url: "https://github.com/owner/demo/issues/12",
  labels,
})

export const review = (pass: boolean, summary = pass ? "All good." : "The export misses the header."): Review => ({
  pass,
  criteria: [{ criterion: "It builds.", met: pass, evidence: "bun run build -> ok" }],
  summary,
})

/**
 * A GitHub stub that records every call, in order. `view` is what a fresh read of an issue shows;
 * by default a status:ready feature with the number asked for.
 */
export const githubStub = (
  options: { merged?: boolean; openPr?: string | null; view?: (number: number) => Issue } = {},
) => {
  const statuses: Array<Status> = []
  const claims: Array<{ number: number; labels: ReadonlyArray<string> }> = []
  const comments: Array<string> = []
  const merges: Array<string> = []
  const prBodies: Array<string> = []
  const service: GithubService = {
    syncLabels: () => Effect.void,
    viewIssue: (_project, number) =>
      Effect.succeed(options.view?.(number) ?? { ...issue(["type:feature", STATUSES.ready]), number }),
    listIssues: () => Effect.succeed([]),
    addLabel: (_project, current, label) => Effect.succeed({ ...current, labels: [...current.labels, label] }),
    setStatus: (_project, current, status) => {
      statuses.push(status)
      return Effect.succeed({
        ...current,
        labels: [...current.labels.filter((label) => !label.startsWith("status:")), status],
      })
    },
    claim: (_project, current) => {
      statuses.push(STATUSES.inProgress)
      const labels = claimLabels(current.labels).after
      claims.push({ number: current.number, labels })
      return Effect.succeed({ ...current, labels })
    },
    commentOnIssue: (_project, _number, body) => {
      comments.push(body)
      return Effect.succeed("https://github.com/owner/demo/issues/12#issuecomment-1")
    },
    commentOnPullRequest: () => Effect.succeed("https://github.com/owner/demo/pull/7#issuecomment-2"),
    closeIssueNotPlanned: () => Effect.void,
    createPullRequest: (_project, _branch, _base, _title, body) => {
      prBodies.push(body)
      return Effect.succeed("https://github.com/owner/demo/pull/7")
    },
    updatePullRequestBody: (_project, _prUrl, body) => {
      prBodies.push(body)
      return Effect.void
    },
    findOpenPullRequest: () => Effect.succeed(options.openPr ?? null),
    pullRequestMerged: () => Effect.succeed(options.merged ?? false),
    mergePullRequest: (_project, prUrl) => {
      merges.push(prUrl)
      return Effect.void
    },
  }
  return { service, statuses, comments, merges, prBodies, claims }
}

/** A pi stub: one canned answer per builder or judge run, in order. */
export const piStub = (answers: ReadonlyArray<string>) => {
  const requests: Array<AgentRequest> = []
  const service: PiService = {
    run: (request) => {
      requests.push(request)
      const answer = answers[requests.length - 1]
      if (answer === undefined) {
        return Effect.fail(
          new CommandFailed({ message: "no answer left in the stub", command: ["pi"], exitCode: 1, stderr: "" }),
        )
      }
      const result: AgentResult = { text: answer, turns: 1 }
      return Effect.succeed(result)
    },
  }
  return { service, requests }
}

/** A process stub that answers git commands from a matcher and records them. */
const defaultAnswer = (command: ReadonlyArray<string>): AttemptResult =>
  // A builder attempt that committed: `git rev-list --count` is the only number that matters.
  command.includes("rev-list") ? { exitCode: 0, stdout: "1", stderr: "" } : { exitCode: 0, stdout: "", stderr: "" }

export const processStub = (answer: (command: ReadonlyArray<string>) => AttemptResult = defaultAnswer) => {
  const calls: Array<string> = []
  const record = (command: ReadonlyArray<string>) => {
    calls.push(command.join(" "))
    return answer(command)
  }
  const service: ProcessService = {
    attempt: (command) => Effect.sync(() => record(command)),
    run: (command) => {
      const result = record(command)
      return result.exitCode === 0
        ? Effect.succeed<CommandResult>({ stdout: result.stdout, stderr: result.stderr })
        : Effect.fail(
            new CommandFailed({
              message: `stub failed: ${command.join(" ")}`,
              command,
              exitCode: result.exitCode,
              stderr: result.stderr,
            }),
          )
    },
    lines: () => Stream.empty,
  }
  return { service, calls }
}

/** An in-memory file system: only the paths and files put into it exist. */
export const fileSystemStub = (existing: ReadonlyArray<string> = [], initial: Readonly<Record<string, string>> = {}) => {
  const paths = new Set<string>([...existing, ...Object.keys(initial)])
  const files = new Map<string, string>(Object.entries(initial))
  const service: FileSystemService = {
    readFile: (path) => {
      const contents = files.get(path)
      return contents === undefined
        ? Effect.fail(new IOException({ message: `read ${path}: no such file` }))
        : Effect.succeed(contents)
    },
    writeFile: (path, contents) =>
      Effect.sync(() => {
        files.set(path, contents)
        paths.add(path)
      }),
    appendFile: () => Effect.void,
    exists: (path) => Effect.sync(() => paths.has(path)),
    isDirectory: (path) => Effect.sync(() => paths.has(path)),
    mkdirp: (path) => Effect.sync(() => void paths.add(path)),
    remove: (path) => Effect.sync(() => void paths.delete(path)),
    readDir: () => Effect.succeed([]),
  }
  return { service, paths, files }
}

export const notifyStub = () => {
  const messages: Array<string> = []
  const service: NotifyService = {
    send: (text) =>
      Effect.sync(() => {
        messages.push(text)
      }),
  }
  return { service, messages }
}

export const deps = (overrides: Partial<Deps> = {}): Deps => ({
  github: githubStub().service,
  pi: piStub([]).service,
  process: processStub().service,
  fs: fileSystemStub().service,
  notify: notifyStub().service,
  conflicts: new Set<string>(),
  ...overrides,
})
