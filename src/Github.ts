import { Context, Effect, Layer } from "effect"
import { ALL_STATUSES, claimLabels, RUNNER_COLOR, RUNNER_LABEL, STATUS_COLORS, type Issue, type Project, type Status } from "./Domain.ts"
import { attempt, CommandFailed, TaskError } from "./Errors.ts"
import { Process, type ProcessService } from "./Process.ts"

export interface GithubService {
  readonly syncLabels: (project: Project) => Effect.Effect<void, CommandFailed>
  readonly viewIssue: (project: Project, number: number) => Effect.Effect<Issue, CommandFailed | TaskError>
  readonly listIssues: (
    project: Project,
    status: Status,
    options?: { readonly assignedToMe?: boolean },
  ) => Effect.Effect<ReadonlyArray<Issue>, CommandFailed | TaskError>
  readonly addLabel: (project: Project, issue: Issue, label: string) => Effect.Effect<Issue, CommandFailed>
  readonly setStatus: (project: Project, issue: Issue, status: Status) => Effect.Effect<Issue, CommandFailed>
  /**
   * Moves the issue to status:in-progress, adds runner:alice-core, and removes every other status
   * and runner:* label. The runner label is created first when the repo does not have it.
   */
  readonly claim: (project: Project, issue: Issue) => Effect.Effect<Issue, CommandFailed>
  readonly commentOnIssue: (project: Project, number: number, body: string) => Effect.Effect<string, CommandFailed>
  readonly commentOnPullRequest: (project: Project, prUrl: string, body: string) => Effect.Effect<string, CommandFailed>
  readonly closeIssueNotPlanned: (project: Project, number: number) => Effect.Effect<void, CommandFailed>
  readonly createPullRequest: (
    project: Project,
    branch: string,
    base: string,
    title: string,
    body: string,
  ) => Effect.Effect<string, CommandFailed>
  readonly updatePullRequestBody: (project: Project, prUrl: string, body: string) => Effect.Effect<void, CommandFailed>
  readonly findOpenPullRequest: (project: Project, branch: string) => Effect.Effect<string | null, CommandFailed>
  /** True when a pull request from this branch was merged, no matter who merged it. */
  readonly pullRequestMerged: (project: Project, branch: string) => Effect.Effect<boolean, CommandFailed>
  readonly mergePullRequest: (project: Project, prUrl: string) => Effect.Effect<void, CommandFailed>
}

export const Github = Context.Service<GithubService>("alice-core/Github")

/** The subset of `gh ... --json` that this runner reads. */
type RawIssue = {
  readonly number: number
  readonly title: string
  readonly body: string
  readonly url: string
  readonly labels: ReadonlyArray<{ readonly name: string }>
  readonly state?: string
}

const toIssue = (raw: RawIssue): Issue => ({
  number: raw.number,
  title: raw.title,
  body: raw.body,
  url: raw.url,
  labels: raw.labels.map((label) => label.name),
})

const ISSUE_FIELDS = "number,title,body,url,labels"

