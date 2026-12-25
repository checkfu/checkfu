import * as Cloudflare from "@alchemy.run/cloudflare"
import { ApiAnswer } from "@checkfu/pi/openapi"
import type { ApiRequest } from "@checkfu/pi/openapi"
import { readCheck } from "@checkfu/integrations/api"
import {
	activateRequest,
	activationConfirmationRequest,
	deactivateRequest,
	readActivation,
	readActivationAcknowledgement,
	readDeactivation,
	readSubscription,
	readSubscriptionSecret,
	readUnsubscribe,
	renewRequest,
	subscribeRequest,
	subscriptionAccountRequest,
	subscriptionSecretRequest,
	unsubscribeRequest,
} from "@checkfu/integrations/subscriptions"
import type { SubscriptionBinding, SubscriptionInput } from "@checkfu/integrations/subscriptions"
import { parsePublicHttpsWebhookUrl } from "@checkfu/sdk/WebhookUrl"
import * as Config from "effect/Config"
import * as Base64 from "effect/encoding/Base64"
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
import type {
	VaultCatalogPollAnswer,
	VaultCatalogPollInput,
} from "../Connection/VaultCatalogPoll.ts"
import { makeWorkspaceCredentialCheck } from "../Connection/WorkspaceCredentials.ts"
import { SessionHostWorker } from "../Harness/SessionHost.ts"
import { INBOUND_REGISTRATION_ORIGIN_ENV } from "./Inbound.ts"
import { harnessCall } from "../HarnessCall.ts"

const MAX_RECEIPT_BYTES = 64 * 1024
const decodeAnswer = Schema.decodeUnknownOption(ApiAnswer)

const WEBHOOK_SECRET_PREFIX = "whsec_"

export function newInboundWebhookSecret(maxLength?: number): string {
	const bytes =
		maxLength === undefined
			? 32
			: Math.min(32, Math.floor((maxLength - WEBHOOK_SECRET_PREFIX.length) / 4) * 3)
	return WEBHOOK_SECRET_PREFIX + Base64.encode(crypto.getRandomValues(new Uint8Array(bytes)))
}

interface SubscriptionScope {
	readonly workspaceId: string
	readonly credential: WorkspaceCredential
}

type SubscriptionSource = Parameters<typeof subscribeRequest>[0]

interface SubscriptionVault {
	readonly hasCredential: WorkspaceCredentialCheck
	readonly poll?: (
		vault: string,
		credential: string,
		input: VaultCatalogPollInput,
		callId: string,
		authorization: string,
	) => Effect.Effect<VaultCatalogPollAnswer>
	readonly authorization: (vault: string, credential: string) => Effect.Effect<string | null>
	readonly send: (
		vault: string,
		credential: string,
		request: ApiRequest,
		callId: string,
		limit: number,
		authorization?: string,
	) => Effect.Effect<Schema.Json>
}

const refused = { status: "refused" } as const
const uncertain = { status: "uncertain" } as const
const unavailable = { status: "unavailable" } as const

const convert = async (request: Request): Promise<ApiRequest> => ({
	url: request.url,
	method: request.method,
	headers: [...request.headers],
	...(request.body === null ? {} : { body: await request.text() }),
})

