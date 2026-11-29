import { Console, Effect } from "effect"
import { CONFIG_DIR, Config, PROJECTS_DIR } from "./Config.ts"
import { hasTypeLabel } from "./Domain.ts"
import { attempt, ConfigError, message } from "./Errors.ts"
import { Github } from "./Github.ts"
import { loop, scan } from "./Scan.ts"
import { executeTask } from "./Task.ts"

export const USAGE = `alice-core — one issue in, one judged pull request out, in this terminal.

  bun run src/main.ts run <project> <issue> [--type <kind>] [--merge] [--resume]
      Builder, then judge, up to three attempts. --merge lands a pull request the judge
      accepted; without it the pull request waits for you. --type stamps a type:<kind>
      label when the issue has none. --resume adopts a task a dead run left behind.

  bun run src/main.ts scan [--merge]
      One pass: every status:ready issue of yours, in issue order.

  bun run src/main.ts loop [--merge] [--interval <seconds>]
      Another pass, and another, until Ctrl+C. The pause (60 s by default, never under
      10) is counted from the end of the previous pass.

  bun run src/main.ts labels <project>
      Puts the status:*, type:*, and base:* labels on the repo.

  bun run src/main.ts projects
      Prints the project files found in ${PROJECTS_DIR}`

export type Command =
  | { readonly _tag: "Run"; readonly project: string; readonly issue: number; readonly type: string | null; readonly merge: boolean; readonly resume: boolean }
  | { readonly _tag: "Scan"; readonly merge: boolean }
  | { readonly _tag: "Loop"; readonly merge: boolean; readonly interval: number }
  | { readonly _tag: "Labels"; readonly project: string }
  | { readonly _tag: "Projects" }
  | { readonly _tag: "Help" }

const option = (args: ReadonlyArray<string>, name: string): string | null => {
  const index = args.indexOf(name)
  if (index === -1) return null
  const value = args[index + 1]
  if (value === undefined || value.startsWith("--")) throw new ConfigError({ message: `${name} expects a value` })
  return value
}

export const parse = (args: ReadonlyArray<string>): Command => {
  const [command, ...rest] = args
  switch (command) {
    case "run": {
      const [project, issueArg] = rest
      if (project === undefined || issueArg === undefined || !/^\d+$/.test(issueArg)) {
        throw new ConfigError({ message: USAGE })
      }
      return {
        _tag: "Run",
        project,
        issue: Number(issueArg),
        type: option(rest, "--type"),
        merge: rest.includes("--merge"),
        resume: rest.includes("--resume"),
      }
    }
    case "scan":
      return { _tag: "Scan", merge: rest.includes("--merge") }
    case "loop": {
      const interval = Number(option(rest, "--interval") ?? "60")
      if (!Number.isInteger(interval) || interval < 10) {
        throw new ConfigError({ message: "--interval takes whole seconds, 10 or more" })
      }
      return { _tag: "Loop", merge: rest.includes("--merge"), interval }
    }
    case "labels": {
      const project = rest[0]
      if (project === undefined) throw new ConfigError({ message: USAGE })
      return { _tag: "Labels", project }
    }
    case "projects":
      return { _tag: "Projects" }
    default:
      return { _tag: "Help" }
  }
}

const run = (command: Command) => {
  switch (command._tag) {
    case "Run":
      return Effect.gen(function* () {
        const config = yield* Config
        const github = yield* Github
        const project = yield* config.project(command.project)
        let issue = yield* github.viewIssue(project, command.issue)
        if (command.type !== null && !hasTypeLabel(issue)) {
          issue = yield* github.addLabel(project, issue, `type:${command.type}`)
        }
        yield* executeTask(project, issue, { merge: command.merge, resume: command.resume })
      })

    case "Scan":
      return scan(command.merge)

    case "Loop":
      return loop(command.merge, command.interval)

    case "Labels":
      return Effect.gen(function* () {
        const config = yield* Config
        const github = yield* Github
        const project = yield* config.project(command.project)
        yield* github.syncLabels(project)
        yield* Console.log(`Labels are in place on ${project.repo}`)
      })

    case "Projects":
      return Effect.gen(function* () {
        const config = yield* Config
        const projects = yield* config.projects
        for (const project of projects) {
          yield* Console.log(`${project.name}\t${project.repo}\t${project.localPath}`)
        }
      })

    case "Help":
      return Console.log(`${USAGE}\n\nProject files: ${PROJECTS_DIR}\nConfig: ${CONFIG_DIR}`)
  }
}

export const program = (args: ReadonlyArray<string>) =>
  // A wrong command line is a failure with a message, not a crash.
  Effect.flatMap(attempt((cause) => new ConfigError({ message: message(cause) }), () => parse(args)), run)
