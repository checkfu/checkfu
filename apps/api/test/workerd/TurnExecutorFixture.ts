import * as Cloudflare from "@alchemy.run/cloudflare"
import { AgentHarness } from "@checkfu/sdk/Schemas"
import * as Cause from "effect/Cause"
import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { PositiveInt } from "@checkfu/domain/Session/SessionTypes"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import { COMPATIBILITY_DATE } from "../../src/Compatibility.ts"
import { TurnExecutor, TurnExecutorLive } from "../../src/Harness/TurnExecutor.ts"
import {
	HarnessActionAnswer,
	HarnessTurnRequest,
} from "@checkfu/cloudflare-harnesses/session-protocol"
import { placedStub } from "../../src/Placement.ts"
import { OpenCodeReceiptCase, OpenCodeReceiptProbe } from "./OpenCodeReceiptFixture.ts"

const operationFields = {
	conversation: Schema.String,
	operation: Schema.String,
}
const Route = Schema.Union([AgentHarness, Schema.Literal("alternate")])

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
		segment: Schema.optionalKey(PositiveInt),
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
const receiptPath = "/opencode-receipt/"
const isReceiptCase = Schema.is(OpenCodeReceiptCase)

export class TurnExecutorTestWorker extends Cloudflare.Worker<
	TurnExecutorTestWorker,
	Record<never, never>
>()("TurnExecutorTestWorker") {}

export default TurnExecutorTestWorker.make(
	{
		main: import.meta.url,
		compatibility: { date: COMPATIBILITY_DATE },
		workersDev: false,
	},
	Effect.gen(function* () {
		const turns = yield* TurnExecutor
		const receiptProbe = placedStub(yield* OpenCodeReceiptProbe, {})
		const token = yield* Config.String("CHECKFU_API_KEY")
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
				const mode = pathname.slice(receiptPath.length)
				if (pathname.startsWith(receiptPath) && isReceiptCase(mode)) {
					const probe = receiptProbe(mode)
					if (request.method === "POST") {
						return HttpServerResponse.jsonUnsafe(yield* probe.prepare(mode))
					}
					if (request.method === "GET") {
						return HttpServerResponse.jsonUnsafe(yield* probe.snapshot())
					}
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
						return HttpServerResponse.jsonUnsafe(
							yield* turns.runTurn(input.conversation, input.request),
						)
					case "recover":
						return HttpServerResponse.jsonUnsafe(
							yield* turns.recoverTurn(
								input.conversation,
								input.operation,
								input.harness,
								input.segment,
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
