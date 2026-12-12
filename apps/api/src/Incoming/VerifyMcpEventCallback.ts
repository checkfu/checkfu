import { verifyMcpEventCallback } from "@checkfu/integrations/mcp-events"
import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import type { McpEventCallbackPorts } from "./McpEventCallbacks.ts"

const isJsonObject = Schema.is(Schema.JsonObject)

export const verifyBoundMcpEventCallback: McpEventCallbackPorts["verify"] = ({
	bytes,
	headers,
	secrets,
	nowMs,
	expectedEvent,
	expectedRemoteId,
}) =>
	Effect.promise(async () => {
		const verified = await verifyMcpEventCallback(
			{ method: "POST", headers, body: bytes },
			secrets.map(Redacted.value),
			{
				nowMs,
				expectedEvent,
				...(expectedRemoteId === null ? {} : { expectedSubscriptionId: expectedRemoteId }),
			},
		)
		if (!verified.ok) {
			return expectedRemoteId === null && verified.reason === "subscription_mismatch"
				? { type: "pending" as const }
				: null
		}
		if (verified.kind === "challenge") {
			return { type: "challenge" as const, challenge: verified.challenge }
		}
		return isJsonObject(verified.data)
			? {
					type: "event" as const,
					id: verified.id,
					event: verified.name,
					payload: {
						eventId: verified.id,
						name: verified.name,
						timestamp: verified.timestamp,
						data: verified.data,
						cursor: null,
					},
				}
			: null
	})
