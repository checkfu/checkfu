import { WorkflowHttp, WorkflowHttpRefused } from "@checkfu/domain/Automation"
import type { WorkflowHttpRequest } from "@checkfu/domain/Automation"
import {
	MAX_AUTOMATION_DECISION_INPUT_BYTES,
	MAX_AUTOMATION_HTTP_OUTPUT_BYTES,
	MAX_AUTOMATION_STORED_OUTPUT_BYTES,
} from "@checkfu/sdk/Schemas"
import { parsePublicHttpsWebhookUrl } from "@checkfu/sdk/WebhookUrl"
import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { harnessCall } from "../HarnessCall.ts"
import { ApiAnswer, openApiAnswerOf, uncertainApiAnswer } from "@checkfu/pi/openapi"
import { SessionHostWorker } from "../Harness/SessionHost.ts"
import {
	WEBHOOK_LOCAL_RUNTIME_ENV,
	WEBHOOK_LOCAL_RUNTIME_VALUE,
} from "../Webhooks/WebhookEgressConfig.ts"
import * as Config from "effect/Config"
import { makeWorkspaceCredentialCheck } from "../Connection/WorkspaceCredentials.ts"
import type { WorkspaceCredentialCheck } from "../Connection/WorkspaceCredentials.ts"

export const AutomationHttpNetwork = Context.Reference<typeof fetch>(
	"@checkfu/api/Workflow/AutomationHttpNetwork",
	{
		defaultValue: () => fetch,
	},
)

const utf8 = new TextEncoder()
const parseJson = Schema.decodeOption(Schema.fromJsonString(Schema.Json))
const decodeAnswer = Schema.decodeUnknownOption(ApiAnswer)
const refuse = (error_type: string, message: string) =>
	WorkflowHttpRefused.make({ error_type, message, unrecoverable: false })
const networkFailure = WorkflowHttpRefused.make({
	error_type: "http_failed",
	message: "The HTTP request failed. Check the destination before retrying.",
	unrecoverable: false,
	retryable: true,
})
const notAvailable = refuse(
	"http_unavailable",
	"This deployment could not use the selected vault credential.",
)
const oversized = (method: string) =>
	refuse(
		"http_result_too_large",
		uncertainApiAnswer(method, "The HTTP response exceeds the workflow output limit.").message,
	)

export const checkAutomationHttpRequest = Effect.fnUntraced(function* (
	request: WorkflowHttpRequest,
) {
	const url = parsePublicHttpsWebhookUrl(request.url)
	if (url === null) {
		return yield* Effect.fail(
			refuse("http_url_refused", "Use a public HTTPS URL without embedded credentials."),
		)
	}
	if (utf8.encode(JSON.stringify(request)).byteLength > MAX_AUTOMATION_DECISION_INPUT_BYTES) {
		return yield* Effect.fail(
			refuse("http_input_too_large", "The rendered request exceeds 64 KiB."),
		)
	}
	const headers = yield* Effect.try({
		try: () => new Headers(Object.fromEntries(request.headers)),
		catch: () => refuse("http_headers_refused", "A rendered request header is invalid."),
	})
	return { url, headers }
})

export const makeAutomationHttp = Effect.fnUntraced(function* (credentialed?: {
	readonly hasCredential: WorkspaceCredentialCheck
	readonly send: (
		vault: string,
		id: string,
		request: WorkflowHttpRequest,
		callId: string,
		outputLimit: number,
	) => Effect.Effect<Schema.Json>
}) {
	const network = yield* AutomationHttpNetwork
	const local = yield* Config.option(Config.String(WEBHOOK_LOCAL_RUNTIME_ENV)).pipe(Effect.orDie)
	const isLocal = Option.getOrUndefined(local) === WEBHOOK_LOCAL_RUNTIME_VALUE
	return WorkflowHttp.of({
		send: Effect.fn(function* ({ call_id, workspace_id, request, large_outputs }) {
			const outputLimit =
				large_outputs === true
					? MAX_AUTOMATION_STORED_OUTPUT_BYTES
					: MAX_AUTOMATION_HTTP_OUTPUT_BYTES
			const { url, headers } = yield* checkAutomationHttpRequest(request)
			let answer: ApiAnswer
			if (request.credential !== undefined) {
				if (credentialed === undefined) {
					return yield* Effect.fail(notAvailable)
				}
				if (!(yield* credentialed.hasCredential(workspace_id, request.credential))) {
					return yield* Effect.fail(
						refuse(
							"http_credential_unavailable",
							"The vault credential of this step is not available in this workspace. It may be archived or deleted. Choose another one in the step.",
						),
					)
				}
				const { vault_id, credential_id } = request.credential
				const reply = yield* harnessCall(
					Effect.suspend(() =>
						credentialed.send(vault_id, credential_id, { ...request, url }, call_id, outputLimit),
					),
				).pipe(Effect.mapError(() => networkFailure))
				const decoded = decodeAnswer(reply)
				if (Option.isNone(decoded)) {
					return yield* Effect.fail(networkFailure)
				}
				answer = decoded.value
				if (!answer.ok && answer.reconnect === true) {
					return yield* Effect.fail(
						refuse(
							"http_credential_reconnect_required",
							`Credential ${credential_id} needs to be reconnected: its sign-in no longer works. Sign in again or replace its tokens, then run again.`,
						),
					)
				}
			} else {
				if (isLocal && network === fetch) {
					return yield* Effect.fail(
						refuse(
							"http_unavailable",
							"This local runtime cannot guarantee public-only network access.",
						),
					)
				}
				answer = yield* Effect.tryPromise({
					try: async (signal) => {
						const deadline = AbortSignal.any([signal, AbortSignal.timeout(10_000)])
						const response = await network(url, {
							method: request.method,
							redirect: "manual",
							headers,
							...(request.body === undefined ? {} : { body: request.body }),
							signal: deadline,
						})
						return openApiAnswerOf(response, request.method, deadline, undefined, outputLimit)
					},
					catch: () => networkFailure,
				})
			}
			if (!answer.ok) {
				return yield* Effect.fail(
					answer.too_large === true ? oversized(request.method) : networkFailure,
				)
			}
			if (answer.status < 200 || answer.status >= 300) {
				return yield* Effect.fail(
					WorkflowHttpRefused.make({
						error_type: "http_status_refused",
						message: `The server returned HTTP ${answer.status}.`,
						unrecoverable: false,
						http_status: answer.status,
					}),
				)
			}
			const value = Option.getOrElse(parseJson(answer.body), () => answer.body)
			const output = { status: answer.status, body: value }
			if (utf8.encode(JSON.stringify(output)).byteLength > outputLimit) {
				return yield* Effect.fail(oversized(request.method))
			}
			return { output }
		}),
	})
})

export const AutomationHttpLive = WorkflowHttp.toLayer(
	Effect.gen(function* () {
		const harness = yield* Cloudflare.Workers.bindWorker(SessionHostWorker)
		return yield* makeAutomationHttp({
			hasCredential: yield* makeWorkspaceCredentialCheck,
			send: (vault, id, request, callId, outputLimit) => {
				const { credential: _credential, retry: _retry, ...apiRequest } = request
				return harness.apiCall(vault, id, apiRequest, callId, undefined, outputLimit)
			},
		})
	}),
)
