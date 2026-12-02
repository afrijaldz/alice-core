import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { PEER_FILE, SWITCHES_FILE, WORKTREES_DIR } from "../src/Config.ts"
import { baseBranch, branchName, RUNNER_LABEL, STATUSES } from "../src/Domain.ts"
import { ALL_ON, encodeSwitches, pause } from "../src/Switches.ts"
import { parseVerdict, piArgs } from "../src/Pi.ts"
import { builderBrief, executeTaskWith, judgeBrief, type Deps } from "../src/Task.ts"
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

const run = (deps: Deps, labels: ReadonlyArray<string>, options = { merge: false, resume: false }) =>
  Effect.runPromise(executeTaskWith(deps, project, issue(labels), options))

const prBody = (summary: string) => `${summary}\n\n## Verification\n\nRan the tests.\n\n`

describe("branch and base", () => {
  test("the branch uses the type prefix and a slug", () => {
    expect(branchName(issue(["type:feature"]))).toBe("feat/12-add-the-csv-export")
    expect(branchName(issue(["type:fix"]))).toBe("fix/12-add-the-csv-export")
  })

  test("a task without a type label is an error", () => {
    expect(() => branchName(issue([]))).toThrow("no type:* label")
  })

  test("the base comes from the label, else from the project", () => {
    expect(baseBranch(project, issue([]))).toBe("main")
    expect(baseBranch(project, issue(["base:dev"]))).toBe("dev")
    expect(() => baseBranch(project, issue(["base:prod"]))).toThrow("not one of this project's otherBaseBranches")
  })
})

describe("the review verdict", () => {
  test("a bare JSON object is accepted", async () => {
    const parsed = await Effect.runPromise(parseVerdict(JSON.stringify(review(true))))
    expect(parsed.pass).toBe(true)
    expect(parsed.criteria).toHaveLength(1)
  })

  test("a fenced object is accepted", async () => {
    const parsed = await Effect.runPromise(parseVerdict("Here it is:\n```json\n" + JSON.stringify(review(false)) + "\n```"))
    expect(parsed.pass).toBe(false)
    expect(parsed.summary).toContain("header")
  })

  test("prose without an object is a failure, not a guess", async () => {
    const exit = await Effect.runPromise(Effect.exit(parseVerdict("Looks fine to me.")))
    expect(exit._tag).toBe("Failure")
  })

  test("an object that misses a field is a failure", async () => {
    const exit = await Effect.runPromise(Effect.exit(parseVerdict('{"pass":true}')))
    expect(exit._tag).toBe("Failure")
  })
})

describe("pi arguments", () => {
  test("a run is one-shot JSON, with the tools named explicitly", () => {
    const args = piArgs({
      role: "builder",
      prompt: "Do it",
      model: "sonnet:high",
      cwd: "/wt",
      tools: ["read", "bash"],
      extraArgs: ["--no-mcp"],
      logPath: "/log",
    })
    expect(args.join(" ")).toContain("--mode json")
    expect(args.join(" ")).toContain("--no-session")
    expect(args.join(" ")).toContain("--no-approve")
    expect(args.join(" ")).toContain("--tools read,bash")
    expect(args.join(" ")).toContain("--no-mcp")
    expect(args[args.length - 1]).toBe("Do it")
  })
})

describe("prompts", () => {
  test("the builder is told the markers and not to push", () => {
    const prompt = builderBrief(project, issue(["type:feature"]), null, [])
    expect(prompt).toContain("NO_CHANGE_NEEDED")
    expect(prompt).toContain("OWNER_DECISION_NEEDED")
    expect(prompt).toContain("No push, no pull request, no branch switch")
    expect(prompt).not.toContain("A reviewer asked for changes")
  })

  test("after a change request, the builder is told to read the newest review first", () => {
    const prompt = builderBrief(project, issue(["type:feature"]), null, [], true)
    expect(prompt).toContain("A reviewer asked for changes")
    expect(prompt).toContain("read the newest review and its comments with `gh`")
  })

  test("the judge is told to answer with one JSON object", () => {
    const prompt = judgeBrief(project, issue(["type:feature"]), "main")
    expect(prompt).toContain("exactly one JSON object")
    expect(prompt).toContain("git diff origin/main...HEAD")
  })
})

