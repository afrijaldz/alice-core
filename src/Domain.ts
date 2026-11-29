import { Schema } from "effect"

/** The six states a task can be in. One at a time, and the label is the only record of it. */
export const STATUSES = {
  ready: "status:ready",
  inProgress: "status:in-progress",
  inReview: "status:in-review",
  blocked: "status:blocked",
  failed: "status:failed",
  done: "status:done",
} as const

export type Status = (typeof STATUSES)[keyof typeof STATUSES]

export const ALL_STATUSES: ReadonlyArray<Status> = Object.values(STATUSES)

export const STATUS_COLORS: Readonly<Record<Status, string>> = {
  "status:ready": "0e8a16",
  "status:in-progress": "fbca04",
  "status:in-review": "1d76db",
  "status:blocked": "b60205",
  "status:failed": "000000",
  "status:done": "5319e7",
}

/** Rejections allowed before the task is parked at status:blocked. */
export const MAX_REVIEW_ROUNDS = 3

/** Opening line the builder uses to say the task is already satisfied. */
export const NO_CHANGE_MARKER = "NO_CHANGE_NEEDED"

/** Opening line the builder uses to say a decision is required. */
export const OWNER_DECISION_MARKER = "OWNER_DECISION_NEEDED"

/** Hidden first line of every verdict comment, so it can be told apart from any other comment. */
export const REVIEW_MARKER = "<!-- alice-core:review -->"

export interface Project {
  readonly name: string
  /** "owner/repo" on GitHub. */
  readonly repo: string
  /** Local clone. Worktrees are created from it. */
  readonly localPath: string
  readonly baseBranch: string
  /** Branches a task may target through a base:<branch> label. */
  readonly otherBaseBranches: ReadonlyArray<string>
  /** Model string handed to pi, such as "sonnet:high". */
  readonly builderModel: string
  readonly judgeModel: string
  /** Extra pi flags, per role. */
  readonly builderArgs: ReadonlyArray<string>
  readonly judgeArgs: ReadonlyArray<string>
  /** Rules for both agents, on top of whatever AGENTS.md the target repo carries. */
  readonly rules: ReadonlyArray<string>
  /** Criteria that hold for every task in this repo. */
  readonly acceptanceCriteria: ReadonlyArray<string>
  /** The task kinds this repo allows; each becomes a type:<kind> label. */
  readonly taskTypes: ReadonlyArray<string>
}

export interface Issue {
  readonly number: number
  readonly title: string
  readonly body: string
  readonly url: string
  readonly labels: ReadonlyArray<string>
}

export interface Telegram {
  /** File holding a TELEGRAM_BOT_TOKEN=... line. Only sendMessage is ever called. */
  readonly tokenFile: string
  readonly chatId: number
  /** Topic id inside a forum group, or null for the chat root. */
  readonly threadId: number | null
}

const Strings = Schema.Array(Schema.String)

export const ProjectFileSchema = Schema.Struct({
  name: Schema.String,
  repo: Schema.String,
  localPath: Schema.String,
  baseBranch: Schema.String,
  otherBaseBranches: Schema.optionalKey(Strings),
  builderModel: Schema.String,
  judgeModel: Schema.String,
  builderArgs: Schema.optionalKey(Strings),
  judgeArgs: Schema.optionalKey(Strings),
  rules: Schema.optionalKey(Strings),
  acceptanceCriteria: Schema.optionalKey(Strings),
  taskTypes: Schema.optionalKey(Strings),
})

export const TelegramFileSchema = Schema.Struct({
  tokenFile: Schema.String,
  chatId: Schema.Number,
  threadId: Schema.NullOr(Schema.Number),
})

export const ReviewSchema = Schema.Struct({
  pass: Schema.Boolean,
  criteria: Schema.Array(
    Schema.Struct({
      criterion: Schema.String,
      met: Schema.Boolean,
      evidence: Schema.String,
    }),
  ),
  summary: Schema.String,
})

export type Review = typeof ReviewSchema.Type

export const hasTypeLabel = (issue: Issue): boolean => issue.labels.some((label) => label.startsWith("type:"))

export const taskType = (issue: Issue): string => {
  const label = issue.labels.find((candidate) => candidate.startsWith("type:"))
  if (label === undefined) {
    throw new Error(`#${issue.number} carries no type:* label; add one, or pass --type <kind>`)
  }
  return label.slice("type:".length)
}

const toSlug = (title: string): string =>
  title
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word !== "")
    .join("-")
    .slice(0, 40)

/** The branch a task works on. "feature" is shortened to "feat"; the rest keep their name. */
export const branchName = (issue: Issue): string => {
  const type = taskType(issue)
  return `${type === "feature" ? "feat" : type}/${issue.number}-${toSlug(issue.title)}`
}

/** Where the task is cut from: a base:<branch> label wins over the project default. */
export const baseBranch = (project: Project, issue: Issue): string => {
  const label = issue.labels.find((candidate) => candidate.startsWith("base:"))
  if (label === undefined) return project.baseBranch
  const wanted = label.slice("base:".length)
  if (!project.otherBaseBranches.includes(wanted)) {
    throw new Error(`#${issue.number} asks for ${label}, but ${wanted} is not one of this project's otherBaseBranches`)
  }
  return wanted
}

/** Whether a final message opens with one of the two signals. */
export const opensWith = (text: string, signal: string): boolean => text.trimStart().startsWith(signal)
