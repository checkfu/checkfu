import {
	mcpEventDiscoveryRequest,
	mcpEventListRequest,
	mcpEventSubscribeRequest,
	mcpEventUnsubscribeRequest,
	readMcpEventCapabilities,
	readMcpEventLease,
	readMcpEventList,
	readMcpEventRemoval,
} from "@checkfu/integrations/mcp-events"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import type * as Schema from "effect/Schema"
import type { McpEventRpcRequest, McpEventRpcResult } from "../Connection/McpEventRpc.ts"
import type { SessionHostShape } from "../Harness/SessionHost.ts"

const MAX_DISCOVERY_PAGES = 8

interface McpControlTarget {
	readonly workspaceId: string
	readonly vaultId: string
	readonly credentialId: string
	readonly authorization: string
	readonly address: string
}

type SubscriptionTarget = McpControlTarget & {
	readonly name: string
	readonly args: Schema.JsonObject
	readonly callbackUrl: string
}

const refused = { status: "refused" } as const
const uncertain = { status: "uncertain" } as const

export const makeMcpEventControl = (
	host: Pick<SessionHostShape, "mcpEventRpc">,
	hasCredential: (target: McpControlTarget) => Effect.Effect<boolean>,
) => {
	const dispatch = Effect.fnUntraced(function* (
		target: McpControlTarget,
		build: () => McpEventRpcRequest,
	): Effect.fn.Return<McpEventRpcResult> {
		if (host.mcpEventRpc === undefined || !(yield* hasCredential(target))) {
			return refused
		}
		const request = yield* Effect.option(Effect.try({ try: build, catch: () => refused }))
		if (Option.isNone(request)) {
			return refused
		}
		const { value } = request
		return yield* host.mcpEventRpc(
			target.vaultId,
			target.credentialId,
			target.address,
			value,
			String(value.id),
			target.authorization,
		)
	})

	const discover = Effect.fnUntraced(function* (target: McpControlTarget, operationId: string) {
		const discoveryId = operationId + "/discover"
		const discovery = yield* dispatch(target, () => mcpEventDiscoveryRequest(discoveryId))
		if (discovery.status !== "received") {
			return discovery
		}
		const capability = readMcpEventCapabilities(discovery.message, discoveryId)
		if (!capability.ok || !capability.advertised) {
			return refused
		}
		const cursors = new Set<string>()
		const events = new Set<string>()
		let cursor: string | undefined
		for (let page = 1; page <= MAX_DISCOVERY_PAGES; page += 1) {
			const id = operationId + "/list/" + page
			const response = yield* dispatch(target, () => mcpEventListRequest(id, cursor))
			if (response.status !== "received") {
				return response
			}
			const list = readMcpEventList(response.message, id)
			if (!list.ok) {
				return refused
			}
			for (const event of list.webhookEvents) {
				events.add(event)
			}
			cursor = list.nextCursor
			if (cursor === undefined) {
				return { status: "listed" as const, events: Array.from(events) }
			}
			if (cursors.has(cursor)) {
				return refused
			}
			cursors.add(cursor)
		}
		return refused
	})

	const subscribe = Effect.fnUntraced(function* (
		target: SubscriptionTarget,
		operationId: string,
		secret: Redacted.Redacted<string>,
		nowMs: number,
		expectedId?: string,
	) {
		const response = yield* dispatch(target, () =>
			mcpEventSubscribeRequest(operationId, { ...target, secret: Redacted.value(secret) }),
		)
		if (response.status !== "received") {
			return response
		}
		const lease = readMcpEventLease(response.message, operationId, {
			nowMs,
			...(expectedId === undefined ? {} : { expectedId }),
		})
		return lease.ok
			? { status: "confirmed" as const, id: lease.id, refreshBefore: lease.refreshBefore }
			: uncertain
	})

	const remove = Effect.fnUntraced(function* (target: SubscriptionTarget, operationId: string) {
		const response = yield* dispatch(target, () => mcpEventUnsubscribeRequest(operationId, target))
		if (response.status !== "received") {
			return response
		}
		return readMcpEventRemoval(response.message, operationId).ok
			? { status: "removed" as const }
			: uncertain
	})

	return { discover, subscribe, remove }
}
