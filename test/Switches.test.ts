import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { PEER_FILE, SWITCHES_FILE } from "../src/Config.ts"
import { claimLabels, RUNNER_LABEL, STATUSES, type Switches } from "../src/Domain.ts"
import {
  ALL_ON,
  encodeSwitches,
  gate,
  isPaused,
  pause,
  pausedAt,
  readPeer,
  readSwitches,
  resume,
  type Peer,
} from "../src/Switches.ts"
import { gateFor } from "../src/Task.ts"
import { deps as makeDeps, fileSystemStub, notifyStub, project } from "./support.ts"

const PEER_SWITCHES = "/peer/state/switches.json"
const peerJson = (extra: Record<string, unknown> = {}) =>
  JSON.stringify({ name: "<peer>", stateDir: "/peer/state", projects: ["demo"], ...extra })

const peer = (switches: Switches | null, workspace: string | null = null): Peer => ({
  name: "<peer>",
  projects: ["demo"],
  workspace,
  switches,
})

describe("switches", () => {
  test("a pause lands at its level, global or project", () => {
    const global = pause(ALL_ON, ["builder"], null)
    expect(global).toEqual({ global: ["workers"], workspaces: {}, projects: {} })
    expect(isPaused(global, "builder", "demo")).toBe(true)
    expect(isPaused(global, "judge", "demo")).toBe(false)

    const local = pause(ALL_ON, ["builder", "judge"], "demo")
    expect(local.projects).toEqual({ demo: ["workers", "reviewers"] })
    expect(pausedAt(local, "judge", "demo")).toEqual(["project"])
    expect(isPaused(local, "judge", "other")).toBe(false)
  })

  test("pausing twice does not repeat a name", () => {
    const twice = pause(pause(ALL_ON, ["judge"], null), ["builder", "judge"], null)
    expect(twice.global).toEqual(["reviewers", "workers"])
  })

  test("resume clears only its own level", () => {
    const both = pause(pause(ALL_ON, ["builder"], null), ["builder"], "demo")
    const projectResumed = resume(both, ["builder"], "demo")
    expect(isPaused(projectResumed, "builder", "demo")).toBe(true)
    expect(pausedAt(projectResumed, "builder", "demo")).toEqual(["global"])
    expect(isPaused(resume(projectResumed, ["builder"], null), "builder", "demo")).toBe(false)
  })

  test("resume drops a project entry that becomes empty, and keeps the rest", () => {
    const paused = pause(pause(ALL_ON, ["builder", "judge"], "demo"), ["judge"], "other")
    const partly = resume(paused, ["builder"], "demo")
    expect(partly.projects).toEqual({ demo: ["reviewers"], other: ["reviewers"] })
    const cleared = resume(partly, ["judge"], "demo")
    expect(cleared.projects).toEqual({ other: ["reviewers"] })
  })

  test("the file is two-space JSON with a trailing newline, in the shared format", () => {
    const text = encodeSwitches(pause(ALL_ON, ["judge"], "demo"))
    expect(text).toBe('{\n  "global": [],\n  "workspaces": {},\n  "projects": {\n    "demo": [\n      "reviewers"\n    ]\n  }\n}\n')
  })

  test("a missing own file is all on; a broken one is a ConfigError", async () => {
    expect(await Effect.runPromise(readSwitches(fileSystemStub().service))).toEqual(ALL_ON)
    const broken = fileSystemStub([], { [SWITCHES_FILE]: '{"global": ["builders"]}' })
    const exit = await Effect.runPromise(Effect.exit(readSwitches(broken.service)))
    expect(exit._tag).toBe("Failure")
  })
})

