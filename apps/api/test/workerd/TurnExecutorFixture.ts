import * as Cloudflare from "@alchemy.run/cloudflare"
import { AgentHarness } from "@checkfu/sdk/Schemas"
import * as Cause from "effect/Cause"
import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { PositiveInt } from "@checkfu/domain/Session"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import { ApiWorker } from "../../src/Api.ts"
import { COMPATIBILITY_DATE } from "../../src/Compatibility.ts"
import { TurnExecutor, TurnExecutorLive } from "../../src/Harness/TurnExecutor.ts"
import { placedStub, placement } from "../../src/Placement.ts"
import { SessionDO } from "../../src/Session/SessionDoDef.ts"
import {
	HarnessActionAnswer,
	HarnessTurnOutcome,
	HarnessTurnRequest,
	canonicalSessionOf,
} from "@checkfu/pi/session-protocol"
import type { WorkerFixture } from "./WorkerFixture.ts"

const operationFields = {
	conversation: Schema.String,
	operation: Schema.String,
}
const Route = AgentHarness

const TurnProbe = Schema.Union([
	Schema.Struct({
		kind: Schema.Literal("run"),
		conversation: Schema.String,
		request: HarnessTurnRequest,
	}),
	Schema.Struct({
		kind: Schema.Literal("recover"),
		...operationFields,
		segment: Schema.optionalKey(PositiveInt),
		harness: Schema.NullOr(Route),
	}),
	Schema.Struct({
		kind: Schema.Literal("abort"),
		...operationFields,
		harness: Schema.NullOr(AgentHarness),
	}),
	Schema.Struct({
		kind: Schema.Literal("pauseUsage"),
		...operationFields,
		harness: Route,
		pause: Schema.String,
		segment: PositiveInt,
	}),
	Schema.Struct({
		kind: Schema.Literal("answer"),
		conversation: Schema.String,
		harness: Route,
		toolUseId: Schema.String,
		answer: HarnessActionAnswer,
	}),
])
export type TurnProbe = typeof TurnProbe.Type

const decodeProbe = Schema.decodeUnknownOption(TurnProbe, { onExcessProperty: "error" })
const [ReplyOutcome, FailureOutcome, PauseOutcome] = HarnessTurnOutcome.members
const encodeOutcome = Schema.encodeSync(HarnessTurnOutcome)
const encodeRecovery = Schema.encodeSync(
	Schema.NullOr(
		Schema.Union([
			ReplyOutcome,
			FailureOutcome,
			PauseOutcome.mapFields((fields) => ({
				...fields,
				runtime: Schema.optionalKey(Schema.Literal("pi")),
			})),
		]),
	),
)

export class TurnExecutorTestWorker extends Cloudflare.Worker<
	TurnExecutorTestWorker,
	WorkerFixture
>()("TurnExecutorTestWorker") {}

export default TurnExecutorTestWorker.make(
	{
		main: import.meta.url,
		compatibility: { date: COMPATIBILITY_DATE },
		workersDev: false,
	},
	Effect.gen(function* () {
		const turns = yield* TurnExecutor
		const token = yield* Config.String("CHECKFU_API_KEY")
		const sessions = placedStub(
			yield* SessionDO.from(Cloudflare.Worker.ref(ApiWorker)),
			yield* Effect.orDie(placement),
		)
		// The harness admits and settles each model request with the session's own object, so
		// every contract conversation gets a real session held at the turn the probe runs. The
		// session is paused so its recovery alarm leaves the harness alone.
		const holdTurn = Effect.fn("TurnExecutorFixture.holdTurn")(function* (
			conversation: string,
			turn: number,
		) {
			const sessionId = canonicalSessionOf(conversation) ?? conversation
			const session = sessions(sessionId)
			if ((yield* session.getSnapshot()) === null) {
				yield* session.init({
					sessionId,
					tenantId: "wksp_turn_contract",
					agentId: "agnt_turn_contract",
					agentVersion: 1,
					environmentId: "env_turn_contract",
					harness: "pi",
					model: "turn-contract",
				})
				// Recovery leaves an archived session alone, however long a held turn runs.
				yield* session.patchDetails({ archived: true })
			}
			let state = yield* session.getState()
			while (state.turn < turn) {
				if (state.status === "running") {
					yield* session.applyAction({ type: "complete_turn", stopReason: "end_turn" })
				}
				yield* session.applyAction({ type: "start_turn", runId: `run_${state.turn + 1}` })
				state = yield* session.getState()
			}
		})
		return {
			fetch: Effect.gen(function* () {
				const request = yield* HttpServerRequest.HttpServerRequest
				const { pathname } = new URL(request.url, "http://fixture.test")
				if (request.method === "GET" && pathname === "/health") {
					return HttpServerResponse.empty({ status: 200 })
				}
				if (request.headers["authorization"] !== `Bearer ${token}`) {
					return HttpServerResponse.empty({ status: 401 })
				}
				if (request.method !== "POST" || pathname !== "/turn") {
					return HttpServerResponse.empty({ status: 404 })
				}
				const probe = decodeProbe(yield* Effect.orElseSucceed(request.json, () => null))
				if (Option.isNone(probe)) {
					return HttpServerResponse.empty({ status: 400 })
				}
				const input = probe.value
				switch (input.kind) {
					case "run":
						yield* holdTurn(input.conversation, input.request.turn)
						return HttpServerResponse.jsonUnsafe(
							encodeOutcome(yield* turns.runTurn(input.conversation, input.request)),
						)
					case "recover":
						return HttpServerResponse.jsonUnsafe(
							encodeRecovery(
								yield* turns.recoverTurn(
									input.conversation,
									input.operation,
									input.harness,
									input.segment,
								),
							),
						)
					case "abort":
						yield* turns.abortTurn(input.conversation, input.operation, input.harness)
						return HttpServerResponse.jsonUnsafe(true)
					case "pauseUsage":
						return HttpServerResponse.jsonUnsafe(
							yield* turns.pauseUsage(
								input.conversation,
								input.operation,
								input.pause,
								input.harness,
								input.segment,
							),
						)
					case "answer":
						return HttpServerResponse.jsonUnsafe(
							yield* turns.answerCall(
								input.conversation,
								input.toolUseId,
								input.answer,
								input.harness,
							),
						)
				}
			}).pipe(
				Effect.tapCause((cause) =>
					Effect.logError("Turn executor fixture failed", Cause.pretty(cause)),
				),
				Effect.orDie,
			),
		}
	}).pipe(Effect.provide(TurnExecutorLive)),
)
