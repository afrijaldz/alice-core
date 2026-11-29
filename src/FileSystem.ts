import { Context, Effect, Layer } from "effect"
import { appendFile, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises"
import { attempt, attemptPromise, IOException, message } from "./Errors.ts"

export interface FileSystemService {
  readonly readFile: (path: string) => Effect.Effect<string, IOException>
  readonly writeFile: (path: string, contents: string) => Effect.Effect<void, IOException>
  readonly appendFile: (path: string, contents: string) => Effect.Effect<void, IOException>
  readonly exists: (path: string) => Effect.Effect<boolean>
  readonly isDirectory: (path: string) => Effect.Effect<boolean>
  readonly mkdirp: (path: string) => Effect.Effect<void, IOException>
  readonly remove: (path: string) => Effect.Effect<void, IOException>
  readonly readDir: (path: string) => Effect.Effect<ReadonlyArray<string>, IOException>
}

export const FileSystem = Context.Service<FileSystemService>("alice-core/FileSystem")

const io = (path: string, operation: string) => (cause: unknown) =>
  new IOException({ message: `${operation} ${path}: ${message(cause)}` })

const readFileText: FileSystemService["readFile"] = (path) =>
  attemptPromise(io(path, "read"), () => readFile(path, "utf8"))

const writeFileText: FileSystemService["writeFile"] = (path, contents) =>
  attemptPromise(io(path, "write"), () => writeFile(path, contents, "utf8"))

const appendFileText: FileSystemService["appendFile"] = (path, contents) =>
  attemptPromise(io(path, "append"), () => appendFile(path, contents, "utf8"))

const exists: FileSystemService["exists"] = (path) =>
  attemptPromise(io(path, "stat"), () => stat(path)).pipe(
    Effect.as(true),
    Effect.catchTag("IOException", () => Effect.succeed(false)),
  )

const isDirectory: FileSystemService["isDirectory"] = (path) =>
  attemptPromise(io(path, "stat"), () => stat(path)).pipe(
    Effect.map((info) => info.isDirectory()),
    Effect.catchTag("IOException", () => Effect.succeed(false)),
  )

const mkdirp: FileSystemService["mkdirp"] = (path) =>
  attemptPromise(io(path, "mkdir"), () => mkdir(path, { recursive: true }))

const remove: FileSystemService["remove"] = (path) =>
  attemptPromise(io(path, "remove"), () => rm(path, { recursive: true, force: true }))

const readDir: FileSystemService["readDir"] = (path) =>
  attemptPromise(io(path, "readdir"), () => readdir(path))

export const live: Layer.Layer<FileSystemService> = Layer.succeed(FileSystem, {
  readFile: readFileText,
  writeFile: writeFileText,
  appendFile: appendFileText,
  exists,
  isDirectory,
  mkdirp,
  remove,
  readDir,
})
