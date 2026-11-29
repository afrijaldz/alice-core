import { Context, Effect, Layer, Stream } from "effect"
import { spawn, spawnSync } from "node:child_process"
import { CommandFailed, message } from "./Errors.ts"

export interface RunOptions {
  readonly cwd?: string
  readonly input?: string
}

export interface AttemptResult {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
}

export interface CommandResult {
  readonly stdout: string
  readonly stderr: string
}

export interface SpawnOptions {
  readonly cwd?: string
  readonly env?: Readonly<Record<string, string>>
}

export interface ProcessService {
  /** Runs a command and hands back its exit code instead of failing, for expected non-zero results. */
  readonly attempt: (command: ReadonlyArray<string>, options?: RunOptions) => Effect.Effect<AttemptResult>
  /** Runs a command to completion. A non-zero exit becomes a CommandFailed. */
  readonly run: (command: ReadonlyArray<string>, options?: RunOptions) => Effect.Effect<CommandResult, CommandFailed>
  /** Streams stdout line by line; a non-zero exit surfaces as a failure when the stream ends. */
  readonly lines: (command: ReadonlyArray<string>, options?: SpawnOptions) => Stream.Stream<string, CommandFailed>
}

export const Process = Context.Service<ProcessService>("alice-core/Process")

const split = (command: ReadonlyArray<string>): readonly [string, ReadonlyArray<string>] => {
  const [file, ...args] = command
  if (file === undefined) throw new Error("no program to run")
  return [file, args]
}

const failure = (command: ReadonlyArray<string>, exitCode: number, stderr: string): CommandFailed =>
  new CommandFailed({
    message: `${command[0]} exited with ${exitCode}: ${command.join(" ")}\n${stderr.trim()}`,
    command,
    exitCode,
    stderr,
  })

const attempt: ProcessService["attempt"] = (command, options = {}) =>
  Effect.sync(() => {
    const [file, args] = split(command)
    const result = spawnSync(file, args, { cwd: options.cwd, input: options.input, encoding: "utf8" })
    // Output is trimmed: gh and git pad it, and callers compare against "" to mean "nothing".
    return {
      exitCode: result.status ?? -1,
      stdout: (result.stdout ?? "").trim(),
      stderr: (result.stderr ?? "").trim(),
    }
  })

const run: ProcessService["run"] = (command, options) =>
  attempt(command, options).pipe(
    Effect.flatMap((result) =>
      result.exitCode === 0
        ? Effect.succeed({ stdout: result.stdout, stderr: result.stderr })
        : Effect.fail(failure(command, result.exitCode, result.stderr)),
    ),
  )

/**
 * The stream owns the child: it ends when the process ends, and an interruption (Ctrl+C, a scope
 * closing) sends SIGTERM. This is the only place a long-lived child is started.
 */
const lines: ProcessService["lines"] = (command, options = {}) =>
  Stream.unwrap(
    Effect.map(
      Effect.acquireRelease(
        Effect.sync(() => {
          const [file, args] = split(command)
          return spawn(file, args, {
            cwd: options.cwd,
            env: { ...process.env, ...options.env },
            stdio: ["ignore", "pipe", "pipe"],
          })
        }),
        (child) =>
          Effect.sync(() => {
            if (child.exitCode === null && !child.killed) child.kill("SIGTERM")
          }),
      ),
      (child) => {
        const stderrChunks: Array<string> = []
        child.stderr.setEncoding("utf8")
        child.stderr.on("data", (chunk: string) => stderrChunks.push(chunk))

        const stdout = Stream.fromAsyncIterable(
          child.stdout,
          (cause) =>
            new CommandFailed({
              message: message(cause),
              command,
              exitCode: -1,
              stderr: stderrChunks.join(""),
            }),
        )

        const exit: Effect.Effect<void, CommandFailed> = Effect.promise(
          () =>
            new Promise<number>((resolve) => {
              if (child.exitCode !== null) resolve(child.exitCode)
              else child.on("close", (code) => resolve(code ?? -1))
            }),
        ).pipe(
          Effect.flatMap((code) =>
            code === 0 ? Effect.void : Effect.fail(failure(command, code, stderrChunks.join(""))),
          ),
        )

        return Stream.concat(stdout.pipe(Stream.decodeText(), Stream.splitLines), Stream.drain(Stream.fromEffect(exit)))
      },
    ),
  )

export const live: Layer.Layer<ProcessService> = Layer.succeed(Process, { attempt, run, lines })
