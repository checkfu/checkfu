import { toolUseIdFromEvent } from "@checkfu/domain/Session"
import { CheckfuApi } from "@checkfu/sdk/Api"
import { MAX_CUSTOM_TOOL_RESULT_LENGTH } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder"
import { SessionClient } from "../Session/SessionClient.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import { reject } from "./HttpHelpers.ts"

const BEARER = "bearer "

export const ToolCallbacksLive = HttpApiBuilder.group(CheckfuApi, "tool_callbacks", (handlers) =>
	Effect.gen(function* () {
		const sessions = yield* SessionClient
		const { directory } = yield* TenantClient
		const unknownCall = reject(
			401,
			"The callback token does not match a call of this session that its url accepted.",
		)
		return handlers.handle("answer", ({ params, headers, payload }) =>
			Effect.gen(function* () {
				const { authorization } = headers
				const token = authorization.toLowerCase().startsWith(BEARER)
					? authorization.slice(BEARER.length).trim()
					: ""
				if (token === "") {
					return yield* reject(401, "Send the call's callback_token as a Bearer token.")
				}
				const text = payload.content.map((block) => block.text).join("\n")
				if (text.length > MAX_CUSTOM_TOOL_RESULT_LENGTH) {
					return yield* reject(
						400,
						`A tool result holds at most ${MAX_CUSTOM_TOOL_RESULT_LENGTH} characters of text.`,
					)
				}
				// reaching a session's object creates it, which a caller with no credential must not do
				if ((yield* directory.lookupSessionDirectory(params.session_id)) === null) {
					return yield* unknownCall
				}
				const outcome = yield* sessions.forSession(params.session_id).answerToolCallback({
					tool_use_id: toolUseIdFromEvent(params.session_id, params.custom_tool_use_id),
					token,
					text,
					is_error: payload.is_error ?? false,
				})
				switch (outcome) {
					case "accepted":
						return { type: "tool_callback_accepted" as const }
					case "unknown":
						return yield* unknownCall
					case "answered":
						return yield* reject(409, "This call was already answered.")
					case "expired":
						return yield* reject(
							409,
							"This call no longer waits for an answer: its deadline passed or its session moved on.",
						)
				}
			}),
		)
	}),
)
