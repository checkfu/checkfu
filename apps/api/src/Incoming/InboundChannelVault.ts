import * as Cloudflare from "@alchemy.run/cloudflare"
import { decodeCredentialAuth } from "@checkfu/domain/Vault"
import { ApiAnswer } from "@checkfu/pi/openapi"
import type { ApiRequest } from "@checkfu/pi/openapi"
import {
	CHANNEL_REPLY_IDEMPOTENCY_HEADER,
	channelCredentialCheckRequest,
	channelResourceIdentityRequest,
	channelResourceMessageRequest,
	channelResourceReplyRequest,
	channelResourceSubscriptionListRequest,
	createChannelResourceSubscription,
	maintainChannelResourceSubscription,
	readChannelResourceIdentity,
	readChannelResourceMessage,
	readChannelResourceReply,
	readChannelResourceSubscription,
	readChannelResourceSubscriptionPage,
	formMessageInstallationRequest,
	formMessageReplyRequest,
	readFormMessageInstallation,
	readFormMessageLookup,
	readFormMessageReply,
	channelActionRequest,
	channelActionUpdateRequest,
	channelPrivateConversationChecks,
	channelReplyRequest,
	channelSharedConversationCheck,
	channelSignedConversationCheck,
	channelTypingRequest,
	readChannelAction,
	readChannelActionUpdate,
	readChannelCredentialCheck,
	readChannelPrivateIdentity,
	readChannelReply,
	readChannelSharedConversation,
	readChannelSignedConversationIdentity,
	readChannelTyping,
} from "@checkfu/integrations/channel-messages"
import type {
	CatalogChannelSource,
	ChannelActionMessage,
	ChannelAddress,
	channelResourceSubscriptionDestinations,
	ChannelResourceSubscriptionInput,
} from "@checkfu/integrations/channel-messages"
import { credentialBinding, matchesBinding, TOKEN_PLACEHOLDER } from "@checkfu/sdk/CredentialTarget"
import type { CredentialSend } from "@checkfu/sdk/CredentialTarget"
import { parsePublicHttpsWebhookUrl } from "@checkfu/sdk/WebhookUrl"
import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { retryAfterMs } from "../Connection/OAuthRefreshOutcome.ts"
import { makeWorkspaceCredentialReader } from "../Connection/WorkspaceCredentials.ts"
import type { WorkspaceCredential } from "../Connection/WorkspaceCredentials.ts"
import { harnessCall } from "../HarnessCall.ts"
import type { HarnessCallFailed } from "../HarnessCall.ts"
import { SessionHostWorker } from "../Harness/SessionHost.ts"
import type {
	ChannelImageDownload,
	ChannelFileRequest,
	ChannelImageSource,
} from "../Connection/VaultChannelFile.ts"
import { catalogChannel } from "./CatalogChannels.ts"
import { STANDARD_WEBHOOK_HEADERS, signStandardWebhook } from "../Webhooks/WebhookSigning.ts"

interface Scope {
	readonly workspaceId: string
	readonly credential: WorkspaceCredential
}

interface BoundScope extends Scope {
	readonly authorization: string
}

type ResourceSubscriptionOperation =
	| { readonly action: "create" }
	| { readonly action: "confirm" | "renew" | "remove"; readonly id: string }

interface ChannelTransport {
	readonly hasCredential: (
		workspaceId: string,
		credential: WorkspaceCredential,
		destination?: string,
		options?: { readonly requirePrefix?: boolean; readonly reservedHeader?: string | undefined },
	) => Effect.Effect<boolean>
	readonly sendRule: (
		workspaceId: string,
		credential: WorkspaceCredential,
		destination: string,
	) => Effect.Effect<CredentialSend | null>
	readonly authorization: (
		credential: WorkspaceCredential,
	) => Effect.Effect<string | null, HarnessCallFailed>
	readonly send: (
		credential: WorkspaceCredential,
		request: ApiRequest,
		callId: string,
		authorization: string,
		responseLimit?: number,
	) => Effect.Effect<Schema.Json, HarnessCallFailed>
	readonly file: (
		credential: WorkspaceCredential,
		authorization: string,
		source: ChannelImageSource,
		file: ChannelFileRequest,
		callId: string,
	) => Effect.Effect<ChannelImageDownload, HarnessCallFailed>
}