export const live: Layer.Layer<GithubService, never, ProcessService> = Layer.effect(
  Github,
  Effect.gen(function* () {
    const process = yield* Process

    const gh = (args: ReadonlyArray<string>) => process.run(["gh", ...args])
    const ghJson = <A>(args: ReadonlyArray<string>, what: string): Effect.Effect<A, CommandFailed | TaskError> =>
      gh(args).pipe(
        Effect.flatMap((result) =>
          attempt(
            (cause) => new TaskError({ message: `The answer for ${what} is not JSON (${String(cause)})` }),
            () => JSON.parse(result.stdout) as A,
          ),
        ),
      )

    const viewIssue: GithubService["viewIssue"] = (project, number) =>
      ghJson<RawIssue>(
        ["issue", "view", String(number), "--repo", project.repo, "--json", `${ISSUE_FIELDS},state`],
        `#${number}`,
      ).pipe(
        Effect.flatMap((raw) =>
          raw.state === undefined || raw.state === "OPEN"
            ? Effect.succeed(toIssue(raw))
            : Effect.fail(new TaskError({ message: `#${number} is ${raw.state}, not open` })),
        ),
      )

    const listIssues: GithubService["listIssues"] = (project, status, options = {}) =>
      ghJson<ReadonlyArray<RawIssue>>(
        [
          "issue",
          "list",
          "--repo",
          project.repo,
          "--state",
          "open",
          "--label",
          status,
          ...(options.assignedToMe === true ? ["--assignee", "@me"] : []),
          "--json",
          ISSUE_FIELDS,
          "--limit",
          "100",
        ],
        `the ${status} list`,
      ).pipe(Effect.map((raw) => raw.map(toIssue).sort((a, b) => a.number - b.number)))

    const addLabel: GithubService["addLabel"] = (project, issue, label) =>
      gh(["issue", "edit", String(issue.number), "--repo", project.repo, "--add-label", label]).pipe(
        Effect.as({ ...issue, labels: [...issue.labels, label] }),
      )

    const setStatus: GithubService["setStatus"] = (project, issue, status) => {
      const remove = issue.labels.filter((label) => label.startsWith("status:") && label !== status)
      return gh([
        "issue",
        "edit",
        String(issue.number),
        "--repo",
        project.repo,
        "--add-label",
        status,
        ...remove.flatMap((label) => ["--remove-label", label]),
      ]).pipe(Effect.as({ ...issue, labels: [...issue.labels.filter((label) => !label.startsWith("status:")), status] }))
    }

    const ensureRunnerLabel = (project: Project): Effect.Effect<void, CommandFailed> =>
      gh(["label", "list", "--repo", project.repo, "--search", RUNNER_LABEL, "--json", "name", "--jq", ".[].name"]).pipe(
        Effect.flatMap((result) =>
          result.stdout.split("\n").includes(RUNNER_LABEL)
            ? Effect.void
            : gh(["label", "create", RUNNER_LABEL, "--repo", project.repo, "--color", RUNNER_COLOR]).pipe(Effect.asVoid),
        ),
      )

    const claim: GithubService["claim"] = (project, issue) =>
      Effect.gen(function* () {
        yield* ensureRunnerLabel(project)
        const labels = claimLabels(issue.labels)
        yield* gh([
          "issue",
          "edit",
          String(issue.number),
          "--repo",
          project.repo,
          "--add-label",
          labels.add.join(","),
          ...labels.remove.flatMap((label) => ["--remove-label", label]),
        ])
        return { ...issue, labels: labels.after }
      })

    const commentOnIssue: GithubService["commentOnIssue"] = (project, number, body) =>
      process
        .run(["gh", "issue", "comment", String(number), "--repo", project.repo, "--body-file", "-"], { input: body })
        .pipe(Effect.map((result) => result.stdout))

    const commentOnPullRequest: GithubService["commentOnPullRequest"] = (project, prUrl, body) =>
      process
        .run(["gh", "pr", "comment", prUrl, "--repo", project.repo, "--body-file", "-"], { input: body })
        .pipe(Effect.map((result) => result.stdout))

    const createPullRequest: GithubService["createPullRequest"] = (project, branch, base, title, body) =>
      process
        .run(
          [
            "gh",
            "pr",
            "create",
            "--repo",
            project.repo,
            "--base",
            base,
            "--head",
            branch,
            "--title",
            title,
            "--body-file",
            "-",
          ],
          { input: body },
        )
        .pipe(Effect.map((result) => result.stdout))

    const oneUrl = (args: ReadonlyArray<string>): Effect.Effect<string | null, CommandFailed> =>
      gh(args).pipe(Effect.map((result) => (result.stdout === "" ? null : result.stdout)))

    const syncLabels: GithubService["syncLabels"] = (project) =>
      Effect.gen(function* () {
        for (const status of ALL_STATUSES) {
          yield* gh(["label", "create", status, "--repo", project.repo, "--color", STATUS_COLORS[status], "--force"])
        }
        yield* gh(["label", "create", RUNNER_LABEL, "--repo", project.repo, "--color", RUNNER_COLOR, "--force"])
        for (const kind of project.taskTypes) {
          yield* gh(["label", "create", `type:${kind}`, "--repo", project.repo, "--color", "c5def5", "--force"])
        }
        for (const branch of project.otherBaseBranches) {
          yield* gh(["label", "create", `base:${branch}`, "--repo", project.repo, "--color", "f9d0c4", "--force"])
        }
      })

    return {
      syncLabels,
      viewIssue,
      listIssues,
      addLabel,
      setStatus,
      claim,
      commentOnIssue,
      commentOnPullRequest,
      closeIssueNotPlanned: (project, number) =>
        gh(["issue", "close", String(number), "--repo", project.repo, "--reason", "not planned"]).pipe(
          Effect.asVoid,
        ),
      createPullRequest,
      updatePullRequestBody: (project, prUrl, body) =>
        process
          .run(["gh", "pr", "edit", prUrl, "--repo", project.repo, "--body-file", "-"], { input: body })
          .pipe(Effect.asVoid),
      findOpenPullRequest: (project, branch) =>
        oneUrl(["pr", "list", "--repo", project.repo, "--head", branch, "--state", "open", "--json", "url", "--jq", ".[0].url // empty"]),
      pullRequestMerged: (project, branch) =>
        oneUrl(["pr", "list", "--repo", project.repo, "--head", branch, "--state", "merged", "--json", "url", "--jq", ".[0].url // empty"]).pipe(
          Effect.map((url) => url !== null),
        ),
      mergePullRequest: (project, prUrl) =>
        gh(["pr", "merge", prUrl, "--repo", project.repo, "--merge"]).pipe(Effect.asVoid),
    }
  }),
)
