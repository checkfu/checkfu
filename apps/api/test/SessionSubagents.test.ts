import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { describe, expect, it } from "vitest"
import { RepoClient } from "../src/Repo/RepoClient.ts"
import type { RepoStub } from "../src/Repo/RepoClient.ts"
import { SessionClient, makeSessionClientFromStores } from "../src/Session/SessionClient.ts"
import { SessionRunner } from "../src/Session/SessionRunner.ts"
import type { SessionRunnerService } from "../src/Session/SessionRunner.ts"
import { WORKSPACE_COMMIT_STEP, makeSessionStore } from "../src/Session/SessionStore.ts"
import { sessionSubagent } from "../src/Session/SessionSubagents.ts"
import { makeTestDoSql } from "./helpers/DoSqlite.ts"

const PARENT = "sess_subagentparent"

type OpenSessionInput = Parameters<SessionRunnerService["openSession"]>[0]

const startSubagent = async (saved: ReadonlyArray<string>) => {
	const { sql, close } = makeTestDoSql()
	try {
		const store = makeSessionStore(sql)
		store.initSession({
			sessionId: PARENT,
			tenantId: "default",
			agentId: "agnt_1",
			agentVersion: 1,
			environmentId: "env_1",
			harness: "pi",
			model: "openrouter/test",
		})
		store.applyAction({ type: "start_turn", runId: "run_1" })
		await store.appendEvent({ eventId: "evt_task", turn: 1, type: "user.message", payload: {} })
		for (const commitId of saved) {
			await store.recordStep({
				runId: "",
				turn: 1,
				kind: WORKSPACE_COMMIT_STEP,
				commitId,
				payload: {},
			})
		}
		const forked: Array<{ readonly sourceCommitId: string; readonly newRefName: string }> = []
		const opened: Array<OpenSessionInput> = []
		const repo: Partial<RepoStub> = {
			forkRef: (input) => {
				forked.push(input)
				return Effect.succeed({ ok: true }) as never
			},
		}
		const reply = await Effect.runPromise(
			sessionSubagent(PARENT, 1, 0, JSON.stringify({ op: "start", task: "List the files." })).pipe(
				Effect.provide([
					Layer.succeed(
						SessionClient,
						makeSessionClientFromStores(() => store),
					),
					Layer.mock(SessionRunner, {
						getSession: () => Effect.succeed(null),
						openSession: (input) => {
							opened.push(input)
							return Effect.succeed({}) as never
						},
						sendUserMessage: () => Effect.succeed({ status: "ok" }) as never,
					}),
					Layer.mock(RepoClient, { forLineage: () => repo as RepoStub }),
				]),
			),
		)
		return { reply, forked, opened }
	} finally {
		close()
	}
}

describe("subagent_start", () => {
	it("branches the child's workspace from what the parent last saved", async () => {
		const { reply, forked, opened } = await startSubagent(["commit_first", "commit_saved"])
		expect(reply.is_error).toBe(false)
		expect(forked).toEqual([
			{ sourceCommitId: "commit_saved", newRefName: opened[0]?.ref_name ?? "missing" },
		])
		expect(reply.text).toContain("its own copy of the workspace as this session last saved it")
	})

	it("says the child starts with an empty workspace when the parent has saved none", async () => {
		const { reply, forked } = await startSubagent([])
		expect(forked).toEqual([])
		expect(reply.text).toContain("an empty workspace")
	})
})