export const makeInboundSubscription = ({
	hasCredential,
	authorization,
	send,
	poll,
}: SubscriptionVault) => {
	const exchange = Effect.fnUntraced(function* (
		{ workspaceId, credential }: SubscriptionScope,
		prepared: Request | null,
		callId: string,
		revision?: string,
		stillCurrent?: Effect.Effect<boolean>,
	) {
		if (
			prepared === null ||
			parsePublicHttpsWebhookUrl(prepared.url) === null ||
			!(yield* hasCredential(workspaceId, credential))
		) {
			return refused
		}
		const request = yield* Effect.promise(() => convert(prepared))
		if (stillCurrent !== undefined && !(yield* stillCurrent)) {
			return refused
		}
		const result = yield* harnessCall(
			Effect.suspend(() =>
				send(
					credential.vault_id,
					credential.credential_id,
					request,
					callId,
					MAX_RECEIPT_BYTES,
					revision,
				),
			),
		).pipe(Effect.option)
		if (Option.isNone(result)) {
			return uncertain
		}
		const answer = Option.getOrNull(decodeAnswer(result.value))
		if (answer?.ok === true) {
			return answer.status >= 200 && answer.status < 300 ? answer : uncertain
		}
		// Refused before anything was sent, and not for want of a new sign-in: the same call can be made again.
		return answer?.no_effect === true && answer.reconnect !== true ? unavailable : uncertain
	})
	// Only a renewal is tried again by a timer; every other call reports one that was not sent as unknown.
	const dispatch = (...call: Parameters<typeof exchange>) =>
		Effect.map(exchange(...call), (answer) =>
			answer.status === "unavailable" ? uncertain : answer,
		)

	const authorizationAccess = Effect.fnUntraced(function* (
		{ workspaceId, credential }: SubscriptionScope,
		expected: string,
	) {
		const revision = yield* harnessCall(
			Effect.gen(function* () {
				return (yield* hasCredential(workspaceId, credential))
					? yield* authorization(credential.vault_id, credential.credential_id)
					: null
			}),
		).pipe(Effect.option)
		return Option.isNone(revision)
			? ("unavailable" as const)
			: revision.value === expected
				? ("allowed" as const)
				: ("denied" as const)
	})

	const activeAuthorization = Effect.fnUntraced(function* ({
		workspaceId,
		credential,
	}: SubscriptionScope) {
		if (!(yield* hasCredential(workspaceId, credential))) {
			return null
		}
		return yield* harnessCall(
			Effect.suspend(() => authorization(credential.vault_id, credential.credential_id)),
		).pipe(Effect.orElseSucceed(() => null))
	})

	const checkAccount = Effect.fnUntraced(function* (
		scope: SubscriptionScope,
		source: SubscriptionSource,
		input: Pick<SubscriptionInput, "inputs" | "settings">,
		callId: string,
		expectedRevision?: string,
		stillCurrent?: Effect.Effect<boolean>,
	) {
		const preflight = yield* Effect.try({
			try: () => subscriptionAccountRequest(source, input),
			catch: () => refused,
		}).pipe(Effect.option)
		if (Option.isNone(preflight)) {
			return refused
		}
		if (preflight.value === null) {
			return { status: "unscoped" } as const
		}
		const revision = expectedRevision ?? (yield* activeAuthorization(scope))
		if (revision === null) {
			return refused
		}
		const { request, expectedAccount } = preflight.value
		const answer = yield* dispatch(scope, request, `${callId}:account`, revision, stillCurrent)
		if (!("ok" in answer)) {
			return refused
		}
		const receipt = yield* Effect.promise(() =>
			readCheck(
				source,
				new Response(answer.body === "" ? null : answer.body, { status: answer.status }),
			).catch(() => null),
		)
		return receipt?.ok === true && receipt.account === expectedAccount
			? ({ status: "verified", account: expectedAccount, revision } as const)
			: refused
	})

	const register = Effect.fnUntraced(function* (
		scope: SubscriptionScope,
		source: SubscriptionSource,
		input: SubscriptionInput,
		callId: string,
		stillCurrent?: Effect.Effect<boolean>,
	) {
		const url = parsePublicHttpsWebhookUrl(input.url)
		if (url === null) {
			return refused
		}
		const checked = yield* checkAccount(scope, source, input, callId, undefined, stillCurrent)
		if (checked.status === "refused") {
			return refused
		}
		const account = checked.status === "verified" ? checked.account : undefined
		const prepared = yield* Effect.try({
			try: () => subscribeRequest(source, { ...input, url }, account),
			catch: () => refused,
		}).pipe(Effect.option)
		if (Option.isNone(prepared)) {
			return refused
		}
		const revision =
			checked.status === "verified" ? checked.revision : yield* activeAuthorization(scope)
		if (revision === null) {
			return refused
		}
		const answer = yield* dispatch(scope, prepared.value.request, callId, revision, stillCurrent)
		if (!("ok" in answer)) {
			return answer
		}
		const receipt = yield* Effect.promise(() =>
			readSubscription(
				source,
				new Response(answer.body, { headers: { "content-type": "application/json" } }),
				{
					expectedCallbackUrl: url,
					expectedEvents: input.events,
					...(input.inputs === undefined ? {} : { expectedInputs: input.inputs }),
					...(input.nowMs === undefined ? {} : { nowMs: input.nowMs }),
					...(account === undefined ? {} : { verifiedAccount: account }),
				},
			).catch(() => null),
		)
		return receipt === null
			? uncertain
			: {
					status: "registered" as const,
					authorization: revision,
					id: receipt.id,
					secret: receipt.secret === null ? null : Redacted.make(receipt.secret),
					expiresAt: receipt.expiresAt,
				}
	})

	const renew = Effect.fnUntraced(function* (
		scope: SubscriptionScope,
		source: SubscriptionSource,
		binding: SubscriptionBinding & {
			readonly id: string
			readonly expiresAt: string
			readonly nowMs: number
			readonly authorization: string
		},
		callId: string,
		stillCurrent: Effect.Effect<boolean>,
	) {
		const previous = Date.parse(binding.expiresAt)
		if (!Number.isFinite(binding.nowMs) || !(previous > binding.nowMs)) {
			return refused
		}
		const prepared = yield* Effect.try({
			try: () => renewRequest(source, binding),
			catch: () => refused,
		}).pipe(Effect.option)
		if (Option.isNone(prepared) || prepared.value === null) {
			return refused
		}
		const access = yield* authorizationAccess(scope, binding.authorization)
		if (access !== "allowed") {
			return access === "unavailable" ? unavailable : refused
		}
		// `exchange` turns a failed send into `uncertain`, so what fails here failed before the send.
		const reached = yield* harnessCall(
			exchange(scope, prepared.value, callId, binding.authorization, stillCurrent),
		).pipe(Effect.option)
		if (Option.isNone(reached)) {
			return unavailable
		}
		const answer = reached.value
		if (!("ok" in answer)) {
			return answer
		}
		const receipt = yield* Effect.promise(() =>
			readSubscription(
				source,
				new Response(answer.body, { headers: { "content-type": "application/json" } }),
				{ phase: "renew", nowMs: binding.nowMs, expectedSubscriptionId: binding.id },
			).catch(() => null),
		)
		const expiresAt = receipt?.expiresAt ?? null
		return expiresAt !== null && Date.parse(expiresAt) > previous
			? { status: "renewed" as const, expiresAt }
			: uncertain
	})

	const retrieveSecret = Effect.fnUntraced(function* (
		scope: SubscriptionScope,
		source: SubscriptionSource,
		binding: SubscriptionBinding & { readonly id: string; readonly authorization: string },
		callId: string,
		stillCurrent?: Effect.Effect<boolean>,
	) {
		const prepared = yield* Effect.try({
			try: () => subscriptionSecretRequest(source, binding),
			catch: () => refused,
		}).pipe(Effect.option)
		if (
			Option.isNone(prepared) ||
			prepared.value === null ||
			(yield* activeAuthorization(scope)) !== binding.authorization
		) {
			return refused
		}
		const answer = yield* dispatch(
			scope,
			prepared.value,
			callId,
			binding.authorization,
			stillCurrent,
		)
		if (!("ok" in answer)) {
			return answer
		}
		const secret = yield* Effect.promise(() =>
			readSubscriptionSecret(
				source,
				new Response(answer.body === "" ? null : answer.body, { status: answer.status }),
			).catch(() => null),
		)
		return secret === null
			? uncertain
			: { status: "retrieved" as const, secret: Redacted.make(secret) }
	})

	const activate = Effect.fnUntraced(function* (
		scope: SubscriptionScope,
		source: SubscriptionSource,
		binding: SubscriptionBinding & {
			readonly id: string
			readonly receiverUrl: string
			readonly authorization: string
		},
		callId: string,
		stillCurrent?: Effect.Effect<boolean>,
	) {
		const prepared = yield* Effect.try({
			try: () => ({
				activation: activateRequest(source, binding),
				confirmation: activationConfirmationRequest(source, binding),
			}),
			catch: () => refused,
		}).pipe(Effect.option)
		if (
			Option.isNone(prepared) ||
			prepared.value.activation === null ||
			(yield* activeAuthorization(scope)) !== binding.authorization
		) {
			return refused
		}
		const answer = yield* dispatch(
			scope,
			prepared.value.activation,
			callId,
			binding.authorization,
			stillCurrent,
		)
		if (!("ok" in answer)) {
			return answer
		}
		let receipt = new Response(answer.body === "" ? null : answer.body, { status: answer.status })
		if (prepared.value.confirmation !== null) {
			const acknowledged = yield* Effect.promise(() =>
				readActivationAcknowledgement(source, receipt).catch(() => false),
			)
			if (!acknowledged) {
				return uncertain
			}
			const readback = yield* dispatch(
				scope,
				prepared.value.confirmation,
				`${callId}:confirm`,
				binding.authorization,
				stillCurrent,
			)
			if (!("ok" in readback)) {
				return uncertain
			}
			receipt = new Response(readback.body === "" ? null : readback.body, {
				status: readback.status,
			})
		}
		const confirmed = yield* Effect.promise(() =>
			readActivation(source, receipt, {
				expectedSubscriptionId: binding.id,
				expectedCallbackUrl: binding.receiverUrl,
			}).catch(() => false),
		)
		return confirmed ? { status: "activated" as const } : uncertain
	})

	const remove = Effect.fnUntraced(function* (
		scope: SubscriptionScope,
		source: SubscriptionSource,
		binding: SubscriptionBinding,
		callId: string,
		expectedRevision?: string,
	) {
		const prepared = yield* Effect.try({
			try: () => {
				const deactivation = deactivateRequest(source, binding)
				return {
					deactivation,
					directRemoval: deactivation === null ? unsubscribeRequest(source, binding) : null,
				}
			},
			catch: () => refused,
		}).pipe(Effect.option)
		if (Option.isNone(prepared)) {
			return refused
		}
		const { deactivation, directRemoval } = prepared.value
		if (
			(deactivation === null && directRemoval === null) ||
			(deactivation !== null && (expectedRevision === undefined || binding.id === null)) ||
			(expectedRevision !== undefined && (yield* activeAuthorization(scope)) !== expectedRevision)
		) {
			return refused
		}
		const checked = yield* checkAccount(scope, source, binding, callId, expectedRevision)
		if (checked.status === "refused") {
			return refused
		}
		const revision = checked.status === "verified" ? checked.revision : expectedRevision
		let removal = directRemoval
		if (deactivation !== null && binding.id !== null) {
			const id = binding.id
			const answer = yield* dispatch(scope, deactivation, `${callId}:deactivate`, revision)
			if (!("ok" in answer)) {
				return answer
			}
			const receipt = yield* Effect.promise(() =>
				readDeactivation(
					source,
					new Response(answer.body === "" ? null : answer.body, { status: answer.status }),
					id,
				).catch(() => null),
			)
			if (receipt === null) {
				return uncertain
			}
			removal = yield* Effect.try({
				try: () => unsubscribeRequest(source, binding, receipt),
				catch: () => uncertain,
			}).pipe(Effect.orElseSucceed(() => null))
			if (removal === null) {
				return uncertain
			}
		}
		const answer = yield* dispatch(scope, removal, callId, revision)
		if (!("ok" in answer)) {
			return answer
		}
		const confirmed = yield* Effect.promise(() =>
			readUnsubscribe(
				source,
				new Response(answer.body === "" ? null : answer.body),
				binding.id === null ? {} : { expectedSubscriptionId: binding.id },
			).catch(() => false),
		)
		return confirmed ? ({ status: "removed" } as const) : uncertain
	})

	const pollAuthorization = Effect.fnUntraced(function* (
		scope: SubscriptionScope,
		expected: string,
	) {
		return poll === undefined ? ("denied" as const) : yield* authorizationAccess(scope, expected)
	})

	const readPoll = Effect.fnUntraced(function* (
		scope: SubscriptionScope,
		input: VaultCatalogPollInput,
		callId: string,
		expected: string,
		stillCurrent: Effect.Effect<boolean>,
	) {
		if (poll === undefined) {
			return null
		}
		const access = yield* pollAuthorization(scope, expected)
		if (access !== "allowed") {
			return access === "unavailable" ? access : null
		}
		if (!(yield* stillCurrent)) {
			return null
		}
		const { vault_id, credential_id } = scope.credential
		return yield* harnessCall(
			Effect.suspend(() => poll(vault_id, credential_id, input, callId, expected)),
		).pipe(Effect.orElseSucceed(() => "unavailable" as const))
	})

	return { register, renew, retrieveSecret, activate, remove, readPoll, pollAuthorization }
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
				authorization: (vault, id) => harness.toolAuthorization(vault, id),
				poll: (vault, id, input, callId, revision) =>
					harness.catalogPoll(vault, id, input, callId, revision),
				send: (vault, id, request, callId, limit, revision) =>
					harness.apiCall(vault, id, request, callId, revision, limit),
			}),
		}
	}),
)