/**
 * Why a message did not reach the chat. `throttled` and `unavailable` are sent again; `uncertain`
 * had no answer, so the message may have arrived and is not. `absent` says the bot is not in the chat.
 */
export type ChannelSendFailure =
	| { readonly status: "refused" | "credential" | "uncertain" | "absent" }
	| { readonly status: "throttled" | "unavailable"; readonly retryAfterMs?: number }
export type ChannelSendOutcome =
	| { readonly status: "sent"; readonly messageId?: string }
	| ChannelSendFailure

const SENT: ChannelSendOutcome = { status: "sent" }
const REFUSED: ChannelSendOutcome = { status: "refused" }

const decodeRefusal = Schema.decodeUnknownOption(
	Schema.fromJsonString(Schema.Struct({ error: Schema.String })),
)
/** What the error word Slack sends with a 200 says about a refused message. Any other word is a plain refusal. */
const refusalOf = (source: CatalogChannelSource, body: string): ChannelSendOutcome => {
	if (source !== "slack") {
		return REFUSED
	}
	switch (Option.getOrUndefined(decodeRefusal(body))?.error) {
		case "account_inactive":
		case "invalid_auth":
		case "not_authed":
		case "token_expired":
		case "token_revoked":
			return { status: "credential" }
		case "channel_not_found":
		case "not_in_channel":
			return { status: "absent" }
		default:
			return REFUSED
	}
}

/** The failure a vendor's answer stands for, with the wait a 429 or 5xx asked for. */
export const channelSendFailure = (
	status: number,
	retryAfter: string | null | undefined,
	now: number,
): ChannelSendFailure => {
	if (status !== 429 && status < 500) {
		return { status: status === 401 ? "credential" : "refused" }
	}
	const asked = retryAfterMs(retryAfter ?? null, now)
	return {
		status: status === 429 ? "throttled" : "unavailable",
		...(asked === null ? {} : { retryAfterMs: asked }),
	}
}

const withoutAccess = (access: "unavailable" | "ended"): ChannelSendFailure => ({
	status: access === "ended" ? "credential" : "unavailable",
})

type FormReadRequest = Parameters<typeof readFormMessageLookup>[2] & {
	readonly request: Request
}

const decode = Schema.decodeUnknownOption(ApiAnswer)

const replyHeader = (request: Request, key: string | undefined) =>
	key !== undefined && request.headers.get(CHANNEL_REPLY_IDEMPOTENCY_HEADER) === key
		? CHANNEL_REPLY_IDEMPOTENCY_HEADER
		: undefined

