import { EnvironmentId } from "@checkfu/domain/Environment/Environment.id"
import { canonicalSessionOf } from "@checkfu/harnesses/session-protocol"
import * as Effect from "effect/Effect"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import {
	NATIVE_RELAY_CONVERSATION_HEADER,
	NATIVE_RELAY_ORIGIN,
} from "../Workspace/MachineEgress.ts"

export const RUNNER_RELAY_PATH_PREFIX = "/v1/runner/relay"
export const RUNNER_KEY_HEADER = "x-checkfu-runner-key"
export const RUNNER_ENVIRONMENT_HEADER = "x-checkfu-environment-id"

const decodeEnvironmentId = Schema.decodeUnknownOption(EnvironmentId)

export const isRunnerRelayPath = (pathname: string): boolean =>
	pathname === RUNNER_RELAY_PATH_PREFIX || pathname.startsWith(`${RUNNER_RELAY_PATH_PREFIX}/`)

export interface RunnerRelayDependencies {
	readonly verifyRunnerKey: (
		environmentId: EnvironmentId,
		presented: string,
	) => Effect.Effect<boolean>
	readonly sessionEnvironmentId: (sessionId: string) => Effect.Effect<string | null>
	readonly resolveConversation?: (sessionId: string) => Effect.Effect<string>
	readonly forwardRelay: (conversation: string, request: Request) => Promise<Response>
}

export const handleRunnerRelayRequest = (deps: RunnerRelayDependencies, webRequest: Request) =>
	Effect.gen(function* () {
		const rawEnvId = webRequest.headers.get(RUNNER_ENVIRONMENT_HEADER)?.trim()
		const runnerKey = webRequest.headers.get(RUNNER_KEY_HEADER)?.trim()
		const conversation = webRequest.headers.get(NATIVE_RELAY_CONVERSATION_HEADER)?.trim()
		if (rawEnvId === undefined || rawEnvId === "" || runnerKey === undefined || runnerKey === "") {
			return new Response("Missing runner authentication headers.", { status: 401 })
		}
		const decodedEnvId = decodeEnvironmentId(rawEnvId)
		if (Option.isNone(decodedEnvId)) {
			return new Response("Invalid runner environment id.", { status: 401 })
		}
		const environmentId = decodedEnvId.value
		const authorized = yield* deps.verifyRunnerKey(environmentId, runnerKey)
		if (!authorized) {
			return new Response("Invalid runner key for this environment.", { status: 401 })
		}
		if (conversation === undefined || conversation === "") {
			return new Response("Missing conversation header for runner relay.", { status: 400 })
		}
		const sessionId = canonicalSessionOf(conversation)
		if (sessionId === undefined) {
			return new Response("Invalid conversation id for runner relay.", { status: 400 })
		}
		const ownerEnvironmentId = yield* deps.sessionEnvironmentId(sessionId)
		if (ownerEnvironmentId !== environmentId) {
			return new Response("This runner is not authorized to relay for the requested session.", {
				status: 403,
			})
		}

		const incomingUrl = new URL(webRequest.url)
		const suffix = incomingUrl.pathname.slice(RUNNER_RELAY_PATH_PREFIX.length) || "/"
		const targetUrl = new URL(NATIVE_RELAY_ORIGIN)
		targetUrl.pathname = suffix
		targetUrl.search = incomingUrl.search
		const headers = new Headers(webRequest.headers)
		headers.delete("host")
		headers.delete(RUNNER_KEY_HEADER)
		headers.delete(RUNNER_ENVIRONMENT_HEADER)
		headers.delete(NATIVE_RELAY_CONVERSATION_HEADER)

		const method = webRequest.method
		const hasBody = method !== "GET" && method !== "HEAD" && webRequest.body !== null
		const requestInit: RequestInit & { readonly duplex?: "half" } = {
			method,
			headers,
			redirect: "manual",
			...(hasBody ? { body: webRequest.body, duplex: "half" } : {}),
		}
		const forwarded = new Request(targetUrl.href, requestInit)
		const targetConversation =
			conversation === sessionId && deps.resolveConversation !== undefined
				? yield* deps.resolveConversation(sessionId)
				: conversation
		return yield* Effect.promise(() => deps.forwardRelay(targetConversation, forwarded))
	})

export const makeRunnerRelayHttpHandler = (deps: RunnerRelayDependencies) =>
	Effect.gen(function* () {
		const request = yield* HttpServerRequest.HttpServerRequest
		const webRequest = yield* HttpServerRequest.toWeb(request)
		const response = yield* handleRunnerRelayRequest(deps, webRequest)
		return HttpServerResponse.fromWeb(response)
	}).pipe(Effect.orDie)
