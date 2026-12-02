import { Effect } from "effect"
import { join } from "node:path"
import { decode, expandHome, PEER_FILE, STATE_DIR, SWITCHES_FILE } from "./Config.ts"
import { PeerFileSchema, SwitchesFileSchema, type SwitchName, type Switches } from "./Domain.ts"
import type { ConfigError, IOException } from "./Errors.ts"
import type { FileSystemService } from "./FileSystem.ts"

export type Role = "builder" | "judge"

export const ROLES: ReadonlyArray<Role> = ["builder", "judge"]

/** The file format's word for each role. This mapping is the only place it is spelled out. */
const SWITCH_OF: Readonly<Record<Role, SwitchName>> = { builder: "workers", judge: "reviewers" }

export const plural = (role: Role): string => (role === "builder" ? "builders" : "judges")

/** No file, or an empty one: every switch is on. */
export const ALL_ON: Switches = { global: [], workspaces: {}, projects: {} }

const withNames = (list: ReadonlyArray<SwitchName>, names: ReadonlyArray<SwitchName>): ReadonlyArray<SwitchName> => [
  ...list,
  ...names.filter((name) => !list.includes(name)),
]

const withoutNames = (list: ReadonlyArray<SwitchName>, names: ReadonlyArray<SwitchName>): ReadonlyArray<SwitchName> =>
  list.filter((name) => !names.includes(name))

/** Turns the roles off at one level: global when `project` is null, else that project. */
export const pause = (switches: Switches, roles: ReadonlyArray<Role>, project: string | null): Switches => {
  const names = roles.map((role) => SWITCH_OF[role])
  if (project === null) return { ...switches, global: withNames(switches.global, names) }
  return { ...switches, projects: { ...switches.projects, [project]: withNames(switches.projects[project] ?? [], names) } }
}

/**
 * Turns the roles back on at one level only. A global pause survives a project resume. A project
 * whose list becomes empty leaves the file.
 */
export const resume = (switches: Switches, roles: ReadonlyArray<Role>, project: string | null): Switches => {
  const names = roles.map((role) => SWITCH_OF[role])
  if (project === null) return { ...switches, global: withoutNames(switches.global, names) }
  const projects = Object.fromEntries(
    Object.entries(switches.projects).flatMap(([name, list]) => {
      if (name !== project) return [[name, list]]
      const left = withoutNames(list, names)
      return left.length === 0 ? [] : [[name, left]]
    }),
  )
  return { ...switches, projects }
}

export type Level = "global" | "workspace" | "project"

/** The levels at which a role is off. `workspace` only counts for a peer that names one. */
export const pausedAt = (
  switches: Switches,
  role: Role,
  project: string,
  workspace: string | null = null,
): ReadonlyArray<Level> => {
  const name = SWITCH_OF[role]
  const levels: Array<Level> = []
  if (switches.global.includes(name)) levels.push("global")
  if (workspace !== null && (switches.workspaces[workspace] ?? []).includes(name)) levels.push("workspace")
  if ((switches.projects[project] ?? []).includes(name)) levels.push("project")
  return levels
}

export const isPaused = (switches: Switches, role: Role, project: string, workspace: string | null = null): boolean =>
  pausedAt(switches, role, project, workspace).length > 0

/** Same bytes as the other runners write, so each can read the other's file. */
export const encodeSwitches = (switches: Switches): string => `${JSON.stringify(switches, null, 2)}\n`

/** What this runner knows about the peer. `switches` is null when the peer's file cannot be read. */
export interface Peer {
  readonly name: string
  readonly projects: ReadonlyArray<string>
  readonly workspace: string | null
  readonly switches: Switches | null
}

/**
 * - `start`: this runner runs the role.
 * - `paused`: the role is off here and nobody runs it.
 * - `peer`: the role is off here and on for the peer, so the peer runs it.
 * - `conflict`: on here and on for the peer (or the peer's file cannot be read); nobody starts.
 */
export type Gate = "start" | "paused" | "peer" | "conflict"

/** Who may run a role on a project. Pure: the files are read before, by `readSwitches`/`readPeer`. */
export const gate = (own: Switches, peer: Peer | null, project: string, role: Role): Gate => {
  const ownOn = !isPaused(own, role, project)
  if (peer === null || !peer.projects.includes(project)) return ownOn ? "start" : "paused"
  if (peer.switches === null) return "conflict"
  const peerOn = !isPaused(peer.switches, role, project, peer.workspace)
  if (ownOn && peerOn) return "conflict"
  if (ownOn) return "start"
  return peerOn ? "peer" : "paused"
}

const decodeSwitches = (file: string, raw: string): Effect.Effect<Switches, ConfigError> =>
  decode<Switches>(SwitchesFileSchema, file, raw)

/** This runner's switches. A missing file is all on; a broken one is an error. */
export const readSwitches = (fs: FileSystemService): Effect.Effect<Switches, ConfigError | IOException> =>
  Effect.gen(function* () {
    if (!(yield* fs.exists(SWITCHES_FILE))) return ALL_ON
    return yield* decodeSwitches(SWITCHES_FILE, yield* fs.readFile(SWITCHES_FILE))
  })

export const writeSwitches = (fs: FileSystemService, switches: Switches): Effect.Effect<void, IOException> =>
  Effect.gen(function* () {
    yield* fs.mkdirp(STATE_DIR)
    yield* fs.writeFile(SWITCHES_FILE, encodeSwitches(switches))
  })

/**
 * The peer, or null when there is no `peer.json`. A broken `peer.json` is an error. The peer's own
 * switches file is only read: missing means all on, unreadable means `switches: null`.
 */
export const readPeer = (fs: FileSystemService): Effect.Effect<Peer | null, ConfigError | IOException> =>
  Effect.gen(function* () {
    if (!(yield* fs.exists(PEER_FILE))) return null
    const file = yield* decode<typeof PeerFileSchema.Type>(PeerFileSchema, PEER_FILE, yield* fs.readFile(PEER_FILE))
    const switchesFile = join(expandHome(file.stateDir), "switches.json")
    const switches: Switches | null = (yield* fs.exists(switchesFile))
      ? yield* fs.readFile(switchesFile).pipe(
          Effect.flatMap((raw) => decodeSwitches(switchesFile, raw)),
          Effect.catch(() => Effect.succeed(null)),
        )
      : ALL_ON
    return { name: file.name, projects: file.projects, workspace: file.workspace ?? null, switches }
  })
