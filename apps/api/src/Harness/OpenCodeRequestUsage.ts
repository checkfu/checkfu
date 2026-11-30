import { SessionId } from "@checkfu/domain/Session/Session.id"
import { emptyTokenCounts } from "@checkfu/domain/Usage/UsageTypes"
import * as Schema from "effect/Schema"
import type { SessionRequest } from "@opencode/plugin/promise/session"
import type { ModelUsageRecorder } from "../Pi/ModelUsageCalls.ts"
import type { HarnessTurnRequest } from "./TurnContract.ts"
import { readNativeBody } from "./Native/NativeBody.ts"
import { openCodeOperationOf } from "./OpenCodeToolPauses.ts"
import { meteredModelStream, modelRequestCost, providerModelPrice } from "./ProviderModelUsage.ts"
import type { ProviderTokenCounts } from "./ProviderModelUsage.ts"

const decodePayload = Schema.decodeUnknownSync(
	Schema.Struct({
		model: Schema.String,
		stream: Schema.Literal(true),
		metadata: Schema.Struct({ user_id: Schema.String }),
	}),
)

const decodeObject = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject))

export const openCodeRequestUsage = (options: {
	readonly endpoint: URL
	readonly session: string
	readonly record: ModelUsageRecorder
	readonly readRequest: (operation: string) => HarnessTurnRequest | undefined
	readonly ownsRequest: (operation: string, message: string) => boolean
}) => {
	const session_id = SessionId.make(options.session)
	return {
		mark: (request: SessionRequest, boundary: string | undefined) => {
			if (boundary !== undefined) {
				// Request options survive provider retries and compaction's transcript reduction.
				// The transport removes the identifier before it sends the provider request.
				request.options.metadata = { user_id: boundary }
			}
		},
		fetch: async (input: Request | URL | string, init?: RequestInit): Promise<Response> => {
			const request = new Request(input, init)
			const url = new URL(request.url)
			if (url.origin !== options.endpoint.origin || url.pathname !== options.endpoint.pathname) {
				return fetch(request)
			}
			const { signal } = request
			const body = await readNativeBody(request, signal)
			if (request.method !== "POST" || body === null) {
				throw new Error("OpenCode sent an invalid model request.")
			}
			const payload = { ...decodeObject(body) }
			const {
				model,
				metadata: { user_id: message },
			} = decodePayload(payload)
			const operation = openCodeOperationOf(message)
			const owner = operation === undefined ? undefined : options.readRequest(operation)
			if (owner === undefined || owner.modelId !== model || owner.provider !== "anthropic") {
				throw new Error("OpenCode could not identify the turn issuing this model request.")
			}
			const active = () => !signal.aborted && options.ownsRequest(owner.operationId, message)
			if (!active()) {
				throw new Error("OpenCode's model request belongs to an inactive turn segment.")
			}
			delete payload["metadata"]
			const headers = new Headers(request.headers)
			headers.delete("content-length")
			const upstreamRequest = new Request(request.url, {
				method: "POST",
				body: JSON.stringify(payload),
				headers,
				signal,
				redirect: "manual",
			})
			const pricing = providerModelPrice("anthropic", model)
			const request_id = crypto.randomUUID()
			await options.record.begin({
				session_id,
				request_id,
				turn: owner.turn,
				provider: owner.provider,
				model,
				pricing_json: JSON.stringify(pricing),
			})
			let dispatched = false
			let settlement: Promise<void> | undefined
			const settle = (counts?: ProviderTokenCounts) =>
				(settlement ??= options.record.settle({
					session_id,
					request_id,
					usage_known: !dispatched || counts !== undefined,
					...(counts ?? emptyTokenCounts),
					cost: dispatched
						? modelRequestCost(pricing, counts)
						: { type: "cancelled_before_dispatch", micro_usd: 0 },
				}))
			try {
				if (!active()) {
					throw new Error("OpenCode's model request lost its turn before dispatch.")
				}
				dispatched = true
				const upstream = await fetch(upstreamRequest)
				if (
					!upstream.ok ||
					upstream.body === null ||
					upstream.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !==
						"text/event-stream"
				) {
					await settle()
					return upstream
				}
				return new Response(
					meteredModelStream(upstream.body, "anthropic", { active }, settle),
					upstream,
				)
			} catch (error) {
				await settle()
				throw error
			}
		},
	}
}