export const makeInboundChannelVault = (transport: ChannelTransport) => {
	const revision = Effect.fnUntraced(function* (
		{ workspaceId, credential }: Scope,
		destination?: string,
		reservedHeader?: string,
	) {
		if (
			!(yield* transport.hasCredential(workspaceId, credential, destination, { reservedHeader }))
		) {
			return { state: "ended" } as const
		}
		const checked = yield* transport.authorization(credential).pipe(Effect.option)
		if (Option.isNone(checked)) {
			return { state: "unavailable" } as const
		}
		return checked.value === null
			? ({ state: "ended" } as const)
			: ({ state: "held", authorization: checked.value } as const)
	})
	const active = (scope: BoundScope, destination?: string, reservedHeader?: string) =>
		Effect.map(revision(scope, destination, reservedHeader), (current) =>
			current.state === "unavailable"
				? ("unavailable" as const)
				: current.state === "held" && current.authorization === scope.authorization
					? ("active" as const)
					: ("ended" as const),
		)
	const exchange = Effect.fnUntraced(function* (
		scope: BoundScope,
		request: Request,
		callId: string,
		statuses: ReadonlyArray<number> = [200],
		responseLimit?: number,
	): Effect.fn.Return<{ readonly response: Response } | ChannelSendFailure> {
		if (parsePublicHttpsWebhookUrl(request.url) === null) {
			return REFUSED
		}
		const access = yield* active(scope)
		if (access !== "active") {
			return withoutAccess(access)
		}
		const body = request.body === null ? undefined : yield* Effect.promise(() => request.text())
		const wire = yield* transport
			.send(
				scope.credential,
				{
					url: request.url,
					method: request.method,
					headers: [...request.headers],
					...(body === undefined ? {} : { body }),
				},
				callId,
				scope.authorization,
				responseLimit,
			)
			.pipe(Effect.option)
		const parsed = Option.isNone(wire) ? null : Option.getOrNull(decode(wire.value))
		if (parsed === null) {
			return { status: "uncertain" }
		}
		if (!parsed.ok) {
			return {
				status:
					parsed.reconnect === true
						? "credential"
						: parsed.no_effect === true
							? "unavailable"
							: "uncertain",
			}
		}
		return statuses.includes(parsed.status)
			? {
					response: new Response(parsed.status === 204 ? null : parsed.body, {
						status: parsed.status,
					}),
				}
			: channelSendFailure(parsed.status, parsed.retry_after, yield* Clock.currentTimeMillis)
	})
	const send = (...args: Parameters<typeof exchange>) =>
		Effect.map(exchange(...args), (answer) => ("response" in answer ? answer.response : null))

	const sharedReceipt = Effect.fnUntraced(function* (
		scope: BoundScope,
		source: CatalogChannelSource,
		address: ChannelAddress,
		callId: string,
	) {
		const { route, space, thread } = address
		if (route === undefined || thread !== null) {
			return null
		}
		const read = channelSharedConversationCheck(source, space)
		if (read === null) {
			return null
		}
		const response = yield* send(scope, read.request, callId)
		return response === null
			? null
			: yield* Effect.promise(() => readChannelSharedConversation(source, response, route, space))
	})

	type FormRecipient = { readonly account: string; readonly recipient: string }

	const resourceIdentity = Effect.fnUntraced(function* (
		scope: Scope,
		source: CatalogChannelSource,
		callId: string,
		expected?: BoundScope["authorization"],
	) {
		const prepared = channelResourceIdentityRequest(source)
		if (prepared === null) {
			return null
		}
		const { request } = prepared
		const current = yield* revision(scope, request.url)
		if (
			current.state !== "held" ||
			(expected !== undefined && current.authorization !== expected)
		) {
			return null
		}
		const bound = { ...scope, authorization: current.authorization }
		const response = yield* send(bound, request, callId)
		const identity =
			response === null
				? null
				: yield* Effect.promise(() => readChannelResourceIdentity(source, response))
		return identity !== null && (yield* active(bound, request.url)) === "active"
			? { identity, authorization: bound.authorization }
			: null
	})

	return {
		resource: {
			identity: resourceIdentity,
			setup: Effect.fnUntraced(function* (
				scope: Scope,
				source: CatalogChannelSource,
				targets: NonNullable<ReturnType<typeof channelResourceSubscriptionDestinations>>,
				callId: string,
			) {
				for (const url of targets.prefixes) {
					if (
						!(yield* transport.hasCredential(scope.workspaceId, scope.credential, url, {
							requirePrefix: true,
						}))
					) {
						return null
					}
				}
				return yield* resourceIdentity(scope, source, callId)
			}),
			subscription: Effect.fnUntraced(function* (
				scope: BoundScope,
				source: CatalogChannelSource,
				input: ChannelResourceSubscriptionInput,
				operation: ResourceSubscriptionOperation,
				callId: string,
			) {
				const { action } = operation
				const request =
					action === "create"
						? createChannelResourceSubscription(source, input)?.request
						: maintainChannelResourceSubscription(source, operation.id, input)?.[action]
				if (request === undefined) {
					return { status: "unavailable" } as const
				}
				const access = yield* active(scope, request.url)
				if (access !== "active") {
					return { status: access } as const
				}
				const response = yield* send(scope, request, callId, [200, 201, 204, 404])
				if (response === null) {
					return { status: "unavailable" } as const
				}
				const after = yield* active(scope, request.url)
				if (after !== "active") {
					yield* Effect.promise(
						() => response.body?.cancel().catch(() => undefined) ?? Promise.resolve(),
					)
					return { status: after } as const
				}
				if (response.status === 404) {
					yield* Effect.promise(
						() => response.body?.cancel().catch(() => undefined) ?? Promise.resolve(),
					)
					return { status: "absent" } as const
				}
				if (action === "remove" && response.status === 204) {
					return { status: "removed" } as const
				}
				const receipt = yield* Effect.promise(() =>
					readChannelResourceSubscription(
						source,
						response,
						input,
						action === "create" ? undefined : operation.id,
					),
				)
				return action !== "remove" && receipt !== null
					? ({ status: "registered", receipt } as const)
					: ({ status: "unavailable" } as const)
			}),
			discover: Effect.fnUntraced(function* (
				scope: BoundScope,
				source: CatalogChannelSource,
				input: ChannelResourceSubscriptionInput,
				callId: string,
			) {
				const visited = new Set<string>()
				let next: string | undefined
				let match: { readonly id: string; readonly expiresAt: string } | null = null
				for (let page = 0; page < 8; page += 1) {
					const prepared = channelResourceSubscriptionListRequest(source, input, next)
					if (prepared === null || visited.has(prepared.request.url)) {
						return { status: "unavailable" } as const
					}
					const { request } = prepared
					visited.add(request.url)
					const access = yield* active(scope, request.url)
					if (access !== "active") {
						return { status: access } as const
					}
					const response = yield* send(scope, request, `${callId}:${page}`, [200], 128 * 1024)
					if (response === null) {
						return { status: "unavailable" } as const
					}
					const list = yield* Effect.promise(() =>
						readChannelResourceSubscriptionPage(source, response, input),
					)
					const after = yield* active(scope, request.url)
					if (after !== "active") {
						return { status: after } as const
					}
					if (list === null || (match !== null && list.match !== null)) {
						return { status: "unavailable" } as const
					}
					match ??= list.match
					if (list.next === null) {
						return match === null
							? ({ status: "absent" } as const)
							: ({ status: "registered", receipt: match } as const)
					}
					next = list.next
				}
				return { status: "unavailable" } as const
			}),
			read: Effect.fnUntraced(function* (
				scope: BoundScope,
				source: CatalogChannelSource,
				id: string,
				options: {
					readonly inputs: Readonly<Record<string, string>>
					readonly sender: string
					readonly nowMs: number
					readonly maxAgeMs: number
				},
				callId: string,
			) {
				const lookup = channelResourceMessageRequest(source, options.inputs, id)
				if (lookup === null) {
					return { status: "ok", message: null } as const
				}
				const { request } = lookup
				const access = yield* active(scope, request.url)
				if (access !== "active") {
					return { status: access } as const
				}
				const response = yield* send(scope, request, callId, [200, 404])
				if (response === null) {
					return { status: "unavailable" } as const
				}
				const message = yield* Effect.promise(() =>
					readChannelResourceMessage(source, response, lookup, options.inputs, {
						...options,
						ignoreSender: options.sender,
					}),
				)
				const after = yield* active(scope, request.url)
				return after === "active"
					? ({ status: "ok", message } as const)
					: ({ status: after } as const)
			}),
			reply: Effect.fnUntraced(function* (
				scope: BoundScope,
				source: CatalogChannelSource,
				parent: string,
				binding: {
					readonly inputs: Readonly<Record<string, string>>
					readonly sender: string
					readonly tenant: string
				},
				text: string,
				callId: string,
			) {
				const lookup = channelResourceMessageRequest(source, binding.inputs, parent)
				const prepared =
					lookup === null ? null : channelResourceReplyRequest(source, lookup, binding.inputs, text)
				if (prepared === null) {
					return REFUSED
				}
				const access = yield* active(scope, prepared.request.url)
				if (access !== "active") {
					return withoutAccess(access)
				}
				const identity = yield* resourceIdentity(
					scope,
					source,
					`${callId}:identity`,
					scope.authorization,
				)
				if (identity?.identity !== binding.sender) {
					return REFUSED
				}
				const answer = yield* exchange(scope, prepared.request, callId, [200, 201])
				if (!("response" in answer)) {
					return answer
				}
				const { response } = answer
				const id = yield* Effect.promise(() =>
					readChannelResourceReply(source, response, { ...binding, parent }),
				)
				return id !== null && (yield* active(scope, prepared.request.url)) === "active"
					? SENT
					: REFUSED
			}),
		},
		checkForm: Effect.fnUntraced(function* (
			scope: Scope,
			source: CatalogChannelSource,
			address: FormRecipient,
			callId: string,
		) {
			const read = formMessageInstallationRequest(source, address)
			// Only the reply's address is used; it needs any sender other than the receiving number.
			const reply = formMessageReplyRequest(
				source,
				address,
				address.recipient === "+10000000000" ? "+10000000001" : "+10000000000",
				"Check credential scope",
			)
			if (read === null || reply === null) {
				return null
			}
			const current = yield* revision(scope, read.url)
			if (current.state !== "held") {
				return null
			}
			const bound = { ...scope, authorization: current.authorization }
			if ((yield* active(bound, reply.url)) !== "active") {
				return null
			}
			const receipt = yield* send(bound, read, callId)
			if (
				receipt === null ||
				!(yield* Effect.promise(() => readFormMessageInstallation(source, receipt, address)))
			) {
				return null
			}
			return (yield* active(bound, read.url)) === "active"
				? { identity: address.account, authorization: current.authorization }
				: null
		}),
		readForm: Effect.fnUntraced(function* (
			scope: BoundScope,
			source: CatalogChannelSource,
			prepared: FormReadRequest,
			options: FormRecipient & { readonly nowMs: number; readonly maxAgeMs: number },
			callId: string,
		) {
			const access = yield* active(scope, prepared.request.url)
			if (access !== "active") {
				return { status: access } as const
			}
			const response = yield* send(scope, prepared.request, callId, [200, 404])
			if (response === null) {
				return { status: "unavailable" } as const
			}
			const message = yield* Effect.promise(() =>
				readFormMessageLookup(source, response, prepared, options),
			)
			const after = yield* active(scope, prepared.request.url)
			return after === "active"
				? ({ status: "ok", message } as const)
				: ({ status: after } as const)
		}),
		replyForm: Effect.fnUntraced(function* (
			scope: BoundScope,
			source: CatalogChannelSource,
			address: FormRecipient,
			sender: string,
			text: string,
			callId: string,
		) {
			const prepared = formMessageReplyRequest(source, address, sender, text)
			if (prepared === null) {
				return REFUSED
			}
			const access = yield* active(scope, prepared.url)
			if (access !== "active") {
				return withoutAccess(access)
			}
			const answer = yield* exchange(scope, prepared, callId, [200, 201])
			if (!("response" in answer)) {
				return answer
			}
			const receipt = answer.response
			return (yield* Effect.promise(() => readFormMessageReply(source, receipt, address, sender)))
				? SENT
				: REFUSED
		}),
		checkShared: Effect.fnUntraced(function* (
			scope: Scope,
			source: CatalogChannelSource,
			target: { readonly identity: string; readonly space: string },
			callId: string,
		) {
			const current = yield* revision(scope)
			if (current.state !== "held") {
				return null
			}
			const bound = { ...scope, authorization: current.authorization }
			const address = { route: target.identity, space: target.space, thread: null }
			const receipt = yield* sharedReceipt(bound, source, address, `${callId}:conversation`)
			if (receipt === null) {
				return null
			}
			const prepared = yield* Effect.try({
				try: () =>
					channelReplyRequest(source, address, "Check credential scope", receipt, {
						idempotencyKey: callId,
					}).request,
				catch: () => "invalid_reply" as const,
			}).pipe(Effect.option)
			return Option.isSome(prepared) &&
				(yield* active(bound, prepared.value.url, replyHeader(prepared.value, callId))) === "active"
				? { identity: receipt.botUser, authorization: bound.authorization }
				: null
		}),
		check: Effect.fnUntraced(function* (scope: Scope, source: string, callId: string) {
			const prepared = channelCredentialCheckRequest(source)
			if (prepared === null) {
				return null
			}
			const current = yield* revision(scope)
			if (current.state !== "held") {
				return null
			}
			const { authorization } = current
			const response = yield* send({ ...scope, authorization }, prepared.request, callId)
			if (response === null) {
				return null
			}
			const installation = yield* Effect.promise(() => readChannelCredentialCheck(source, response))
			if (installation === null || (yield* active({ ...scope, authorization })) !== "active") {
				return null
			}
			return { installation, authorization }
		}),
		/** Reads the installation the credential answers for; when one is named, it must be that one. */
		checkPrivate: Effect.fnUntraced(function* (
			scope: Scope,
			source: string,
			installation: string | undefined,
			callId: string,
		) {
			// The library plans the identity read beside a conversation read this check does not send,
			// so an unnamed installation plans it with a placeholder conversation.
			const requests = channelPrivateConversationChecks(source, installation ?? "0")
			const signed =
				requests === null && installation !== undefined
					? channelSignedConversationCheck(source, installation, installation)
					: null
			const identityRequest = requests?.identity ?? signed?.identity
			if (identityRequest === undefined) {
				return null
			}
			let replyRequest: Request | undefined
			if (signed !== null && installation !== undefined) {
				const prepared = yield* Effect.try({
					try: () =>
						channelReplyRequest(
							source,
							{ route: installation, space: installation, thread: null },
							"Check credential scope",
							undefined,
							{ idempotencyKey: callId },
						).request,
					catch: () => "invalid_reply" as const,
				}).pipe(Effect.option)
				if (Option.isNone(prepared)) {
					return null
				}
				replyRequest = prepared.value
			}
			const destination = replyRequest?.url
			const reservedHeader =
				replyRequest === undefined ? undefined : replyHeader(replyRequest, callId)
			const current = yield* revision(scope, destination, reservedHeader)
			if (current.state !== "held") {
				return null
			}
			const bound = { ...scope, authorization: current.authorization }
			const identityResponse = yield* send(bound, identityRequest, `${callId}:identity`)
			if (identityResponse === null) {
				return null
			}
			const identity = yield* Effect.promise(() =>
				signed === null
					? readChannelPrivateIdentity(source, identityResponse)
					: readChannelSignedConversationIdentity(source, identityResponse),
			)
			return identity !== null &&
				(installation === undefined || identity === installation) &&
				(yield* active(bound, destination, reservedHeader)) === "active"
				? { identity, authorization: bound.authorization }
				: null
		}),
		tokenSigner: (scope: Scope, destination: string) =>
			Effect.map(transport.sendRule(scope.workspaceId, scope.credential, destination), (send) =>
				send?.type === "jwt_bearer" && send.token_url === undefined
					? ({ type: "jwt_bearer" } as const)
					: send?.type === "basic" &&
						  send.password === TOKEN_PLACEHOLDER &&
						  !send.username.includes(TOKEN_PLACEHOLDER)
						? ({ type: "client_secret", clientId: send.username } as const)
						: null,
			),
		call: Effect.fnUntraced(function* (
			scope: Scope,
			request: Request,
			callId: string,
			expected?: string,
			responseLimit?: number,
		) {
			const current = yield* revision(scope, request.url)
			if (
				current.state !== "held" ||
				(expected !== undefined && current.authorization !== expected)
			) {
				return null
			}
			const response = yield* send(
				{ ...scope, authorization: current.authorization },
				request,
				callId,
				[200],
				responseLimit,
			)
			return response === null ? null : { authorization: current.authorization, response }
		}),
		post: Effect.fnUntraced(function* (
			scope: BoundScope,
			request: Request,
			callId: string,
		): Effect.fn.Return<ChannelSendOutcome> {
			const access = yield* active(scope, request.url)
			if (access !== "active") {
				return withoutAccess(access)
			}
			const answer = yield* exchange(scope, request, callId)
			if (!("response" in answer)) {
				return answer
			}
			yield* Effect.promise(
				() => answer.response.body?.cancel().catch(() => undefined) ?? Promise.resolve(),
			)
			return SENT
		}),
		checkCustom: Effect.fnUntraced(function* (
			scope: Scope,
			identity: string,
			destination: string,
			keyed: boolean,
		) {
			const current = yield* revision(
				scope,
				destination,
				keyed ? CHANNEL_REPLY_IDEMPOTENCY_HEADER : undefined,
			)
			return current.state === "held" ? { identity, authorization: current.authorization } : null
		}),
		active,
		file: Effect.fnUntraced(function* (
			scope: BoundScope,
			source: ChannelImageSource,
			file: ChannelFileRequest,
			callId: string,
		) {
			const access = yield* active(scope)
			if (access !== "active") {
				return { status: access === "unavailable" ? "retry" : "refused" } as const
			}
			return yield* transport
				.file(scope.credential, scope.authorization, source, file, callId)
				.pipe(Effect.orElseSucceed(() => ({ status: "retry" as const })))
		}),
		typing: Effect.fnUntraced(function* (
			scope: BoundScope,
			source: CatalogChannelSource,
			address: ChannelAddress,
			message: string | undefined,
			callId: string,
		) {
			const prepared = yield* Effect.try({
				try: () =>
					channelTypingRequest(source, address, message === undefined ? undefined : { message }),
				catch: () => "invalid_address" as const,
			}).pipe(Effect.orElseSucceed(() => null))
			if (prepared === null) {
				return false
			}
			const response = yield* send(scope, prepared.request, callId)
			return response !== null && (yield* Effect.promise(() => readChannelTyping(source, response)))
		}),
		reply: Effect.fnUntraced(function* (
			scope: BoundScope,
			source: CatalogChannelSource,
			address: ChannelAddress,
			content: string | ChannelActionMessage,
			callId: string,
			expectedAuthor?: string,
			signature?: {
				readonly secret: string
				readonly id: string
				readonly timestampSeconds: number
			},
			idempotencyKey?: string,
		): Effect.fn.Return<ChannelSendOutcome> {
			const shared =
				expectedAuthor === undefined
					? null
					: yield* sharedReceipt(scope, source, address, `${callId}:conversation`)
			if (expectedAuthor !== undefined && shared?.botUser !== expectedAuthor) {
				return REFUSED
			}
			const keyed = idempotencyKey === undefined ? {} : { idempotencyKey }
			const prepared = yield* Effect.try({
				try: () =>
					typeof content === "string"
						? channelReplyRequest(source, address, content, shared ?? undefined, keyed)
						: channelActionRequest(source, address, content, shared ?? undefined, keyed),
				catch: () => "invalid_reply" as const,
			}).pipe(Effect.option)
			if (Option.isNone(prepared)) {
				return REFUSED
			}
			if (
				typeof source === "string" &&
				catalogChannel(source)?.surface.signed_conversation?.request !== undefined
			) {
				const checked =
					address.route === undefined || address.thread !== null
						? null
						: channelSignedConversationCheck(source, address.route, address.space)
				if (checked === null) {
					return REFUSED
				}
				const access = yield* active(scope, prepared.value.request.url)
				if (access !== "active") {
					return withoutAccess(access)
				}
				const receipt = yield* send(scope, checked.identity, `${callId}:conversation`)
				if (
					receipt === null ||
					(yield* Effect.promise(() => readChannelSignedConversationIdentity(source, receipt))) !==
						address.space
				) {
					return REFUSED
				}
			}
			const reservedHeader = replyHeader(prepared.value.request, idempotencyKey)
			if (shared !== null || reservedHeader !== undefined) {
				const access = yield* active(scope, prepared.value.request.url, reservedHeader)
				if (access !== "active") {
					return withoutAccess(access)
				}
			}
			let request = prepared.value.request
			if (signature !== undefined) {
				const payload = yield* Effect.promise(() => request.clone().text())
				const headers = new Headers(request.headers)
				headers.set(STANDARD_WEBHOOK_HEADERS.id, signature.id)
				headers.set(STANDARD_WEBHOOK_HEADERS.timestamp, String(signature.timestampSeconds))
				headers.set(
					STANDARD_WEBHOOK_HEADERS.signature,
					yield* signStandardWebhook({
						secrets: [signature.secret],
						webhookId: signature.id,
						timestampSeconds: signature.timestampSeconds,
						payload,
					}),
				)
				request = new Request(request, { headers })
			}
			const answer = yield* exchange(scope, request, callId, [200, 201, 202])
			if (!("response" in answer)) {
				return answer
			}
			const refused = answer.response.clone()
			const read = yield* Effect.promise(() =>
				typeof content === "string"
					? readChannelReply(source, answer.response)
					: readChannelAction(source, answer.response),
			)
			if (!read.ok) {
				return refusalOf(source, yield* Effect.promise(() => refused.text()))
			}
			return read.id === null ? SENT : { ...SENT, messageId: read.id }
		}),
		/** Replaces a message's buttons with text; null where the vendor cannot edit a message. */
		update: Effect.fnUntraced(function* (
			scope: BoundScope,
			source: CatalogChannelSource,
			address: ChannelAddress,
			messageId: string,
			text: string,
			callId: string,
		): Effect.fn.Return<ChannelSendOutcome | null> {
			const prepared = yield* Effect.try({
				try: () => channelActionUpdateRequest(source, address, messageId, text),
				catch: () => "invalid_update" as const,
			}).pipe(Effect.option)
			if (Option.isNone(prepared)) {
				return REFUSED
			}
			if (prepared.value === null) {
				return null
			}
			const answer = yield* exchange(scope, prepared.value.request, callId, [200, 201, 202, 204])
			if (!("response" in answer)) {
				return answer
			}
			return (yield* Effect.promise(() => readChannelActionUpdate(source, answer.response)))
				? SENT
				: REFUSED
		}),
	}
}

