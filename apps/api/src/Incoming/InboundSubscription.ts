import * as Cloudflare from "@alchemy.run/cloudflare"
import { ApiAnswer } from "@checkfu/harnesses/openapi"
import type { ApiRequest } from "@checkfu/harnesses/openapi"
import {
	readSubscription,
	subscribeRequest,
	unsubscribeRequest,
} from "@checkfu/integrations/subscriptions"
import type { SubscriptionBinding, SubscriptionInput } from "@checkfu/integrations/subscriptions"
import { parsePublicHttpsWebhookUrl } from "@checkfu/sdk/WebhookUrl"
import * as Config from "effect/Config"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import type {
	WorkspaceCredential,
	WorkspaceCredentialCheck,
} from "../Connection/WorkspaceCredentials.ts"
import { makeWorkspaceCredentialCheck } from "../Connection/WorkspaceCredentials.ts"
import { SessionHostWorker } from "../Harness/SessionHost.ts"
import { INBOUND_REGISTRATION_ORIGIN_ENV } from "./Inbound.ts"
import { harnessCall } from "../HarnessCall.ts"

const MAX_RECEIPT_BYTES = 64 * 1024
const decodeAnswer = Schema.decodeUnknownOption(ApiAnswer)

interface SubscriptionScope {
	readonly workspaceId: string
	readonly credential: WorkspaceCredential
}

interface SubscriptionVault {
	readonly hasCredential: WorkspaceCredentialCheck
	readonly send: (
		vault: string,
		credential: string,
		request: ApiRequest,
		callId: string,
		limit: number,
	) => Effect.Effect<Schema.Json>
}

const refused = { status: "refused" } as const
const uncertain = { status: "uncertain" } as const

const convert = async (request: Request): Promise<ApiRequest> => ({
	url: request.url,
	method: request.method,
	headers: [...request.headers],
	...(request.body === null ? {} : { body: await request.text() }),
})

export const makeInboundSubscription = ({ hasCredential, send }: SubscriptionVault) => {
	const dispatch = Effect.fnUntraced(function* (
		{ workspaceId, credential }: SubscriptionScope,
		prepared: Request | null,
		callId: string,
	) {
		if (
			prepared === null ||
			parsePublicHttpsWebhookUrl(prepared.url) === null ||
			!(yield* hasCredential(workspaceId, credential))
		) {
			return refused
		}
		const request = yield* Effect.promise(() => convert(prepared))
		const result = yield* harnessCall(
			Effect.suspend(() =>
				send(credential.vault_id, credential.credential_id, request, callId, MAX_RECEIPT_BYTES),
			),
		).pipe(Effect.option)
		if (Option.isNone(result)) {
			return uncertain
		}
		const answer = Option.getOrNull(decodeAnswer(result.value))
		return answer?.ok === true && answer.status >= 200 && answer.status < 300 ? answer : uncertain
	})

	const register = Effect.fnUntraced(function* (
		scope: SubscriptionScope,
		source: string,
		input: SubscriptionInput,
		callId: string,
	) {
		const url = parsePublicHttpsWebhookUrl(input.url)
		if (url === null) {
			return refused
		}
		const prepared = yield* Effect.try({
			try: () => subscribeRequest(source, { ...input, url }),
			catch: () => refused,
		}).pipe(Effect.option)
		if (Option.isNone(prepared)) {
			return refused
		}
		const answer = yield* dispatch(scope, prepared.value.request, callId)
		if (!("ok" in answer)) {
			return answer
		}
		const receipt = yield* Effect.promise(() =>
			readSubscription(
				source,
				new Response(answer.body, { headers: { "content-type": "application/json" } }),
				input.nowMs === undefined ? undefined : { nowMs: input.nowMs },
			).catch(() => null),
		)
		return receipt === null
			? uncertain
			: {
					status: "registered" as const,
					id: receipt.id,
					secret: receipt.secret === null ? null : Redacted.make(receipt.secret),
					expiresAt: receipt.expiresAt,
				}
	})

	const remove = Effect.fnUntraced(function* (
		scope: SubscriptionScope,
		source: string,
		binding: SubscriptionBinding,
		callId: string,
	) {
		const prepared = yield* Effect.try({
			try: () => unsubscribeRequest(source, binding),
			catch: () => refused,
		}).pipe(Effect.option)
		const answer = yield* dispatch(scope, Option.getOrNull(prepared), callId)
		return "ok" in answer ? ({ status: "removed" } as const) : answer
	})

	return { register, remove }
}

export const InboundSubscription = Context.Reference<{
	readonly origin: string
	readonly operations: ReturnType<typeof makeInboundSubscription>
} | null>("@checkfu/api/Incoming/InboundSubscription", { defaultValue: () => null })

export const InboundSubscriptionLive = Layer.effect(
	InboundSubscription,
	Effect.gen(function* () {
		const configured = Option.getOrUndefined(
			yield* Config.option(Config.String(INBOUND_REGISTRATION_ORIGIN_ENV)),
		)
		const publicUrl = configured === undefined ? null : parsePublicHttpsWebhookUrl(configured)
		if (publicUrl === null) {
			return null
		}
		const url = new URL(publicUrl)
		if (url.href !== url.origin + "/") {
			return null
		}
		const harness = yield* Cloudflare.Workers.bindWorker(SessionHostWorker)
		return {
			origin: url.origin,
			operations: makeInboundSubscription({
				hasCredential: yield* makeWorkspaceCredentialCheck,
				send: (vault, id, request, callId, limit) =>
					harness.apiCall(vault, id, request, callId, undefined, limit),
			}),
		}
	}),
)