describe("one task", () => {
  test("a passed review waits for the owner by default", async () => {
    const github = githubStub()
    const pi = piStub([prBody("## Summary\n\nAdds the export."), JSON.stringify(review(true))])
    const notify = notifyStub()
    await run(makeDeps({ github: github.service, pi: pi.service, notify: notify.service }), ["type:feature"])

    expect(github.statuses).toEqual([STATUSES.inProgress, STATUSES.inReview])
    expect(github.merges).toHaveLength(0)
    expect(github.prBodies[0]).toContain("Closes #12")
    expect(github.comments.some((body) => body.startsWith("<!-- alice-core:review -->"))).toBe(true)
    expect(notify.messages.some((text) => text.includes("yours to merge"))).toBe(true)
  })

  test("with --merge, a passed review merges and sets status:done", async () => {
    const github = githubStub()
    const pi = piStub([prBody("## Summary\n\nAdds the export."), JSON.stringify(review(true))])
    await run(makeDeps({ github: github.service, pi: pi.service }), ["type:feature"], { merge: true, resume: false })

    expect(github.statuses).toEqual([STATUSES.inProgress, STATUSES.inReview, STATUSES.done])
    expect(github.merges).toEqual(["https://github.com/owner/demo/pull/7"])
  })

  test("a failed review starts a new round with the review as feedback", async () => {
    const github = githubStub()
    const pi = piStub([
      prBody("## Summary\n\nFirst try."),
      JSON.stringify(review(false)),
      prBody("## Summary\n\nSecond try."),
      JSON.stringify(review(true)),
    ])
    await run(makeDeps({ github: github.service, pi: pi.service }), ["type:feature"])

    expect(github.statuses).toEqual([
      STATUSES.inProgress,
      STATUSES.inReview,
      STATUSES.inProgress,
      STATUSES.inReview,
    ])
    const secondBuilder = pi.requests[2]
    expect(secondBuilder?.role).toBe("builder")
    expect(secondBuilder?.prompt).toContain("The export misses the header.")
  })

  test("three failed reviews block the task", async () => {
    const github = githubStub()
    const pi = piStub([
      prBody("one"),
      JSON.stringify(review(false)),
      prBody("two"),
      JSON.stringify(review(false)),
      prBody("three"),
      JSON.stringify(review(false)),
    ])
    await run(makeDeps({ github: github.service, pi: pi.service }), ["type:feature"])
    expect(github.statuses.at(-1)).toBe(STATUSES.blocked)
  })

  test("NO_CHANGE_NEEDED closes the issue as not planned", async () => {
    const github = githubStub()
    const pi = piStub(["NO_CHANGE_NEEDED\n\nThe export already exists."])
    const notify = notifyStub()
    const process = processStub((command) => ({
      exitCode: 0,
      stdout: command.includes("rev-list") ? "0" : "",
      stderr: "",
    }))
    await run(
      makeDeps({ github: github.service, pi: pi.service, notify: notify.service, process: process.service }),
      ["type:feature"],
    )

    expect(github.statuses).toEqual([STATUSES.inProgress, STATUSES.done])
    expect(github.comments[0]).toContain("Not needed.")
    expect(notify.messages.some((text) => text.includes("needed no change"))).toBe(true)
  })

  test("a builder that commits nothing and gives no signal fails the task", async () => {
    const github = githubStub()
    const process = processStub((command) =>
      command.includes("rev-list") ? { exitCode: 0, stdout: "0", stderr: "" } : { exitCode: 0, stdout: "", stderr: "" },
    )
    const pi = piStub(["I thought about it."])
    const exit = await Effect.runPromise(
      Effect.exit(
        executeTaskWith(
          makeDeps({ github: github.service, pi: pi.service, process: process.service }),
          project,
          issue(["type:feature"]),
          { merge: false, resume: false },
        ),
      ),
    )
    expect(exit._tag).toBe("Failure")
    expect(github.statuses.at(-1)).toBe(STATUSES.failed)
    expect(github.comments.at(-1)).toContain("No commit and no signal")
  })

  test("a task already in progress needs --resume", async () => {
    const github = githubStub()
    const exit = await Effect.runPromise(
      Effect.exit(
        executeTaskWith(makeDeps({ github: github.service }), project, issue(["type:feature", STATUSES.inProgress]), {
          merge: false,
          resume: false,
        }),
      ),
    )
    expect(exit._tag).toBe("Failure")
    expect(github.statuses).toHaveLength(0)
  })

  test("resuming a task whose PR was merged marks it done and starts no builder", async () => {
    const github = githubStub({ merged: true })
    const pi = piStub([])
    await run(
      makeDeps({ github: github.service, pi: pi.service }),
      ["type:feature", STATUSES.inReview],
      { merge: false, resume: true },
    )
    expect(github.statuses).toEqual([STATUSES.done])
    expect(pi.requests).toHaveLength(0)
  })

  test("a worktree left behind is removed before and after the round", async () => {
    const github = githubStub()
    const pi = piStub([prBody("## Summary\n\nAdds the export."), JSON.stringify(review(true))])
    const process = processStub()
    const fs = fileSystemStub([`${WORKTREES_DIR}/demo-12-builder`])
    await run(
      makeDeps({ github: github.service, pi: pi.service, process: process.service, fs: fs.service }),
      ["type:feature"],
    )
    const worktreeCalls = process.calls.filter((call) => call.includes("worktree"))
    expect(worktreeCalls[0]).toContain("worktree remove --force")
    expect(worktreeCalls.at(-1)).toContain("worktree prune")
  })
})

