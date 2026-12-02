import { Context, Effect, Layer, Schema } from "effect"
import { homedir } from "node:os"
import { join } from "node:path"
import { ProjectFileSchema, TelegramFileSchema, type Project, type Telegram } from "./Domain.ts"
import { attempt, ConfigError, IOException, message } from "./Errors.ts"
import { FileSystem, type FileSystemService } from "./FileSystem.ts"

export const CONFIG_DIR = join(homedir(), ".config", "alice-core")
export const PROJECTS_DIR = join(CONFIG_DIR, "projects")
export const TELEGRAM_FILE = join(CONFIG_DIR, "telegram.json")
export const STATE_DIR = join(CONFIG_DIR, "state")
export const SWITCHES_FILE = join(STATE_DIR, "switches.json")
export const PEER_FILE = join(CONFIG_DIR, "peer.json")
export const WORKTREES_DIR = join(homedir(), ".local", "share", "alice-core", "worktrees")
export const LOGS_DIR = join(homedir(), ".local", "share", "alice-core", "logs")

export const expandHome = (path: string): string =>
  path.startsWith("~/") ? join(homedir(), path.slice(2)) : path

export interface ConfigService {
  readonly projects: Effect.Effect<ReadonlyArray<Project>, ConfigError | IOException>
  readonly project: (name: string) => Effect.Effect<Project, ConfigError | IOException>
  readonly telegram: Effect.Effect<Telegram, ConfigError | IOException>
}

export const Config = Context.Service<ConfigService>("alice-core/Config")

export const decode = <A>(schema: Schema.ConstraintDecoder<unknown>, file: string, raw: string): Effect.Effect<A, ConfigError> =>
  attempt(
    (cause) => new ConfigError({ message: `${file}: ${message(cause)}` }),
    () => Schema.decodeSync(schema)(JSON.parse(raw)) as A,
  )

export const live: Layer.Layer<ConfigService, never, FileSystemService> = Layer.effect(
  Config,
  Effect.gen(function* () {
    const fs = yield* FileSystem

    const readProject = (file: string): Effect.Effect<Project, ConfigError | IOException> =>
      Effect.gen(function* () {
        const path = join(PROJECTS_DIR, file)
        const raw = yield* fs.readFile(path)
        const decoded = yield* decode<typeof ProjectFileSchema.Type>(ProjectFileSchema, path, raw)
        const project: Project = {
          name: decoded.name,
          repo: decoded.repo,
          localPath: expandHome(decoded.localPath),
          baseBranch: decoded.baseBranch,
          otherBaseBranches: decoded.otherBaseBranches ?? [],
          builderModel: decoded.builderModel,
          judgeModel: decoded.judgeModel,
          builderArgs: decoded.builderArgs ?? [],
          judgeArgs: decoded.judgeArgs ?? [],
          rules: decoded.rules ?? [],
          acceptanceCriteria: decoded.acceptanceCriteria ?? [],
          taskTypes: decoded.taskTypes ?? [],
        }
        const localPathExists = yield* fs.isDirectory(project.localPath)
        if (!localPathExists) {
          return yield* Effect.fail(
            new ConfigError({ message: `Project ${project.name} points at ${project.localPath}, which is not a directory` }),
          )
        }
        return project
      })

    const projects = Effect.gen(function* () {
      const exists = yield* fs.isDirectory(PROJECTS_DIR)
      if (!exists) return []
      const files = yield* fs.readDir(PROJECTS_DIR)
      const projectFiles = files.filter((file) => file.endsWith(".json")).sort()
      const loaded = yield* Effect.forEach(projectFiles, readProject, { concurrency: 1 })
      return loaded.sort((a, b) => a.name.localeCompare(b.name))
    })

    const project = (name: string) =>
      projects.pipe(
        Effect.flatMap((all) => {
          const found = all.find((candidate) => candidate.name === name)
          return found === undefined
            ? Effect.fail(new ConfigError({ message: `There is no project called "${name}". Project files live in ${PROJECTS_DIR}` }))
            : Effect.succeed(found)
        }),
      )

    const telegram = Effect.gen(function* () {
      const exists = yield* fs.exists(TELEGRAM_FILE)
      if (!exists) {
        return yield* Effect.fail(new ConfigError({ message: `No Telegram settings at ${TELEGRAM_FILE}; README.md shows the shape` }))
      }
      const raw = yield* fs.readFile(TELEGRAM_FILE)
      const decoded = yield* decode<typeof TelegramFileSchema.Type>(TelegramFileSchema, TELEGRAM_FILE, raw)
      return { ...decoded, tokenFile: expandHome(decoded.tokenFile) } satisfies Telegram
    })

    return { projects, project, telegram }
  }),
)
