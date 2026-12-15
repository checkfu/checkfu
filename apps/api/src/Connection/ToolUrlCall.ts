import type { CallerClaims } from "@checkfu/pi/mcp"
import { CALLER_TOKEN_HEADER, IDEMPOTENCY_KEY_HEADER } from "@checkfu/pi/mcp"
import {
	API_CALL_TIMEOUT_MS,
	ApiAnswer,
	openApiAnswerOf,
	uncertainApiAnswer,
} from "@checkfu/pi/openapi"
import type { ApiRequest } from "@checkfu/pi/openapi"
import { MAX_CUSTOM_TOOL_RESULT_LENGTH } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { MAX_MCP_REDIRECTS, isDestinationRefused, makeMcpNetwork } from "./McpDestination.ts"

/** One call of a custom tool that has a url, as the session object sends it. */
export interface ToolUrlCall {
	readonly url: string
	readonly vault_id: string | null
	readonly credential_id: string | null
	readonly body: string
	readonly idempotency_key: string
	readonly caller: CallerClaims
}

/** What a custom tool's url answered, as the tool's result. */
export interface ToolUrlAnswer {
	readonly text: string
	readonly is_error: boolean
	readonly accepted?: true
}

const TOOL_URL_RESPONSE_BYTES = MAX_CUSTOM_TOOL_RESULT_LENGTH * 4
const SUBJECT = "The tool's URL"
const decodeAnswer = Schema.decodeUnknownOption(ApiAnswer)

const clipped = (text: string): string =>
	text.length <= MAX_CUSTOM_TOOL_RESULT_LENGTH ? text : text.slice(0, MAX_CUSTOM_TOOL_RESULT_LENGTH)

const toolUrlAnswerOf = (answer: ApiAnswer): ToolUrlAnswer => {
	if (!answer.ok) {
		return { text: clipped(answer.message), is_error: true }
	}
	if (answer.status === 202) {
		return { text: "", is_error: false, accepted: true }
	}
	if (answer.status < 200 || answer.status > 299) {
		return {
			text: clipped(
				`${SUBJECT} answered ${answer.status}.${answer.body === "" ? "" : `\n\n${answer.body}`}`,
			),
			is_error: true,
		}
	}
	return answer.body.length > MAX_CUSTOM_TOOL_RESULT_LENGTH
		? {
				text: `${SUBJECT} answered with more than ${MAX_CUSTOM_TOOL_RESULT_LENGTH} characters, more than a tool result can hold. The call may have taken effect.`,
				is_error: true,
			}
		: { text: answer.body, is_error: false }
}

/** Sends one call to a custom tool's url, signed, keyed and through the destination check, and reads a bounded answer. */
export const callToolUrl = (
	call: ToolUrlCall,
	ports: {
		readonly network: typeof fetch
		readonly allowLoopback: boolean
		readonly sign: (claims: CallerClaims) => Effect.Effect<string | null>
		readonly vaultCall: (
			vaultId: string,
			credentialId: string,
			request: ApiRequest,
			callId: string,
			responseLimit: number,
		) => Effect.Effect<Schema.Json>
	},
): Effect.Effect<ToolUrlAnswer> =>
	Effect.gen(function* () {
		const token = yield* ports.sign(call.caller)
		if (token === null) {
			return {
				text: "The call could not be signed, so it was not sent: the deployment has no vault encryption key.",
				is_error: true,
			}
		}
		const request: ApiRequest = {
			method: "POST",
			url: call.url,
			headers: [
				["content-type", "application/json"],
				[IDEMPOTENCY_KEY_HEADER, call.idempotency_key],
				[CALLER_TOKEN_HEADER, token],
			],
			body: call.body,
		}
		if (call.vault_id !== null && call.credential_id !== null) {
			const answered = yield* ports.vaultCall(
				call.vault_id,
				call.credential_id,
				request,
				call.idempotency_key,
				TOOL_URL_RESPONSE_BYTES,
			)
			return Option.match(decodeAnswer(answered), {
				onNone: () =>
					toolUrlAnswerOf(
						uncertainApiAnswer("POST", "The answer from the tool's URL could not be read."),
					),
				onSome: toolUrlAnswerOf,
			})
		}
		const send = makeMcpNetwork(ports.network, ports.allowLoopback, MAX_MCP_REDIRECTS, SUBJECT)
		return yield* Effect.promise(async (): Promise<ToolUrlAnswer> => {
			const deadline = AbortSignal.timeout(API_CALL_TIMEOUT_MS)
			try {
				const response = await send(call.url, {
					method: request.method,
					headers: request.headers.map(([name, value]) => [name, value]),
					body: call.body,
					signal: deadline,
				})
				return toolUrlAnswerOf(
					await openApiAnswerOf(response, "POST", deadline, undefined, TOOL_URL_RESPONSE_BYTES),
				)
			} catch (error) {
				return toolUrlAnswerOf(
					isDestinationRefused(error)
						? { ok: false, message: error.message }
						: uncertainApiAnswer(
								"POST",
								deadline.aborted
									? `${SUBJECT} did not answer within ${API_CALL_TIMEOUT_MS / 1000} seconds.`
									: `${SUBJECT} could not be reached.`,
							),
				)
			}
		})
	})
