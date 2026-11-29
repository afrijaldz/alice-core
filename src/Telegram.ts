import { Context, Effect, Layer } from "effect"
import { Config } from "./Config.ts"
import type { ConfigService } from "./Config.ts"
import { ConfigError, IOException, message, NotifyFailed } from "./Errors.ts"
import { FileSystem } from "./FileSystem.ts"
import type { FileSystemService } from "./FileSystem.ts"

export interface NotifyService {
  readonly send: (text: string) => Effect.Effect<void, NotifyFailed | ConfigError | IOException>
}

export const Notify = Context.Service<NotifyService>("alice-core/Notify")

/** Telegram refuses anything past 4096 characters, and markup counts too. */
const MAX_LENGTH = 4000

const readToken = (raw: string, file: string): string => {
  const line = raw.split("\n").find((candidate) => candidate.startsWith("TELEGRAM_BOT_TOKEN="))
  if (line === undefined) throw new Error(`No TELEGRAM_BOT_TOKEN= line in ${file}`)
  return line.slice("TELEGRAM_BOT_TOKEN=".length).trim()
}

export const live: Layer.Layer<NotifyService, never, ConfigService | FileSystemService> = Layer.effect(
  Notify,
  Effect.gen(function* () {
    const config = yield* Config
    const fs = yield* FileSystem

    const send: NotifyService["send"] = (text) =>
      Effect.gen(function* () {
        const telegram = yield* config.telegram
        const tokenFile = yield* fs.readFile(telegram.tokenFile)
        const token = yield* Effect.sync(() => {
          try {
            return readToken(tokenFile, telegram.tokenFile)
          } catch (cause) {
            throw new Error(message(cause))
          }
        }).pipe(
          Effect.mapError((cause) => new NotifyFailed({ message: message(cause) })),
        )

        const note = text.length > MAX_LENGTH ? `${text.slice(0, MAX_LENGTH)}...` : text
        const payload: Record<string, unknown> = {
          chat_id: telegram.chatId,
          text: note,
          link_preview_options: { is_disabled: true },
        }
        if (telegram.threadId !== null) payload["message_thread_id"] = telegram.threadId

        const response = yield* Effect.tryPromise({
          // A failed fetch can carry the request URL, and that URL holds the bot token. Only the
          // reason travels on, so the token cannot leak into a log or an issue comment.
          try: () =>
            fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(payload),
            }),
          catch: (cause) => new NotifyFailed({ message: `Could not reach Telegram: ${message(cause)}` }),
        })

        const data = (yield* Effect.tryPromise({
          try: () => response.json() as Promise<{ ok: boolean; description?: string }>,
          catch: (cause) => new NotifyFailed({ message: `Telegram did not answer with JSON: ${message(cause)}` }),
        })) as { ok: boolean; description?: string }

        if (!data.ok) {
          return yield* Effect.fail(new NotifyFailed({ message: `Telegram refused the note: ${data.description ?? ""}` }))
        }
      })

    return { send }
  }),
)
