import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { STATUSES, type Issue, type Status } from "../src/Domain.ts"
import type { GithubService } from "../src/Github.ts"
import { scanWith } from "../src/Scan.ts"
import {
  deps as makeDeps,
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
  merged?: ReadonlyArray<number>
}) => {
  const statuses: Array<{ number: number; status: Status }> = []
  const base = githubStub()
  const service: GithubService = {
    ...base.service,
    listIssues: (_project, status) => {
      if (status === STATUSES.inProgress) return Effect.succeed(lists.inProgress ?? [])
      if (status === STATUSES.inReview) return Effect.succeed(lists.inReview ?? [])
      return Effect.succeed(lists.ready ?? [])
    },
    setStatus: (_project, current, status) => {
      statuses.push({ number: current.number, status })
      return Effect.succeed(current)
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
})