export class InboundChannelVault extends Context.Service<
	InboundChannelVault,
	ReturnType<typeof makeInboundChannelVault>
>()("@checkfu/api/Incoming/InboundChannelVault") {}

export const InboundChannelVaultLive = Layer.effect(
	InboundChannelVault,
	Effect.gen(function* () {
		const host = yield* Cloudflare.Workers.bindWorker(SessionHostWorker)
		const read = yield* makeWorkspaceCredentialReader
		return makeInboundChannelVault({
			hasCredential: (workspaceId, { vault_id, credential_id }, destination, options) =>
				Effect.map(read(workspaceId, credential_id, vault_id), (credential) => {
					if (credential === null) {
						return false
					}
					if (destination === undefined) {
						return true
					}
					const auth = Option.getOrNull(decodeCredentialAuth(credential.auth))
					if (auth === null || (options?.requirePrefix && auth.scope.match !== "prefix")) {
						return false
					}
					const reservedHeader = options?.reservedHeader
					const binding = credentialBinding(auth)
					return (
						(reservedHeader === undefined ||
							binding.send.type !== "header" ||
							binding.send.name.toLowerCase() !== reservedHeader) &&
						matchesBinding(binding, destination)
					)
				}),
			sendRule: (workspaceId, { vault_id, credential_id }, destination) =>
				Effect.map(read(workspaceId, credential_id, vault_id), (credential) => {
					const auth =
						credential === null ? null : Option.getOrNull(decodeCredentialAuth(credential.auth))
					return auth !== null && matchesBinding(credentialBinding(auth), destination)
						? auth.send
						: null
				}),
			authorization: ({ vault_id, credential_id }) =>
				harnessCall(Effect.suspend(() => host.toolAuthorization(vault_id, credential_id))),
			send: ({ vault_id, credential_id }, request, callId, revision, responseLimit = 16 * 1024) =>
				harnessCall(
					Effect.suspend(() =>
						host.apiCall(vault_id, credential_id, request, callId, revision, responseLimit),
					),
				),
			file: ({ vault_id, credential_id }, revision, source, file, callId) =>
				harnessCall(
					Effect.suspend(() =>
						host.downloadChannelFile(vault_id, callId, credential_id, revision, source, file),
					),
				),
		})
	}),
)
