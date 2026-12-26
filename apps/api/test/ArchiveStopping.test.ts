import { Harness, SessionId } from "@checkfu/domain/Session"
import { WorkspaceId } from "@checkfu/sdk/Schemas"
import { describe, expect, it } from "@effect/vitest"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schedule from "effect/Schedule"
import { makeSessionClientMemory } from "../src/Session/SessionClientMemory.ts"
import { SessionEventBusRemoteLive } from "../src/Session/SessionEventBus.ts"
import { SessionRunner, SessionRunnerLive } from "../src/Session/SessionRunner.ts"
import { makeTenantClientMemory } from "../src/Tenant/TenantClientMemory.ts"

const WORKSPACE_ID = WorkspaceId.make("ws_stopping")
const SESSION_ID = SessionId.make("sesn_stopping")

const archiving = (discardWorkspace: () => Effect.Effect<void>) => {
	const teardown = {
		interrupt: () => Effect.void,
		eraseSession: () => Effect.void,
		discardWorkspace,
	}
	const tenants = makeTenantClientMemory()
	const sessions = makeSessionClientMemory(undefined, { tenants: tenants.service, teardown })
	const layer = SessionRunnerLive.pipe(
		Layer.provide([
			sessions.layer,
			tenants.layer,
			SessionEventBusRemoteLive.pipe(Layer.provide(sessions.layer)),
			Layer.succeed(Harness, {
				...teardown,
				runTurn: () => Effect.never,
				storeRepositoryToken: () => Effect.void,
			}),
		]),
	)
	return Effect.gen(function* () {
		const runner = yield* SessionRunner
		yield* runner.openSession({
			session_id: SESSION_ID,
			workspace_id: WORKSPACE_ID,
			agent_id: "agnt_1",
			agent_version: 1,
			environment_id: "env_1",
			harness: "pi",
			agent_default_model_spend_limit_micro_usd: null,
			model: "openai/gpt-4o-mini",
			title: "Stopping",
			metadata_json: "{}",
			resources: [],
			mcp_server_credentials: [],
			machine_credentials: [],
			vault_ids: [],
		})
		return { answered: yield* runner.archiveSession(SESSION_ID, WORKSPACE_ID), runner }
	}).pipe(Effect.provide(layer), Effect.scoped)
}

describe("an archived session that is still being stopped", () => {
	it("says so until its machine's time is reported", async () => {
		const reported = Deferred.makeUnsafe<void>()
		await Effect.runPromise(
			Effect.gen(function* () {
				const { answered, runner } = yield* archiving(() => Deferred.await(reported))
				expect(answered).toMatchObject({ status: "terminated", stopping: true })
				expect(yield* runner.getSession(SESSION_ID)).toHaveProperty("stopping", true)
				yield* Deferred.succeed(reported, undefined)
				const stopped = yield* runner.getSession(SESSION_ID).pipe(
					Effect.repeat({
						until: (session) => session?.stopping === undefined,
						times: 100,
						schedule: Schedule.spaced("20 millis"),
					}),
				)
				expect(stopped).toMatchObject({ status: "terminated" })
				expect(stopped).not.toHaveProperty("stopping")
			}),
		)
	})

	it("says nothing when it stopped at once", async () => {
		await Effect.runPromise(
			Effect.gen(function* () {
				const { answered, runner } = yield* archiving(() => Effect.void)
				expect(answered).toMatchObject({ status: "terminated" })
				expect(answered).not.toHaveProperty("stopping")
				expect(yield* runner.getSession(SESSION_ID)).not.toHaveProperty("stopping")
			}),
		)
	})
})