const switchesFile = (switches: Parameters<typeof encodeSwitches>[0]) => ({ [SWITCHES_FILE]: encodeSwitches(switches) })
const peerFiles = (peerSwitches: Parameters<typeof encodeSwitches>[0]) => ({
  [PEER_FILE]: JSON.stringify({ name: "<peer>", stateDir: "/peer/state", projects: ["demo"] }),
  "/peer/state/switches.json": encodeSwitches(peerSwitches),
})

describe("gates and the claim", () => {
  test("run fails before the claim when builders are paused", async () => {
    const github = githubStub()
    const pi = piStub([])
    const fs = fileSystemStub([], switchesFile(pause(ALL_ON, ["builder"], null)))
    const exit = await Effect.runPromise(
      Effect.exit(
        executeTaskWith(makeDeps({ github: github.service, pi: pi.service, fs: fs.service }), project, issue(["type:feature"]), {
          merge: false,
          resume: false,
        }),
      ),
    )
    expect(exit._tag).toBe("Failure")
    if (exit._tag === "Failure") expect(String(exit.cause)).toContain("builders are paused")
    expect(github.statuses).toHaveLength(0)
    expect(pi.requests).toHaveLength(0)
  })

  test("judges off here and on for the peer: the attempt ends at in-review, unjudged and unmerged", async () => {
    const github = githubStub()
    const pi = piStub([prBody("## Summary\n\nAdds the export.")])
    const notify = notifyStub()
    const fs = fileSystemStub([], { ...switchesFile(pause(ALL_ON, ["judge"], "demo")), ...peerFiles(pause(ALL_ON, ["builder"], null)) })
    await run(
      makeDeps({ github: github.service, pi: pi.service, notify: notify.service, fs: fs.service }),
      ["type:feature"],
      { merge: true, resume: false },
    )
    expect(github.statuses).toEqual([STATUSES.inProgress, STATUSES.inReview])
    expect(pi.requests.map((request) => request.role)).toEqual(["builder"])
    expect(github.merges).toHaveLength(0)
    expect(github.comments.some((body) => body.startsWith("<!-- alice-core:review -->"))).toBe(false)
    const waiting = notify.messages.filter((text) => text.includes("waiting for the <peer> review"))
    expect(waiting).toHaveLength(1)
  })

  test("judges paused with no peer: the attempt ends at in-review with one note", async () => {
    const github = githubStub()
    const pi = piStub([prBody("## Summary\n\nAdds the export.")])
    const notify = notifyStub()
    const fs = fileSystemStub([], switchesFile(pause(ALL_ON, ["judge"], null)))
    await run(makeDeps({ github: github.service, pi: pi.service, notify: notify.service, fs: fs.service }), ["type:feature"])
    expect(github.statuses.at(-1)).toBe(STATUSES.inReview)
    expect(pi.requests).toHaveLength(1)
    expect(notify.messages.filter((text) => text.includes("judges paused"))).toHaveLength(1)
  })

  test("the issue is read again before the claim, and a moved label stops the task", async () => {
    const github = githubStub({ view: (number) => ({ ...issue(["type:feature", STATUSES.inReview]), number }) })
    const pi = piStub([])
    await run(makeDeps({ github: github.service, pi: pi.service }), ["type:feature", STATUSES.ready])
    expect(github.claims).toHaveLength(0)
    expect(github.statuses).toHaveLength(0)
    expect(pi.requests).toHaveLength(0)
  })

  test("in-progress is claimed again only with --resume", async () => {
    const github = githubStub({ view: (number) => ({ ...issue(["type:feature", STATUSES.inProgress]), number }) })
    const pi = piStub([prBody("## Summary\n\nAdds the export."), JSON.stringify(review(true))])
    await run(makeDeps({ github: github.service, pi: pi.service }), ["type:feature", STATUSES.inProgress], {
      merge: false,
      resume: true,
    })
    expect(github.claims).toHaveLength(1)
  })

  test("the claim carries the runner label and drops another runner's", async () => {
    const github = githubStub({
      view: (number) => ({ ...issue(["type:feature", STATUSES.changesRequested, "runner:other"]), number }),
    })
    const pi = piStub([prBody("## Summary\n\nAddresses the review."), JSON.stringify(review(true))])
    await run(makeDeps({ github: github.service, pi: pi.service }), ["type:feature", STATUSES.changesRequested])
    expect(github.claims[0]?.labels).toEqual(["type:feature", STATUSES.inProgress, RUNNER_LABEL])
    expect(pi.requests[0]?.prompt).toContain("A reviewer asked for changes")
  })
})
