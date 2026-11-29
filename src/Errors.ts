import { Data, Effect } from "effect"

/** A program returned a non-zero code. Nothing retries it and nothing ignores it. */
export class CommandFailed extends Data.TaggedError("CommandFailed")<{
  readonly message: string
  readonly command: ReadonlyArray<string>
  readonly exitCode: number
  readonly stderr: string
}> {}

/** A path could not be read or written. */
export class IOException extends Data.TaggedError("IOException")<{
  readonly message: string
}> {}

/** A config file, a project file, or a command-line argument does not hold up. */
export class ConfigError extends Data.TaggedError("ConfigError")<{
  readonly message: string
}> {}

/** A pi run ended badly: non-zero exit, an error inside the stream, or no answer. */
export class AgentFailed extends Data.TaggedError("AgentFailed")<{
  readonly message: string
}> {}

/** The task hit a wall: a missing label, an empty round, a verdict that is not a verdict. */
export class TaskError extends Data.TaggedError("TaskError")<{
  readonly message: string
}> {}

/** A Telegram note did not go out. */
export class NotifyFailed extends Data.TaggedError("NotifyFailed")<{
  readonly message: string
}> {}

export type Failure = CommandFailed | IOException | ConfigError | AgentFailed | TaskError | NotifyFailed

export const message = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/**
 * Wraps a synchronous function that may throw, so the throw becomes a failure of the caller's
 * choosing. Effect v4 has no `Effect.try`, so the try/catch lives here, once.
 */
export const attempt = <A, E>(onError: (cause: unknown) => E, evaluate: () => A): Effect.Effect<A, E> =>
  Effect.flatMap(
    Effect.sync(() => {
      try {
        return { ok: true as const, value: evaluate() }
      } catch (cause) {
        return { ok: false as const, cause }
      }
    }),
    (result) => (result.ok ? Effect.succeed(result.value) : Effect.fail(onError(result.cause))),
  )

/** Same idea for a function that returns a promise. */
export const attemptPromise = <A, E>(
  onError: (cause: unknown) => E,
  evaluate: () => Promise<A>,
): Effect.Effect<A, E> => Effect.tryPromise({ try: evaluate, catch: onError })

/** The first line of an error, for a one-line terminal report. */
export const firstLine = (error: unknown): string => message(error).split("\n")[0] ?? ""