describe("the gate", () => {
  const ownOff = (role: "builder" | "judge") => pause(ALL_ON, [role], "demo")
  const peerOff = (role: "builder" | "judge") => pause(ALL_ON, [role], null)

  test("no peer: own switch decides", () => {
    expect(gate(ALL_ON, null, "demo", "builder")).toBe("start")
    expect(gate(ownOff("builder"), null, "demo", "builder")).toBe("paused")
  })

  test("a project the peer does not share ignores the peer", () => {
    expect(gate(ALL_ON, peer(ALL_ON), "other", "builder")).toBe("start")
    expect(gate(ALL_ON, peer(null), "other", "judge")).toBe("start")
  })

  test("peer off: this runner starts", () => {
    expect(gate(ALL_ON, peer(peerOff("builder")), "demo", "builder")).toBe("start")
  })

  test("peer on and own on: conflict", () => {
    expect(gate(ALL_ON, peer(ALL_ON), "demo", "judge")).toBe("conflict")
  })

  test("own off: the peer runs it when on there, nobody when off there", () => {
    expect(gate(ownOff("judge"), peer(ALL_ON), "demo", "judge")).toBe("peer")
    expect(gate(ownOff("judge"), peer(peerOff("judge")), "demo", "judge")).toBe("paused")
  })

  test("an unreadable peer file is a conflict", () => {
    expect(gate(ALL_ON, peer(null), "demo", "builder")).toBe("conflict")
    expect(gate(ownOff("builder"), peer(null), "demo", "builder")).toBe("conflict")
  })

  test("the peer's workspace level counts when peer.json names it", () => {
    const workspaceOff: Switches = { global: [], workspaces: { team: ["workers"] }, projects: {} }
    expect(gate(ALL_ON, peer(workspaceOff, "team"), "demo", "builder")).toBe("start")
    expect(gate(ALL_ON, peer(workspaceOff, null), "demo", "builder")).toBe("conflict")
    expect(gate(ALL_ON, peer(workspaceOff, "team"), "demo", "judge")).toBe("conflict")
  })
})

describe("reading the peer", () => {
  test("no peer.json: no peer", async () => {
    expect(await Effect.runPromise(readPeer(fileSystemStub().service))).toBeNull()
  })

  test("a missing peer switches file means all on there", async () => {
    const fs = fileSystemStub([], { [PEER_FILE]: peerJson({ workspace: "team" }) })
    const read = await Effect.runPromise(readPeer(fs.service))
    expect(read).toEqual({ name: "<peer>", projects: ["demo"], workspace: "team", switches: ALL_ON })
  })

  test("a broken peer switches file reads as unreadable", async () => {
    const fs = fileSystemStub([], { [PEER_FILE]: peerJson(), [PEER_SWITCHES]: "{ not json" })
    const read = await Effect.runPromise(readPeer(fs.service))
    expect(read?.switches).toBeNull()
  })

  test("a broken peer.json is a ConfigError", async () => {
    const fs = fileSystemStub([], { [PEER_FILE]: JSON.stringify({ name: "<peer>" }) })
    const exit = await Effect.runPromise(Effect.exit(readPeer(fs.service)))
    expect(exit._tag).toBe("Failure")
    if (exit._tag === "Failure") expect(String(exit.cause)).toContain("ConfigError")
  })
})

describe("gate notes", () => {
  test("a conflict sends one note while it lasts, and one more when it ends", async () => {
    const fs = fileSystemStub([], { [PEER_FILE]: peerJson() })
    const notify = notifyStub()
    const deps = makeDeps({ fs: fs.service, notify: notify.service })

    expect((await Effect.runPromise(gateFor(deps, project, "builder"))).gate).toBe("conflict")
    expect((await Effect.runPromise(gateFor(deps, project, "builder"))).gate).toBe("conflict")
    expect(notify.messages).toHaveLength(1)
    expect(notify.messages[0]).toContain("builder conflict")

    fs.files.set(PEER_SWITCHES, encodeSwitches(pause(ALL_ON, ["builder"], null)))
    fs.paths.add(PEER_SWITCHES)
    expect((await Effect.runPromise(gateFor(deps, project, "builder"))).gate).toBe("start")
    expect(notify.messages).toHaveLength(2)
    expect(notify.messages[1]).toContain("conflict with <peer> is over")
  })
})

describe("the claim", () => {
  test("adds runner:alice-core and in-progress, removes other runner and status labels", () => {
    const labels = claimLabels(["type:feature", STATUSES.changesRequested, "runner:other"])
    expect(labels.add).toEqual([STATUSES.inProgress, RUNNER_LABEL])
    expect(labels.remove).toEqual([STATUSES.changesRequested, "runner:other"])
    expect(labels.after).toEqual(["type:feature", STATUSES.inProgress, RUNNER_LABEL])
  })
})
