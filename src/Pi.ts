import { Console, Context, Effect, Layer, Schema, Stream } from "effect"
import { join } from "node:path"
import { LOGS_DIR } from "./Config.ts"
import { ReviewSchema, type Issue, type Project, type Review } from "./Domain.ts"
import { AgentFailed, attempt, CommandFailed, IOException, message, TaskError } from "./Errors.ts"
import { FileSystem, type FileSystemService } from "./FileSystem.ts"
import { Process, type ProcessService } from "./Process.ts"

export type Role = "builder" | "judge"

/** The builder may touch files and run commands; pi's read, bash, edit, write plus search. */
export const BUILDER_TOOLS: ReadonlyArray<string> = ["read", "bash", "edit", "write", "grep", "find", "ls"]
/** The judge may look and run, but has no tool that can change the tree. */
export const JUDGE_TOOLS: ReadonlyArray<string> = ["read", "bash", "grep", "find", "ls"]

export interface AgentRequest {
  readonly role: Role
  readonly prompt: string
  readonly model: string
  readonly cwd: string
  readonly tools: ReadonlyArray<string>
  readonly extraArgs: ReadonlyArray<string>
  /** Every pi record is appended here as one JSON line. */
  readonly logPath: string
}

export interface AgentResult {
  readonly text: string
  readonly turns: number
}

export interface PiService {
  readonly run: (request: AgentRequest) => Effect.Effect<AgentResult, AgentFailed | CommandFailed | IOException>
}

export const Pi = Context.Service<PiService>("alice-core/Pi")

const clip = (text: string, max: number): string => {
  const flat = text.replace(/\s+/g, " ").trim()
  return flat.length > max ? `${flat.slice(0, max)}...` : flat
}

/** One short hint for the progress line: what the tool was pointed at. */
const target = (args: Record<string, unknown>): string => {
  const value = args["command"] ?? args["file_path"] ?? args["path"] ?? args["pattern"] ?? args["url"] ?? ""
  return clip(String(value), 100)
}

type TextBlock = { readonly type: "text"; readonly text: string }
type ToolCall = { readonly type: "toolCall"; readonly name: string; readonly arguments: Record<string, unknown> }
type Content = TextBlock | ToolCall | { readonly type: string }

type AssistantMessage = {
  readonly role: "assistant"
  readonly content: ReadonlyArray<Content>
  readonly stopReason: string
  readonly errorMessage?: string
}

type Event = {
  readonly type: string
  readonly message?: AssistantMessage | { readonly role?: string }
}

const isAssistantMessage = (event: Event): event is Event & { readonly message: AssistantMessage } =>
  event.type === "message_end" && event.message !== undefined && (event.message as { role?: string }).role === "assistant"

const joinedText = (message: AssistantMessage): string =>
  message.content
    .filter((block): block is TextBlock => block.type === "text")
    .map((block) => block.text)
    .join("\n")
    .trim()

const calls = (message: AssistantMessage): ReadonlyArray<ToolCall> =>
  message.content.filter((block): block is ToolCall => block.type === "toolCall")

/**
 * A one-shot pi run: JSON events on stdout, a fresh session, project-local settings not trusted
 * (so an automated run behaves the same in every checkout), and an explicit tool allowlist.
 */
export const piArgs = (request: AgentRequest): ReadonlyArray<string> => [
  "--mode",
  "json",
  "--model",
  request.model,
  "--no-session",
  "--no-approve",
  "--tools",
  request.tools.join(","),
  ...request.extraArgs,
  "--",
  request.prompt,
]

export const logPathFor = (project: Project, issue: Issue, role: Role): string =>
  join(LOGS_DIR, `${project.name}-${issue.number}-${role}.jsonl`)

/**
 * Turns the judge's last message into a verdict. The JSON is located, parsed, and validated; a
 * message that is not a verdict is an error with the whole text attached, never a guess.
 */
export const parseVerdict = (raw: string): Effect.Effect<Review, TaskError> => {
  const from = raw.indexOf("{")
  const to = raw.lastIndexOf("}")
  if (from === -1 || to <= from) {
    return Effect.fail(new TaskError({ message: `The judge sent no JSON at all:\n\n${raw}` }))
  }
  return attempt(
    (cause) => new TaskError({ message: `The judge's answer fails the verdict shape (${message(cause)}):\n\n${raw}` }),
    () => Schema.decodeSync(ReviewSchema)(JSON.parse(raw.slice(from, to + 1))),
  )
}

export const live: Layer.Layer<PiService, never, ProcessService | FileSystemService> = Layer.effect(
  Pi,
  Effect.gen(function* () {
    const process = yield* Process
    const fs = yield* FileSystem

    const run: PiService["run"] = (request) =>
      Effect.gen(function* () {
        yield* fs.mkdirp(LOGS_DIR)
        yield* fs.writeFile(request.logPath, "")

        let finalText = ""
        let turns = 0
        let streamError: string | null = null

        yield* process.lines(["pi", ...piArgs(request)], { cwd: request.cwd }).pipe(
          Stream.runForEach((line) =>
            Effect.gen(function* () {
              yield* fs.appendFile(request.logPath, `${line}\n`)
              const event = yield* attempt(
                (cause) => new AgentFailed({ message: `pi emitted a line that is not JSON (${message(cause)})` }),
                () => JSON.parse(line) as Event,
              )
              if (!isAssistantMessage(event)) return
              const message_ = event.message
              turns += 1
              if (message_.stopReason === "error") {
                streamError = message_.errorMessage ?? "pi stopped on an error"
              }
              if (message_.stopReason === "aborted") streamError = "pi was aborted before it finished"
              for (const call of calls(message_)) {
                yield* Console.log(`    · ${call.name} ${target(call.arguments)}`)
              }
              // The last assistant message is the answer, even when it is empty: it either
              // becomes the pull request body or the verdict, and an empty one is a failure.
              finalText = joinedText(message_)
              if (finalText !== "") yield* Console.log(`    > ${clip(finalText, 160)}`)
            }),
          ),
        )

        if (streamError !== null) return yield* Effect.fail(new AgentFailed({ message: streamError }))
        if (finalText === "") {
          return yield* Effect.fail(new AgentFailed({ message: `pi closed without a final message; log: ${request.logPath}` }))
        }
        return { text: finalText, turns }
      })

    return { run }
  }),
)
