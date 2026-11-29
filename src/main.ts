import { Cause, Effect, Exit, Layer } from "effect"
import { program } from "./Cli.ts"
import { message } from "./Errors.ts"
import * as ConfigModule from "./Config.ts"
import * as FileSystemModule from "./FileSystem.ts"
import * as GithubModule from "./Github.ts"
import * as PiModule from "./Pi.ts"
import * as ProcessModule from "./Process.ts"
import * as NotifyModule from "./Telegram.ts"

// Node-backed services first, then the ones that need them.
const node = Layer.mergeAll(ProcessModule.live, FileSystemModule.live)
const config = ConfigModule.live.pipe(Layer.provide(node))
const base = Layer.mergeAll(node, config)

const services = Layer.mergeAll(GithubModule.live, PiModule.live, NotifyModule.live).pipe(Layer.provide(base))

export const App = Layer.mergeAll(base, services)

const report = (cause: Cause.Cause<unknown>): string => {
  const error = Cause.squash(cause)
  return error instanceof Error ? error.message : message(error)
}

const exit = await Effect.runPromiseExit(program(process.argv.slice(2)).pipe(Effect.provide(App)))

if (Exit.isFailure(exit)) {
  console.error(report(exit.cause))
  process.exitCode = 1
}
