import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { SWITCHES_FILE } from "../src/Config.ts"
import { ALL_ON, encodeSwitches, pause } from "../src/Switches.ts"
import { STATUSES, type Issue, type Status } from "../src/Domain.ts"
import type { GithubService } from "../src/Github.ts"
import { scanWith } from "../src/Scan.ts"
import {
  deps as makeDeps,
  fileSystemStub,
  githubStub,
  issue,
  notifyStub,
  piStub,
  processStub,
  project,
  review,
} from "./support.ts"

const withNumber = (number: number, labels: ReadonlyArray<string>): Issue => ({ ...issue(labels), number, title: `Task ${number}` })

/** A GitHub stub whose three status lists and merged PRs are chosen by the test. */
const listingGithub = (lists: {
  inProgress?: ReadonlyArray<Issue>
  inReview?: ReadonlyArray<Issue>
  ready?: ReadonlyArray<Issue>
  changesRequested?: ReadonlyArray<Issue>
  merged?: ReadonlyArray<number>
}) => {
  const statuses: Array<{ number: number; status: Status }> = []
  const all = [...(lists.ready ?? []), ...(lists.changesRequested ?? [])]
  // A fresh read shows the issue as it was listed.
  const base = githubStub({ view: (number) => all.find((candidate) => candidate.number === number) ?? withNumber(number, []) })
  const service: GithubService = {
    ...base.service,
    listIssues: (_project, status) => {
      if (status === STATUSES.inProgress) return Effect.succeed(lists.inProgress ?? [])
      if (status === STATUSES.inReview) return Effect.succeed(lists.inReview ?? [])
      if (status === STATUSES.changesRequested) return Effect.succeed(lists.changesRequested ?? [])
      if (status === STATUSES.ready) return Effect.succeed(lists.ready ?? [])
      return Effect.succeed([])
    },
    setStatus: (_project, current, status) => {
      statuses.push({ number: current.number, status })
      return Effect.succeed(current)
    },
    claim: (project, current) => {
      statuses.push({ number: current.number, status: STATUSES.inProgress })
      return base.service.claim(project, current)
    },
    pullRequestMerged: (_project, _branch) =>
      Effect.succeed((lists.merged ?? []).length > 0),
  }
  return { service, statuses }
}

describe("one scan pass", () => {
  test("a merged PR finishes its task before any builder runs", async () => {
    const github = listingGithub({ inReview: [withNumber(7, ["type:feature", STATUSES.inReview])], merged: [7] })
    const notify = notifyStub()
    const pi = piStub([])
    await Effect.runPromise(
      scanWith(makeDeps({ github: github.service, notify: notify.service, pi: pi.service }), [project], false),
    )
    expect(github.statuses).toEqual([{ number: 7, status: STATUSES.done }])
    expect(pi.requests).toHaveLength(0)
    expect(notify.messages.some((text) => text.includes("was merged already"))).toBe(true)
  })

  test("a ready issue without a type label is skipped", async () => {
    const github = listingGithub({ ready: [withNumber(8, [STATUSES.ready])] })
    const pi = piStub([])
    await Effect.runPromise(scanWith(makeDeps({ github: github.service, pi: pi.service }), [project], false))
    expect(pi.requests).toHaveLength(0)
    expect(github.statuses).toHaveLength(0)
  })

  test("a failing task does not stop the next ready issue", async () => {
    const github = listingGithub({
      ready: [withNumber(9, ["type:feature", STATUSES.ready]), withNumber(10, ["type:fix", STATUSES.ready])],
    })
    // Issue 9: pi gives no commits and no marker, so it fails. Issue 10: a normal round.
    const process = processStub((command) => ({
      exitCode: 0,
      stdout: command.includes("rev-list") ? "1" : "",
      stderr: "",
    }))
    const pi = piStub([
      "I did nothing.",
      `## Summary\n\nFix it.\n\n## Verification\n\nRan the tests.`,
      JSON.stringify(review(true)),
    ])
    await Effect.runPromise(
      scanWith(makeDeps({ github: github.service, pi: pi.service, process: process.service }), [project], false),
    )
    expect(github.statuses).toContainEqual({ number: 9, status: STATUSES.failed })
    expect(github.statuses).toContainEqual({ number: 10, status: STATUSES.inReview })
  })

  test("an issue left in progress is only reported, never resumed", async () => {
    const github = listingGithub({ inProgress: [withNumber(11, ["type:feature", STATUSES.inProgress])] })
    const pi = piStub([])
    await Effect.runPromise(scanWith(makeDeps({ github: github.service, pi: pi.service }), [project], false))
    expect(pi.requests).toHaveLength(0)
    expect(github.statuses).toHaveLength(0)
  })

  test("builders paused: no ready task starts, and nothing is claimed", async () => {
    const github = listingGithub({
      ready: [withNumber(9, ["type:feature", STATUSES.ready])],
      changesRequested: [withNumber(10, ["type:fix", STATUSES.changesRequested])],
    })
    const pi = piStub([])
    const fs = fileSystemStub([], { [SWITCHES_FILE]: encodeSwitches(pause(ALL_ON, ["builder"], "demo")) })
    await Effect.runPromise(scanWith(makeDeps({ github: github.service, pi: pi.service, fs: fs.service }), [project], false))
    expect(pi.requests).toHaveLength(0)
    expect(github.statuses).toHaveLength(0)
  })

  test("a status:changes-requested issue is picked up like a ready one, in issue order", async () => {
    const github = listingGithub({
      ready: [withNumber(14, ["type:feature", STATUSES.ready])],
      changesRequested: [withNumber(13, ["type:fix", STATUSES.changesRequested])],
    })
    const pi = piStub([
      `## Summary\n\nAddresses the review.\n\n## Verification\n\nRan the tests.`,
      JSON.stringify(review(true)),
      `## Summary\n\nNew work.\n\n## Verification\n\nRan the tests.`,
      JSON.stringify(review(true)),
    ])
    await Effect.runPromise(scanWith(makeDeps({ github: github.service, pi: pi.service }), [project], false))
    expect(github.statuses.map((entry) => entry.number)).toEqual([13, 13, 14, 14])
    expect(pi.requests[0]?.prompt).toContain("A reviewer asked for changes")
    expect(pi.requests[2]?.prompt).not.toContain("A reviewer asked for changes")
  })

  test("the in-progress report leaves another runner's task alone", async () => {
    const github = listingGithub({ inProgress: [withNumber(11, ["type:feature", STATUSES.inProgress, "runner:other"])] })
    const lines: Array<string> = []
    const original = console.log
    console.log = (line: string) => void lines.push(line)
    try {
      await Effect.runPromise(scanWith(makeDeps({ github: github.service }), [project], false))
    } finally {
      console.log = original
    }
    expect(lines.some((line) => line.includes("task(s) waiting"))).toBe(true)
    expect(lines.some((line) => line.includes("#11"))).toBe(false)
  })
})
