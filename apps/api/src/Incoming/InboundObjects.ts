import {
	automationRunId,
	automationRunPosition,
	AutomationDelivery,
	automationWaitDeadline,
	GitHubTriggerEvent,
	GitHubTriggerNumber,
	GitHubTriggerRepository,
	LinearIssueEvent,
	LinearIssueId,
	NotionPageEvent,
	NotionPageId,
	sessionIdOfNextRun,
} from "@checkfu/domain/Automation"
import type { IncomingAutomationEvent } from "@checkfu/domain/Automation"
import { SessionId } from "@checkfu/domain/Session"
import {
	discordInteractionResponses,
	discordPrivateResponse,
	discordReplyRequest,
	receiveDiscordInteraction,
} from "@checkfu/integrations/channels"
import { manualWebhookSetup } from "@checkfu/integrations/webhook-setup"
import {
	activationChallengeHeaders,
	answerActivationChallenge,
	answerActivationGetChallenge,
	subscriptionEvent,
	subscriptionSetup,
} from "@checkfu/integrations/subscriptions"
import {
	isWebhookEndpointSecret,
	verifyWebhook,
	verifyWebhookPoll,
	webhookHandshake,
	webhookHeaders,
	webhookPoll,
	webhookPollCatchUpSeconds,
	webhookPollEvent,
	webhooks,
} from "@checkfu/integrations/webhooks"
import { ERROR_CODES } from "@checkfu/sdk/ErrorCodes"
import { isEndpointWebhookSource } from "@checkfu/sdk/InboundSources"
import type {
	NativeWebhookId,
	VerifiedWebhookEvent,
	WebhookDefinition,
} from "@checkfu/integrations/webhooks"
import type {
	InboundBinding,
	InboundBindingInput,
	InboundSetup,
	RegisterInboundSubscriptionBody,
} from "@checkfu/sdk/Api"
import { DEFAULT_WORKSPACE_ID, ResourceMetadata } from "@checkfu/sdk/Schemas"
import type { WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Callback from "alchemy/Callback"
import { RuntimeContext } from "alchemy/RuntimeContext"
import { ObjectHost, ObjectState, reportDefects } from "alchemy/Workers/ObjectHost"
import * as Clock from "effect/Clock"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Effect from "effect/Effect"
import * as Base64 from "effect/encoding/Base64"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import { idempotentCommandId, randomId } from "../Http/HttpHelpers.ts"
import { callPlacedObject } from "../Placement.ts"
import { SessionClient } from "../Session/SessionClient.ts"
import { SessionRunner } from "../Session/SessionRunner.ts"
import { AutomationClient } from "../Workflow/AutomationClient.ts"
import { AutomationRunExecutor } from "../Workflow/AutomationRunExecutorService.ts"
import { catalogWebhookSetupOptions, catalogWebhookTiming } from "./CatalogWebhookPolicy.ts"
import { customWebhook } from "./CustomWebhook.ts"
import { discordReplyText } from "./DiscordReply.ts"
import { DiscordNetwork, Inbound, MAX_INBOUND_BYTES } from "./Inbound.ts"
import type {
	InboundBindingRecord,
	InboundBindingRecordPage,
	InboundMetadataPatch,
	InboundRegistrationResult,
	InboundReply,
	InboundRevocation,
} from "./Inbound.ts"
import { InboundSecrets } from "./InboundSecrets.ts"
import { InboundSubscription, newInboundWebhookSecret } from "./InboundSubscription.ts"

type NativeWebhookSource = Extract<InboundBinding["type"], NativeWebhookId>
const webhookDefinitions: Readonly<Record<string, WebhookDefinition>> = webhooks
const subscriptionCapabilities = {
	acknowledgeProvisioning: true,
	confirmActivation: true,
	retrieveSecret: true,
	deactivateBeforeRemoval: true,
	verifyActivationGet: true,
} as const

const objectId = "bindings"
const bindingPrefix = "binding:"
const bindingKey = (id: string) => bindingPrefix + id
const routeKey = (id: string) => `route:${id}`
const revokedKey = (id: string) => `revoked:${id}`
const REGISTRATION_WINDOW_MS = 70_000
const MAX_RENEWAL_LEAD_MS = 24 * 60 * 60 * 1000
const NOTIFICATION_RETRY_MS = 30_000
const NOTIFICATION_PAGE_INTERVAL_MS = 1000
const cleanupKey = (id: string) => `subscription-cleanup:${id}`
const retiredActivationKey = (id: string) => `subscription-activation-revoked:${id}`
const notificationKey = (id: string) => `subscription-poll:${id}`
const jobKey = (id: string) => `discord:${id}`
const deliveryKey = (commandId: string) => `delivery:${commandId}`
const response = (status: number, body: Schema.JsonObject): InboundReply => ({ status, body })
const missing = response(404, { error: "Inbound endpoint not found." })
const registrationPending = response(503, { error: "Registration is pending." })
const unauthorized = response(401, { error: "Invalid or expired signature." })
const decodeBody = new TextDecoder("utf-8", { fatal: true })
const encodeBody = new TextEncoder()
const isAutomationDelivery = Schema.is(AutomationDelivery)
const isResourceMetadata = Schema.is(ResourceMetadata)
const isLinearIssueEvent = Schema.is(LinearIssueEvent)
const uuid = Schema.isPattern(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu)
const readLinearIssue = Schema.decodeUnknownOption(
	Schema.Struct({ data: Schema.Struct({ id: LinearIssueId.check(uuid) }) }),
)
const isGitHubTriggerEvent = Schema.is(GitHubTriggerEvent)
const gitHubRepository = GitHubTriggerRepository.check(
	Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/(?!\.{1,2}$)[A-Za-z0-9_.-]{1,100}$/u),
)
const readGitHubObject = Schema.decodeUnknownOption(
	Schema.Struct({
		repository: Schema.Struct({ full_name: gitHubRepository }),
		issue: Schema.optionalKey(Schema.Struct({ number: GitHubTriggerNumber })),
		number: Schema.optionalKey(GitHubTriggerNumber),
	}),
)
const isNotionPageEvent = Schema.is(NotionPageEvent)
const readNotionPage = Schema.decodeUnknownOption(
	Schema.Struct({
		entity: Schema.Struct({ type: Schema.Literal("page"), id: NotionPageId.check(uuid) }),
	}),
)

const incomingContext = (
	source: NativeWebhookSource,
	event: string,
	payload: unknown,
): IncomingAutomationEvent | undefined => {
	if (source === "linear" && isLinearIssueEvent(event)) {
		const issue = readLinearIssue(payload)
		return Option.isSome(issue) ? { source, event, issue_id: issue.value.data.id } : undefined
	}
	if (source === "github" && isGitHubTriggerEvent(event)) {
		const object = readGitHubObject(payload)
		if (Option.isSome(object)) {
			const { repository, issue, number } = object.value
			const ref = event.startsWith("issues.") ? issue?.number : number
			if (ref !== undefined) {
				return { source, event, repository: repository.full_name, number: ref }
			}
		}
	}
	if (source === "notion" && isNotionPageEvent(event)) {
		const page = readNotionPage(payload)
		return Option.isSome(page) ? { source, event, page_id: page.value.entity.id } : undefined
	}
	return undefined
}
const deliveryOf = (
	source: string,
	event: string | undefined,
	bytes: Uint8Array,
): AutomationDelivery | undefined => {
	try {
		return { source, ...(event === undefined ? {} : { event }), body: decodeBody.decode(bytes) }
	} catch {
		return undefined
	}
}
type StoredTarget =
	| { readonly automation_id: InboundBinding["automation_id"] }
	| { readonly deployment_id: InboundBinding["automation_id"] }

const targetAutomationId = (target: StoredTarget): InboundBinding["automation_id"] =>
	"automation_id" in target ? target.automation_id : target.deployment_id

type EventRoute = StoredTarget & {
	readonly event: string
}

type RegistrationReceipt = {
	readonly id: string
	readonly expiresAt: string | null
	readonly receiverUrl: string
}

type StagedActivation = RegistrationReceipt & { readonly authorization: string }

type Registration = {
	readonly config: RegisterInboundSubscriptionBody
	readonly attempt: string
	readonly startedAt: number
	readonly provisioningSeal?: string
} & (
	| { readonly status: "registering" | "uncertain"; readonly activation?: StagedActivation }
	| (RegistrationReceipt & {
			readonly status: "registered"
			readonly authorization?: string
			readonly renewal?: "started" | "uncertain"
	  })
)

const isPendingRegistration = (registration: Registration | undefined, now: number): boolean =>
	registration?.status === "registering" && now < registration.startedAt + REGISTRATION_WINDOW_MS

type RetiredActivation = {
	readonly source: string
	readonly owner: WorkspaceId
	readonly config: RegisterInboundSubscriptionBody
	readonly activation: StagedActivation
	readonly notBefore: number
}

type SubscriptionRenewalJob = {
	readonly id: string
	readonly attempt: string
	readonly expiresAt: string
}
type NotificationJob = { readonly id: string; readonly attempt: string }
type NotificationState = {
	readonly attempt: string
	readonly wake: number
	readonly cursor: string | null
	readonly notBefore: number
	readonly catchUpUntil?: number
}

interface NativeBinding {
	readonly type: NativeWebhookSource
	readonly account: string | null
	readonly sealed: string | null
	readonly pendingUntil: number | null
	readonly registration?: Registration
}

// Older endpoint-specific bindings stored a sentinel for an absent account.
const boundAccount = (binding: NativeBinding): string | null =>
	isEndpointWebhookSource(binding.type) && binding.account === "endpoint" ? null : binding.account

interface Stamps {
	readonly workspace_id?: WorkspaceId
	readonly metadata?: InboundBinding["metadata"]
	readonly created_at?: number
	readonly updated_at?: number
}

const bindingWorkspaceOf = (binding: Stamps): WorkspaceId =>
	binding.workspace_id ?? DEFAULT_WORKSPACE_ID

const matchesWorkspace = (binding: Stamps, workspaceId?: WorkspaceId): boolean =>
	workspaceId === undefined || bindingWorkspaceOf(binding) === workspaceId

interface CatalogBinding {
	readonly type: "catalog_webhook"
	readonly catalog_source: string
	readonly account: string | null
	readonly sealed: string | null
	readonly registration?: Registration
}

type CustomWebhookBinding = StoredTarget & {
	readonly type: "custom_webhook"
	readonly verification_kind?: "shared_token"
	readonly options: Readonly<Record<string, string>>
	readonly event?: string
	readonly sealed: string | null
}

const webhookSource = (binding: CatalogBinding | NativeBinding): string =>
	binding.type === "catalog_webhook" ? binding.catalog_source : binding.type

const inactiveCatalogRegistration = (binding: CatalogBinding, now: number): InboundReply | null => {
	const { registration } = binding
	if (registration === undefined || registration.status === "registered") {
		return null
	}
	const setup = subscriptionSetup(binding.catalog_source, subscriptionCapabilities)
	if (setup?.canActivate !== true && setup?.secret !== "held") {
		return null
	}
	return isPendingRegistration(registration, now) ? registrationPending : unauthorized
}

const catalogSecretAccepted = (source: string, secret: string): boolean => {
	const definition = webhookDefinitions[source]
	return (
		definition !== undefined &&
		/^[!-~]{16,512}$/u.test(secret) &&
		(definition.secretPrefixes === undefined || isWebhookEndpointSecret(source, secret))
	)
}

type Binding = Stamps &
	(
		| ({ readonly type: "webhook" } & StoredTarget &
				({ readonly secret: string } | { readonly sealed: string }))
		| (Omit<Extract<InboundBindingInput, { type: "discord" }>, "automation_id" | "metadata"> &
				StoredTarget)
		| CatalogBinding
		| CustomWebhookBinding
		| NativeBinding
		| (NativeBinding & EventRoute)
	)

const AgentMessagePayloadSchema = Schema.Struct({
	content: Schema.Array(Schema.Struct({ text: Schema.String })),
	truncated: Schema.optionalKey(Schema.Boolean),
})
const decodeAgentMessagePayload = Schema.decodeUnknownOption(
	Schema.fromJsonString(AgentMessagePayloadSchema),
)

const SessionStatusIdlePayloadSchema = Schema.Struct({
	stop_reason: Schema.optionalKey(Schema.Struct({ type: Schema.String })),
})
const decodeSessionStatusIdlePayload = Schema.decodeUnknownOption(
	Schema.fromJsonString(SessionStatusIdlePayloadSchema),
)

const RunOutputsStringSchema = Schema.fromJsonString(Schema.String)
const RunOutputsObjectSchema = Schema.fromJsonString(
	Schema.Struct({
		result: Schema.optionalKey(Schema.NullOr(Schema.String)),
		skipped: Schema.optionalKey(Schema.Boolean),
	}),
)
const decodeRunOutputsString = Schema.decodeUnknownOption(RunOutputsStringSchema)
const decodeRunOutputsObject = Schema.decodeUnknownOption(RunOutputsObjectSchema)

interface ParsedRunOutputs {
	readonly skipped: boolean
	readonly result: string | null
}

const readRunOutputs = (raw: string): ParsedRunOutputs => {
	const asString = decodeRunOutputsString(raw)
	if (Option.isSome(asString)) {
		return { skipped: false, result: asString.value }
	}
	const asObj = decodeRunOutputsObject(raw)
	if (Option.isSome(asObj)) {
		return {
			skipped: asObj.value.skipped === true,
			result: asObj.value.result ?? null,
		}
	}
	return { skipped: false, result: null }
}

const ApprovalWaitSchema = Schema.Struct({
	kind: Schema.String,
	node: Schema.String,
	visit: Schema.optionalKey(Schema.Finite),
	message: Schema.optionalKey(Schema.NullOr(Schema.String)),
	deadline: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
	deadline_at: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
})

const RunPositionSchema = Schema.Struct({
	wait: Schema.optionalKey(Schema.NullOr(ApprovalWaitSchema)),
	active_wait: Schema.optionalKey(Schema.NullOr(ApprovalWaitSchema)),
	stop: Schema.optionalKey(Schema.Unknown),
	resolution: Schema.optionalKey(Schema.NullOr(Schema.Unknown)),
	execution_deadline: Schema.optionalKey(Schema.Finite),
	cancellation_requested: Schema.optionalKey(Schema.Boolean),
})
const decodeRunPosition = Schema.decodeUnknownOption(Schema.fromJsonString(RunPositionSchema))

type RunRef = {
	readonly number: number
	readonly runId?: string
	readonly session: SessionId
}

type Job =
	| ({
			readonly type: "pending"
			readonly binding: string
			readonly receivedAt: number
			readonly until: number
			readonly run: RunRef | null
			readonly delivery?: AutomationDelivery
			readonly lastApproval?: string
	  } & ({ readonly token: string } | { readonly sealedToken: string }))
	| { readonly type: "done"; readonly until: number }

const REPLY_WINDOW_MS = 14 * 60 * 1000
const SETUP_WINDOW_MS = 30 * 60 * 1000

const inboundObject = Effect.gen(function* () {
	const automations = yield* AutomationClient
	const executor = yield* AutomationRunExecutor
	const sessionClient = yield* SessionClient
	const sessionRunner = yield* SessionRunner
	const digest = yield* Digest.Digest
	const network = yield* DiscordNetwork
	const secrets = yield* InboundSecrets
	const subscription = yield* InboundSubscription
	const random = yield* SecureRandom.SecureRandom

	const result = Effect.fnUntraced(function* (
		binding: Extract<Binding, { type: "discord" }>,
		run: RunRef,
	) {
		const runId = run.runId ?? automationRunId(targetAutomationId(binding), run.number)
		const runMeta = yield* automations.forRun(runId).getRun()
		if (runMeta !== null) {
			if (runMeta.status === "failed") {
				return "Checkfu could not start the automation."
			}
			if (runMeta.status === "cancelled") {
				return "The automation was cancelled."
			}
			if (runMeta.status === "completed") {
				const parsed = readRunOutputs(runMeta.outputsJson)
				if (parsed.skipped) {
					return "The automation did not start for this request."
				}
				return parsed.result || "The automation completed."
			}
		}
		const latest = yield* sessionRunner.getSession(run.session, bindingWorkspaceOf(binding))
		if (latest === null) {
			return null
		}
		const sessionStub = sessionClient.forSession(run.session)
		let afterSeq = 0
		let lastMessage: {
			readonly content: ReadonlyArray<{ readonly text: string }>
			readonly truncated: boolean
		} | null = null
		let idleStopType: string | null = null
		for (;;) {
			const page = yield* sessionStub.listEvents({ afterSeq, limit: 200 })
			for (const event of page.data) {
				if (event.type === "agent.message") {
					const decoded = decodeAgentMessagePayload(event.payloadJson)
					if (Option.isSome(decoded)) {
						lastMessage = {
							content: decoded.value.content,
							truncated: decoded.value.truncated === true,
						}
					}
				} else if (event.type === "session.status_idle" && event.turn === 1) {
					const decoded = decodeSessionStatusIdlePayload(event.payloadJson)
					idleStopType = Option.isSome(decoded) ? (decoded.value.stop_reason?.type ?? "") : ""
					break
				}
			}
			if (idleStopType !== null || !page.hasMore || page.nextAfterSeq === null) {
				break
			}
			afterSeq = page.nextAfterSeq
		}
		if (idleStopType === null) {
			return latest.status === "terminated" ? "The Checkfu session ended without a reply." : null
		}
		if (idleStopType === "requires_action") {
			return "The Checkfu run needs action. Open its session in Checkfu to continue."
		}
		return lastMessage !== null
			? discordReplyText(lastMessage.content, lastMessage.truncated)
			: discordReplyText([])
	})

	const pendingApproval = Effect.fnUntraced(function* (
		binding: Extract<Binding, { type: "discord" }>,
		run: RunRef,
	) {
		const runId = run.runId ?? automationRunId(targetAutomationId(binding), run.number)
		const runStub = automations.forRun(runId)
		const [runMeta, details] = yield* Effect.all([runStub.getRun(), runStub.getDetails()])
		if (runMeta === null || runMeta.status !== "waiting" || details.cancel_requested) {
			return null
		}
		const fromPosition = decodeRunPosition(details.position_json)
		const fromProgress = decodeRunPosition(details.progress_json)
		const state =
			Option.isSome(fromPosition) &&
			(fromPosition.value.active_wait !== undefined || fromPosition.value.wait !== undefined)
				? fromPosition.value
				: Option.isSome(fromProgress)
					? fromProgress.value
					: null
		const wait = state?.active_wait ?? state?.wait
		if (
			state === null ||
			wait === undefined ||
			wait === null ||
			wait.kind !== "approval" ||
			state.stop !== undefined ||
			state.cancellation_requested === true ||
			(state.resolution !== undefined && state.resolution !== null)
		) {
			return null
		}
		const deadline = wait.deadline ?? wait.deadline_at
		if (
			deadline !== undefined &&
			deadline !== null &&
			automationWaitDeadline(deadline, state.execution_deadline) <= (yield* Clock.currentTimeMillis)
		) {
			return null
		}
		const message = wait.message ?? `Approve the action in ${wait.node}.`
		return {
			key: `${wait.node}/${wait.visit ?? 1}`,
			text: `Approval required. Open Workflow approvals in Checkfu.\n\n${message}`,
		}
	})

	return {
		automations,
		executor,
		digest,
		result,
		pendingApproval,
		network,
		secrets,
		subscription,
		random,
	}
}).pipe(
	Effect.map((dependencies) =>
		Effect.gen(function* () {
			const {
				automations,
				executor,
				digest,
				result,
				pendingApproval,
				network,
				secrets,
				subscription,
				random,
			} = dependencies
			const { storage } = yield* ObjectState
			const runtime = yield* RuntimeContext
			const loadBinding = (id: string) => storage.get<Binding | null>(bindingKey(id))
			const loadJob = (id: string) => storage.get<Job>(jobKey(id))
			const loadRoute = (
				id: string,
				binding: CatalogBinding | NativeBinding | (NativeBinding & EventRoute),
			) =>
				Effect.map(
					storage.get<EventRoute>(routeKey(id)),
					(route) => route ?? ("event" in binding ? binding : undefined),
				)

			const start = Effect.fnUntraced(function* (
				id: InboundBinding["automation_id"],
				workspaceId: WorkspaceId,
				bindingId: string,
				deliveryId: string,
				incoming_event?: IncomingAutomationEvent,
				delivery?: AutomationDelivery,
			): Effect.fn.Return<
				| RunRef
				| { readonly limited: true; readonly retry_at: number }
				| { readonly paused: true }
				| null
			> {
				const commandId = yield* idempotentCommandId(digest, "inbound-run", [bindingId, deliveryId])
				const cached = yield* storage.get<RunRef>(deliveryKey(commandId))
				if (cached !== undefined) {
					return cached
				}
				const started = yield* executor.startRun({
					automation_id: id,
					workspace_id: workspaceId,
					trigger_type: "webhook",
					...(incoming_event === undefined ? {} : { trigger_payload: incoming_event }),
					...(delivery === undefined ? {} : { delivery }),
					slot_id: commandId,
				})
				if (
					started.status === "not_found" ||
					started.status === "archived" ||
					started.status === "paused"
				) {
					return null
				}
				if (started.status === "workspace_paused") {
					return { paused: true as const }
				}
				if (started.status === "at_capacity") {
					return { limited: true as const, retry_at: started.retry_at_ms }
				}
				if (started.status === "duplicate") {
					const position = automationRunPosition(started.run_id)
					const runNumber = position?.run ?? 1
					const ref: RunRef = {
						number: runNumber,
						runId: started.run_id,
						session:
							position === undefined
								? SessionId.make(`sess_${started.run_id}`)
								: sessionIdOfNextRun(id, runNumber - 1),
					}
					yield* storage.put(deliveryKey(commandId), ref)
					return ref
				}
				const ref: RunRef = {
					number: started.run_number,
					runId: started.run_id,
					session: sessionIdOfNextRun(id, started.run_number - 1),
				}
				yield* storage.put(deliveryKey(commandId), ref)
				return ref
			})

			const dispatch = Effect.fnUntraced(function* (
				automation: InboundBinding["automation_id"],
				workspaceId: WorkspaceId,
				id: string,
				delivery: string,
				incoming?: IncomingAutomationEvent,
				received?: AutomationDelivery,
			) {
				const run = yield* start(automation, workspaceId, id, delivery, incoming, received)
				if (run !== null && "limited" in run) {
					return {
						...response(429, { error: "This automation reached its firing limit." }),
						retry_at: run.retry_at,
					}
				}
				if (run !== null && "paused" in run) {
					return response(409, { error: ERROR_CODES.workspacePaused })
				}
				return run === null
					? response(404, { error: "Automation not found." })
					: response(200, {
							run_id: run.runId ?? automationRunId(automation, run.number),
							session_id: run.session,
						})
			})

			const dispatchCatalogBatch = Effect.fnUntraced(function* (
				id: string,
				binding: Stamps & CatalogBinding,
				route: EventRoute,
				events: ReadonlyArray<VerifiedWebhookEvent>,
			) {
				const matching: Array<{ id: string; received: AutomationDelivery }> = []
				for (const event of events) {
					if (
						event.id === null ||
						event.event !== route.event ||
						event.account !== binding.account
					) {
						continue
					}
					const received = {
						source: binding.catalog_source,
						event: route.event,
						body: JSON.stringify(event.payload),
					}
					if (
						!isAutomationDelivery(received) ||
						encodeBody.encode(received.body).byteLength > MAX_INBOUND_BYTES
					) {
						return response(413, { error: "Body is too large." })
					}
					matching.push({ id: event.id, received })
				}
				for (const event of matching) {
					const active = yield* loadBinding(id)
					if (active?.type !== "catalog_webhook") {
						return missing
					}
					if (active.sealed !== binding.sealed) {
						return unauthorized
					}
					const result = yield* dispatch(
						targetAutomationId(route),
						bindingWorkspaceOf(binding),
						id,
						event.id,
						undefined,
						event.received,
					)
					if (result.status !== 200) {
						return result
					}
				}
				return response(200, { status: matching.length === 0 ? "ignored" : "accepted" })
			})
			const summarize = Effect.fnUntraced(function* (id: string, binding: Binding) {
				const base = {
					id,
					path: `/v1/incoming/${id}`,
					metadata: binding.metadata ?? {},
					created_at: binding.created_at ?? null,
					updated_at: binding.updated_at ?? null,
				}
				if (binding.type === "webhook" || binding.type === "discord") {
					return { ...base, type: binding.type, automation_id: targetAutomationId(binding) }
				}
				if (binding.type === "custom_webhook") {
					return {
						...base,
						type: "webhook",
						...(binding.verification_kind === "shared_token"
							? { verification_scheme: binding.verification_kind }
							: { verification_kind: "hmac_header" }),
						automation_id: targetAutomationId(binding),
						...(binding.event === undefined ? {} : { event: binding.event }),
						needs_signing_secret: binding.sealed === null,
					} satisfies InboundBindingRecord
				}
				const route = yield* loadRoute(id, binding)
				if (route === undefined) {
					return null
				}
				const registration = binding.registration
				let subscriptionStatus = registration?.status
				if (
					registration?.status === "registering" &&
					(yield* Clock.currentTimeMillis) >= registration.startedAt + REGISTRATION_WINDOW_MS
				) {
					subscriptionStatus = "uncertain"
				}
				if (
					registration?.status === "registered" &&
					(registration.renewal === "uncertain" ||
						(registration.expiresAt !== null &&
							!(Date.parse(registration.expiresAt) > (yield* Clock.currentTimeMillis))))
				) {
					subscriptionStatus = "uncertain"
				}
				if (binding.type === "catalog_webhook") {
					return {
						...base,
						type: "webhook",
						catalog_source: binding.catalog_source,
						...(binding.account === null ? {} : { source_account: binding.account }),
						...(subscriptionStatus === undefined ? {} : { subscription: subscriptionStatus }),
						needs_signing_secret:
							binding.sealed === null && webhookPollEvent(binding.catalog_source) === null,
						automation_id: targetAutomationId(route),
						event: route.event,
					} satisfies InboundBindingRecord
				}
				const account = boundAccount(binding)
				return {
					...base,
					type: binding.type,
					...(account === null ? {} : { source_account: account }),
					...(subscriptionStatus === undefined ? {} : { subscription: subscriptionStatus }),
					...(webhooks[binding.type].setup === "import"
						? { needs_signing_secret: binding.sealed === null }
						: {}),
					automation_id: targetAutomationId(route),
					event: route.event,
				} satisfies InboundBindingRecord
			})
			const read = (id: string, workspaceId?: WorkspaceId) =>
				Effect.gen(function* () {
					const binding = yield* loadBinding(id)
					return binding === undefined ||
						binding === null ||
						!matchesWorkspace(binding, workspaceId)
						? null
						: yield* summarize(id, binding)
				})
			const list = Effect.fnUntraced(function* (cursor?: string, workspaceId?: WorkspaceId) {
				const data: Array<InboundBindingRecord> = []
				let startAfter = cursor === undefined ? undefined : bindingKey(cursor)
				for (;;) {
					const records = yield* storage.list<Binding | null>({
						prefix: bindingPrefix,
						...(startAfter === undefined ? {} : { startAfter }),
						limit: 26,
					})
					for (const [key, binding] of records) {
						startAfter = key
						if (binding === null || !matchesWorkspace(binding, workspaceId)) {
							continue
						}
						const entry = yield* summarize(key.slice(bindingPrefix.length), binding)
						if (entry !== null) {
							data.push(entry)
						}
						if (data.length === 26) {
							return {
								data: data.slice(0, 25),
								next_page: data[24]?.id ?? null,
							} satisfies InboundBindingRecordPage
						}
					}
					if (records.size < 26) {
						return { data, next_page: null } satisfies InboundBindingRecordPage
					}
				}
			})

			const afterAttempt = (id: string, at: number) =>
				Effect.gen(function* () {
					const status = yield* deliver.getStatus(id)
					yield* deliver.schedule(id, { at, payload: id, progress: (status?.progress ?? 0) + 1 })
				})
			const finish = (id: string, until: number) =>
				storage.transaction(
					Effect.gen(function* () {
						yield* storage.put(jobKey(id), { type: "done", until } satisfies Job)
						yield* afterAttempt(id, until)
					}),
				)
			const runJob = Effect.fn(function* (id: string) {
				const job = yield* loadJob(id)
				if (job === undefined) {
					return
				}
				const now = yield* Clock.currentTimeMillis
				if (job.until <= now) {
					yield* storage.delete(jobKey(id))
					return
				}
				if (job.type === "done") {
					yield* afterAttempt(id, job.until)
					return
				}
				const binding = yield* loadBinding(job.binding)
				if (binding?.type !== "discord") {
					yield* finish(id, job.until)
					return
				}
				const started =
					job.run ??
					(yield* start(
						targetAutomationId(binding),
						bindingWorkspaceOf(binding),
						job.binding,
						id,
						undefined,
						job.delivery,
					))
				const run =
					started !== null && ("limited" in started || "paused" in started) ? null : started
				if (job.run === null && run !== null) {
					yield* storage.put(jobKey(id), { ...job, run })
				}
				const final =
					run === null ? "Checkfu could not start the automation." : yield* result(binding, run)
				const approval =
					final === null && run !== null ? yield* pendingApproval(binding, run) : null
				const reply =
					final ?? (approval === null || job.lastApproval === approval.key ? null : approval.text)
				if (reply === null) {
					const checkedAt = yield* Clock.currentTimeMillis
					yield* afterAttempt(id, Math.min(job.until, checkedAt + 3000))
					return
				}
				const token = "token" in job ? job.token : yield* secrets.open(jobKey(id), job.sealedToken)
				if ((yield* loadBinding(job.binding))?.type !== "discord") {
					yield* finish(id, job.until)
					return
				}
				if (job.until <= (yield* Clock.currentTimeMillis)) {
					yield* storage.delete(jobKey(id))
					return
				}
				const sent = yield* Effect.tryPromise({
					try: async (signal) => {
						const request = discordReplyRequest(binding.application_id, token, reply)
						const answer = await network(request, {
							signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
						})
						void answer.body?.cancel().catch(() => undefined)
						const retryAfter = Number(answer.headers.get("retry-after"))
						return {
							status: answer.status,
							retryDelay:
								Number.isFinite(retryAfter) && retryAfter > 0
									? Math.max(1000, Math.ceil(retryAfter * 1000))
									: 30_000,
						}
					},
					catch: () => 503,
				}).pipe(Effect.catch((error) => Effect.succeed({ status: error, retryDelay: 3000 })))
				const settledAt = yield* Clock.currentTimeMillis
				if (
					sent.status === 429 ||
					sent.status >= 500 ||
					(sent.status === 404 && settledAt - job.receivedAt < 10_000)
				) {
					const delay = sent.status === 429 ? sent.retryDelay : 3000
					yield* afterAttempt(id, Math.min(job.until, settledAt + delay))
					return
				}
				if (approval !== null && run !== null) {
					yield* storage.transaction(
						Effect.gen(function* () {
							yield* storage.put(jobKey(id), { ...job, run, lastApproval: approval.key })
							yield* afterAttempt(id, Math.min(job.until, settledAt + 3000))
						}),
					)
					return
				}
				yield* finish(id, job.until)
			})
			const deliver: Callback.Callback<string> = yield* Callback.makeCallback(
				"replyToDiscord",
				(id: string) => Effect.orDie(runJob(id)),
			)

			const expireSetup: Callback.Callback<string> = yield* Callback.makeCallback(
				"expireIncomingSetup",
				(id: string) =>
					Effect.orDie(
						storage.transaction(
							Effect.gen(function* () {
								const binding = yield* loadBinding(id)
								const now = yield* Clock.currentTimeMillis
								if (
									binding?.type === "notion" &&
									binding.pendingUntil !== null &&
									binding.pendingUntil <= now
								) {
									yield* storage.put(bindingKey(id), { ...binding, sealed: null })
								}
							}),
						),
					),
			)

			const scheduleRenewal = ({ id, attempt, expiresAt }: SubscriptionRenewalJob, now: number) => {
				const expiry = Date.parse(expiresAt)
				if (!(expiry > now)) {
					return Effect.void
				}
				const lead = Math.max(1, Math.min(MAX_RENEWAL_LEAD_MS, Math.floor((expiry - now) / 4)))
				return renewal
					.schedule(id, {
						at: Math.max(now, expiry - lead),
						payload: { id, attempt, expiresAt },
						progress: expiry,
					})
					.pipe(Effect.provideService(RuntimeContext, runtime), Effect.orDie)
			}

			const readRenewal = Effect.fnUntraced(function* ({
				id,
				attempt,
				expiresAt,
			}: SubscriptionRenewalJob) {
				const binding = yield* loadBinding(id)
				if (binding === null || binding === undefined || !("registration" in binding)) {
					return null
				}
				const registration = binding.registration
				if (
					registration?.status !== "registered" ||
					registration.attempt !== attempt ||
					registration.expiresAt !== expiresAt ||
					registration.authorization === undefined
				) {
					return null
				}
				return { binding, registration, authorization: registration.authorization }
			})

			const renewal: Callback.Callback<SubscriptionRenewalJob> = yield* Callback.makeCallback(
				"renewInboundSubscription",
				(job: SubscriptionRenewalJob) =>
					Effect.gen(function* () {
						const { id, attempt, expiresAt } = job
						const held = yield* storage.transaction(
							Effect.gen(function* () {
								const current = yield* readRenewal(job)
								if (
									current === null ||
									current.registration.renewal !== undefined ||
									!(Date.parse(expiresAt) > (yield* Clock.currentTimeMillis))
								) {
									return null
								}
								if (subscription === null) {
									return yield* Effect.die(
										new Error("Inbound subscription renewal is unavailable."),
									)
								}
								// Leave a durable claim before sending a renewal whose receipt could be lost.
								yield* storage.put(bindingKey(id), {
									...current.binding,
									registration: { ...current.registration, renewal: "started" as const },
								})
								return current
							}),
						)
						if (held === null || subscription === null) {
							return
						}
						const { binding, registration, authorization } = held
						const result = yield* subscription.operations.renew(
							{
								workspaceId: bindingWorkspaceOf(binding),
								credential: registration.config.credential,
							},
							webhookSource(binding),
							{
								...registration.config,
								id: registration.id,
								expiresAt,
								authorization,
								nowMs: yield* Clock.currentTimeMillis,
							},
							`inbound:${id}:${attempt}:renew:${Date.parse(expiresAt)}`,
							Effect.gen(function* () {
								const latest = yield* readRenewal(job)
								return (
									latest?.registration.renewal === "started" &&
									Date.parse(expiresAt) > (yield* Clock.currentTimeMillis)
								)
							}),
						)
						yield* storage.transaction(
							Effect.gen(function* () {
								const current = yield* readRenewal(job)
								if (current === null || current.registration.renewal !== "started") {
									return
								}
								const { renewal: _claim, ...previous } = current.registration
								if (result.status !== "renewed") {
									yield* storage.put(bindingKey(id), {
										...current.binding,
										registration: { ...previous, renewal: "uncertain" as const },
									})
									return
								}
								const now = yield* Clock.currentTimeMillis
								yield* storage.put(bindingKey(id), {
									...current.binding,
									registration: { ...previous, expiresAt: result.expiresAt },
									updated_at: now,
								})
								yield* scheduleRenewal({ id, attempt, expiresAt: result.expiresAt }, now)
							}),
						)
					}),
			)

			const loadNotification = Effect.fnUntraced(function* ({ id, attempt }: NotificationJob) {
				const binding = yield* loadBinding(id)
				if (binding?.type !== "catalog_webhook" || binding.sealed === null) {
					return null
				}
				const registration = binding.registration
				if (
					registration?.status !== "registered" ||
					registration.attempt !== attempt ||
					registration.authorization === undefined ||
					(registration.expiresAt !== null &&
						!(Date.parse(registration.expiresAt) > (yield* Clock.currentTimeMillis)))
				) {
					return null
				}
				const route = yield* loadRoute(id, binding)
				if (route === undefined || route.event !== webhookPollEvent(binding.catalog_source)) {
					return null
				}
				const target = { id: registration.id, inputs: registration.config.inputs ?? {} }
				const bound = webhookPoll(binding.catalog_source, target)
				return bound === null
					? null
					: {
							binding,
							registration,
							route,
							target,
							bound,
							authorization: registration.authorization,
						}
			})

			const scheduleNotification = (
				job: NotificationJob,
				state: NotificationState,
				at = state.notBefore,
			) =>
				notificationPoll
					.schedule(job.id, { at, payload: job, progress: state.wake })
					.pipe(Effect.provideService(RuntimeContext, runtime), Effect.orDie)

			const notificationPoll: Callback.Callback<NotificationJob> = yield* Callback.makeCallback(
				"drainInboundNotification",
				(job: NotificationJob) =>
					Effect.gen(function* () {
						if (subscription === null) {
							return
						}
						const observed = yield* loadNotification(job)
						const state = yield* storage.get<NotificationState>(notificationKey(job.id))
						if (observed === null || state?.attempt !== job.attempt) {
							return
						}
						const { binding, registration, route, bound, authorization } = observed
						const scope = {
							workspaceId: bindingWorkspaceOf(binding),
							credential: registration.config.credential,
						}
						const stillCurrent = Effect.gen(function* () {
							const latest = yield* loadNotification(job)
							const saved = yield* storage.get<NotificationState>(notificationKey(job.id))
							return (
								latest?.authorization === authorization &&
								saved?.attempt === job.attempt &&
								saved.cursor === state.cursor
							)
						})
						const retry = (at: number) =>
							storage.transaction(
								Effect.gen(function* () {
									if (!(yield* stillCurrent)) {
										return
									}
									const saved = yield* storage.get<NotificationState>(notificationKey(job.id))
									if (saved !== undefined) {
										const next = { ...saved, notBefore: Math.max(saved.notBefore, at) }
										yield* storage.put(notificationKey(job.id), next)
										yield* scheduleNotification(job, next)
									}
								}),
							)
						const page = yield* subscription.operations.readPoll(
							scope,
							{
								source: binding.catalog_source,
								...bound,
								settings: registration.config.settings ?? {},
								cursor: state.cursor,
								nowMs: registration.startedAt,
							},
							`inbound-notification:${job.id}`,
							authorization,
							stillCurrent,
						)
						const retryLater = Effect.gen(function* () {
							yield* retry((yield* Clock.currentTimeMillis) + NOTIFICATION_RETRY_MS)
						})
						if (page === "unavailable" || (page !== null && !page.ok)) {
							yield* retryLater
							return
						}
						if (page === null) {
							return
						}
						for (const item of page.items) {
							const access = yield* subscription.operations.pollAuthorization(scope, authorization)
							if (access === "unavailable") {
								yield* retryLater
								return
							}
							if (access === "denied" || !(yield* stillCurrent)) {
								return
							}
							const received = {
								source: binding.catalog_source,
								event: route.event,
								body: JSON.stringify(item.payload),
							}
							if (!isAutomationDelivery(received)) {
								return
							}
							const reply = yield* dispatch(
								targetAutomationId(route),
								bindingWorkspaceOf(binding),
								job.id,
								`${job.attempt}:${item.id}`,
								undefined,
								received,
							)
							if (reply.status !== 200) {
								if (reply.status === 429) {
									yield* retry(
										reply.retry_at ?? (yield* Clock.currentTimeMillis) + NOTIFICATION_RETRY_MS,
									)
								}
								return
							}
						}
						const access = yield* subscription.operations.pollAuthorization(scope, authorization)
						if (access === "unavailable") {
							yield* retryLater
							return
						}
						if (access === "denied") {
							return
						}
						yield* storage.transaction(
							Effect.gen(function* () {
								if (!(yield* stillCurrent)) {
									return
								}
								const saved = yield* storage.get<NotificationState>(notificationKey(job.id))
								if (saved !== undefined) {
									const now = yield* Clock.currentTimeMillis
									const next = {
										...saved,
										cursor: page.cursor,
										notBefore: now + NOTIFICATION_PAGE_INTERVAL_MS,
									}
									yield* storage.put(notificationKey(job.id), next)
									if (page.hasMore === true || saved.wake !== state.wake) {
										yield* scheduleNotification(job, next)
									} else if (
										saved.catchUpUntil !== undefined &&
										saved.catchUpUntil >= next.notBefore
									) {
										// Keep normal wake throttling separate from the idle catch-up alarm.
										yield* scheduleNotification(
											job,
											next,
											Math.min(now + NOTIFICATION_RETRY_MS, saved.catchUpUntil),
										)
									}
								}
							}),
						)
					}),
			)

			const create = (id: string, input: InboundBindingInput, workspaceId?: WorkspaceId) =>
				Effect.gen(function* () {
					const targetWorkspace = workspaceId ?? DEFAULT_WORKSPACE_ID
					const automation = yield* automations.forAutomation(input.automation_id).getConfig()
					if (
						automation === null ||
						automation.status !== "active" ||
						automation.tenantId !== targetWorkspace
					) {
						return null
					}
					const random =
						(input.type === "webhook" &&
							input.catalog_source === undefined &&
							input.verification === undefined) ||
						input.type === "github"
							? newInboundWebhookSecret()
							: null
					const sealed = random === null ? null : yield* secrets.seal(id, random)
					const now = yield* Clock.currentTimeMillis
					const pendingUntil = input.type === "notion" ? now + SETUP_WINDOW_MS : null
					const stamps: Stamps = {
						workspace_id: workspaceId ?? DEFAULT_WORKSPACE_ID,
						metadata: input.metadata ?? {},
						created_at: now,
						updated_at: now,
					}
					let binding: Binding
					let route: EventRoute | null = null
					switch (input.type) {
						case "discord":
							binding = {
								...stamps,
								type: input.type,
								automation_id: input.automation_id,
								application_id: input.application_id,
								guild_id: input.guild_id,
								channel_id: input.channel_id,
								public_key: input.public_key,
							}
							break
						case "webhook":
							if (input.verification !== undefined) {
								const { kind, options } = input.verification
								if (
									input.catalog_source !== undefined ||
									input.source_account !== undefined ||
									customWebhook(kind, options, input.event) === null
								) {
									return null
								}
								binding = {
									...stamps,
									type: "custom_webhook",
									automation_id: input.automation_id,
									options,
									...(kind === "shared_token" ? { verification_kind: kind } : {}),
									...(input.event === undefined ? {} : { event: input.event }),
									sealed: null,
								}
								break
							}
							if (input.catalog_source !== undefined) {
								const pollEvent = webhookPollEvent(input.catalog_source)
								if (
									input.event === undefined ||
									(manualWebhookSetup(input.catalog_source, catalogWebhookSetupOptions) === null &&
										(input.event !== pollEvent ||
											input.source_account !== undefined ||
											subscription === null))
								) {
									return null
								}
								binding = {
									...stamps,
									type: "catalog_webhook",
									catalog_source: input.catalog_source,
									account: input.source_account ?? null,
									sealed: null,
								}
								route = { automation_id: input.automation_id, event: input.event }
								break
							}
							if (sealed === null) {
								return yield* Effect.die(new Error("Generated webhook secret is missing."))
							}
							binding = {
								...stamps,
								type: input.type,
								automation_id: input.automation_id,
								sealed,
							}
							break
						default:
							binding = {
								...stamps,
								type: input.type,
								account:
									input.type === "github"
										? input.repository_id.toLowerCase()
										: input.type === "linear"
											? input.organization_id.toLowerCase()
											: input.type === "notion"
												? input.workspace_id.toLowerCase()
												: null,
								sealed,
								pendingUntil,
							}
							route = { automation_id: input.automation_id, event: input.event }
					}
					return yield* storage.transaction(
						Effect.gen(function* () {
							if (
								(yield* loadBinding(id)) !== undefined ||
								(yield* storage.get<boolean | string>(revokedKey(id))) !== undefined
							) {
								return null
							}
							yield* storage.put(bindingKey(id), binding)
							if (route !== null) {
								yield* storage.put(routeKey(id), route)
							}
							if (pendingUntil !== null) {
								yield* expireSetup.schedule(id, { at: pendingUntil, payload: id })
							}
							const created = yield* summarize(id, binding)
							if (created === null) {
								return yield* Effect.die(new Error("Created incoming endpoint has no route."))
							}
							return random === null ? created : { ...created, signing_secret: random }
						}),
					)
				})

			const setup = (id: string, workspaceId?: WorkspaceId) =>
				Effect.gen(function* () {
					const binding = yield* loadBinding(id)
					if (binding?.type !== "notion" || !matchesWorkspace(binding, workspaceId)) {
						return null
					}
					const now = yield* Clock.currentTimeMillis
					if (binding.pendingUntil === null) {
						return { status: "ready" } satisfies InboundSetup
					}
					if (binding.pendingUntil <= now) {
						return { status: "expired" } satisfies InboundSetup
					}
					if (binding.sealed === null) {
						return { status: "awaiting_challenge" } satisfies InboundSetup
					}
					const token = yield* secrets.open(id, binding.sealed)
					return {
						status: "awaiting_confirmation",
						verification_token: token,
					} satisfies InboundSetup
				})

			const confirm = (id: string, token: string, workspaceId?: WorkspaceId) =>
				Effect.gen(function* () {
					const binding = yield* loadBinding(id)
					if (
						binding?.type !== "notion" ||
						binding.sealed === null ||
						!matchesWorkspace(binding, workspaceId)
					) {
						return null
					}
					const stored = yield* secrets.open(id, binding.sealed)
					if (stored !== token) {
						return null
					}
					return yield* storage.transaction(
						Effect.gen(function* () {
							const current = yield* loadBinding(id)
							const now = yield* Clock.currentTimeMillis
							if (
								current?.type !== "notion" ||
								!matchesWorkspace(current, workspaceId) ||
								current.sealed !== binding.sealed ||
								(current.pendingUntil !== null && current.pendingUntil <= now)
							) {
								return null
							}
							const confirmed = { ...current, pendingUntil: null, updated_at: now }
							yield* storage.put(bindingKey(id), confirmed)
							return yield* summarize(id, confirmed)
						}),
					)
				})

			const setSigningSecret = (id: string, secret: string, workspaceId?: WorkspaceId) =>
				Effect.gen(function* () {
					const binding = yield* loadBinding(id)
					if (
						binding === null ||
						binding === undefined ||
						!matchesWorkspace(binding, workspaceId) ||
						(binding.type !== "catalog_webhook" &&
							binding.type !== "custom_webhook" &&
							binding.type !== "linear" &&
							!isEndpointWebhookSource(binding.type))
					) {
						return null
					}
					if (binding.type === "catalog_webhook") {
						if (
							binding.registration !== undefined ||
							webhookPollEvent(binding.catalog_source) !== null
						) {
							return "managed" as const
						}
						if (!catalogSecretAccepted(binding.catalog_source, secret)) {
							return "invalid" as const
						}
					} else if (binding.type === "custom_webhook") {
						if (
							(binding.options.key_encoding === "hex" &&
								!/^(?:[0-9a-f]{2}){8,256}$/iu.test(secret)) ||
							(binding.verification_kind === "shared_token" &&
								secret.length > Number(binding.options.token_max_length ?? "512"))
						) {
							return "invalid" as const
						}
					} else if (binding.type !== "linear" && !isWebhookEndpointSecret(binding.type, secret)) {
						return "invalid" as const
					}
					const sealed = yield* secrets.seal(id, secret)
					return yield* storage.transaction(
						Effect.gen(function* () {
							const current = yield* loadBinding(id)
							if (current?.type !== binding.type || !matchesWorkspace(current, workspaceId)) {
								return null
							}
							if (current.type === "catalog_webhook" && current.registration !== undefined) {
								return "managed" as const
							}
							const saved = { ...current, sealed, updated_at: yield* Clock.currentTimeMillis }
							yield* storage.put(bindingKey(id), saved)
							return yield* summarize(id, saved)
						}),
					)
				})

			const update = (
				id: string,
				patch: InboundMetadataPatch | undefined,
				workspaceId?: WorkspaceId,
			) =>
				storage.transaction(
					Effect.gen(function* () {
						const current = yield* loadBinding(id)
						if (
							current === undefined ||
							current === null ||
							!matchesWorkspace(current, workspaceId)
						) {
							return null
						}
						if (patch === undefined) {
							return yield* summarize(id, current)
						}
						const metadata = new Map(Object.entries(patch === null ? {} : (current.metadata ?? {})))
						for (const [key, value] of Object.entries(patch ?? {})) {
							if (value === null) {
								metadata.delete(key)
							} else {
								metadata.set(key, value)
							}
						}
						const next = Object.fromEntries(metadata)
						if (!isResourceMetadata(next)) {
							return "invalid" as const
						}
						const saved = {
							...current,
							metadata: next,
							updated_at: yield* Clock.currentTimeMillis,
						}
						yield* storage.put(bindingKey(id), saved)
						return yield* summarize(id, saved)
					}),
				)

			const discardRetiredActivation = Effect.fnUntraced(function* (
				id: string,
				activationFinished: boolean,
			) {
				if (subscription === null) {
					return
				}
				const retired = yield* storage.transaction(
					Effect.gen(function* () {
						const saved = yield* storage.get<RetiredActivation>(retiredActivationKey(id))
						if (
							saved === undefined ||
							(!activationFinished && saved.notBefore > (yield* Clock.currentTimeMillis))
						) {
							return null
						}
						yield* storage.delete(retiredActivationKey(id))
						return saved
					}),
				)
				if (retired === null) {
					return
				}
				const result = yield* subscription.operations.remove(
					{ workspaceId: retired.owner, credential: retired.config.credential },
					retired.source,
					{ ...retired.config, id: retired.activation.id },
					`inbound:${id}:discard-activation`,
					retired.activation.authorization,
				)
				if (result.status === "removed") {
					yield* storage.put(cleanupKey(id), "removed")
				}
			})
			const cleanupRetiredActivation = yield* Callback.makeCallback(
				"cleanupRetiredInboundActivation",
				(id: string) => discardRetiredActivation(id, false),
			)
			const registerSubscription = Effect.fnUntraced(function* (
				id: string,
				input: RegisterInboundSubscriptionBody,
				workspaceId: WorkspaceId,
			): Effect.fn.Return<InboundRegistrationResult> {
				if (subscription === null) {
					return "unavailable"
				}
				const attempt = yield* randomId(random, "hook")
				const startedAt = yield* Clock.currentTimeMillis
				const held = yield* storage.transaction(
					Effect.gen(function* () {
						const binding = yield* loadBinding(id)
						if (
							binding === null ||
							binding === undefined ||
							!matchesWorkspace(binding, workspaceId)
						) {
							return { type: "result", result: null } as const
						}
						if (
							binding.type === "webhook" ||
							binding.type === "custom_webhook" ||
							binding.type === "discord" ||
							(binding.type !== "catalog_webhook" && binding.pendingUntil !== null)
						) {
							return { type: "result", result: "refused" } as const
						}
						const route = yield* loadRoute(id, binding)
						if (route === undefined) {
							return { type: "result", result: null } as const
						}
						const source = webhookSource(binding)
						const event = subscriptionEvent(source, route.event, subscriptionCapabilities)
						if (event === null || input.events.length !== 1 || input.events[0] !== event) {
							return { type: "result", result: "refused" } as const
						}
						const setup =
							binding.type === "catalog_webhook"
								? subscriptionSetup(source, subscriptionCapabilities)
								: null
						if (
							binding.type === "catalog_webhook" &&
							(setup === null ||
								setup.send === null ||
								!setup.canRemove ||
								(setup.expires && !setup.canRenew) ||
								(setup.secret === "held" &&
									(binding.sealed === null || setup.accountInput === undefined)) ||
								(setup.secret === "retrieved" && setup.canActivate !== true) ||
								setup.settings.some(({ secret }) => secret === true) ||
								(setup.accountInput === undefined
									? binding.account !== null
									: binding.account === null ||
										input.inputs?.[setup.accountInput] !== binding.account) ||
								(setup.endpointInput !== undefined &&
									Object.hasOwn(input.inputs ?? {}, setup.endpointInput)))
						) {
							return { type: "result", result: "refused" } as const
						}
						const expectedId = setup?.endpointInput === undefined ? null : id
						const config =
							setup?.endpointInput === undefined
								? input
								: { ...input, inputs: { ...input.inputs, [setup.endpointInput]: id } }
						if (binding.registration !== undefined) {
							return { type: "result", result: yield* summarize(id, binding) } as const
						}
						yield* storage.put(bindingKey(id), {
							...binding,
							registration: { status: "registering", attempt, startedAt, config },
						} satisfies Binding)
						return { type: "dispatch", binding, source, config, expectedId, setup } as const
					}),
				)
				if (held.type === "result") {
					return held.result
				}
				const { binding, source, config, expectedId, setup } = held
				const scope = { workspaceId, credential: config.credential }
				const receiverUrl = new URL(`/v1/incoming/${id}`, subscription.origin).href
				const generated =
					binding.sealed === null && setup?.secret === "supplied"
						? newInboundWebhookSecret(setup.generatedSecretMaxLength)
						: undefined
				const retrievesSecret = setup?.secret === "retrieved"
				const secret =
					retrievesSecret || setup?.secret === "held" || binding.sealed === null
						? generated
						: yield* secrets.open(id, binding.sealed)
				const provisioningSeal =
					setup?.requiresProvisioningAcknowledgement === true && secret !== undefined
						? (binding.sealed ?? (yield* secrets.seal(id, secret)))
						: undefined
				if (provisioningSeal !== undefined) {
					const prepared = yield* storage.transaction(
						Effect.gen(function* () {
							const current = yield* loadBinding(id)
							if (
								current?.type !== "catalog_webhook" ||
								current.registration?.status !== "registering" ||
								current.registration.attempt !== attempt
							) {
								return false
							}
							yield* storage.put(bindingKey(id), {
								...current,
								registration: { ...current.registration, provisioningSeal },
							} satisfies Binding)
							return true
						}),
					)
					if (!prepared) {
						return null
					}
				}
				const result = yield* subscription.operations.register(
					scope,
					source,
					{
						...config,
						url: receiverUrl,
						nowMs: startedAt,
						...(secret === undefined ? {} : { secret }),
					},
					`inbound:${id}:${attempt}`,
					Effect.gen(function* () {
						const current = yield* loadBinding(id)
						return (
							current?.type === binding.type &&
							current.registration?.status === "registering" &&
							current.registration.attempt === attempt
						)
					}),
				)
				const registeredId =
					result.status === "registered" && (expectedId === null || result.id === expectedId)
						? result.id
						: null
				const vendorSecret =
					result.status === "registered" && result.secret !== null
						? Redacted.value(result.secret)
						: null
				const usableSecret =
					vendorSecret !== null &&
					(binding.type === "catalog_webhook"
						? catalogSecretAccepted(source, vendorSecret)
						: !isEndpointWebhookSource(binding.type) ||
							isWebhookEndpointSecret(source, vendorSecret))
				const installed = usableSecret ? vendorSecret : generated
				const sealed =
					installed === undefined || (setup !== null && registeredId === null)
						? binding.sealed
						: (provisioningSeal ?? (yield* secrets.seal(id, installed)))
				const settled = yield* storage.transaction(
					Effect.gen(function* () {
						const current = yield* loadBinding(id)
						if (current?.type !== binding.type || current.registration?.attempt !== attempt) {
							return null
						}
						const { registration: _registration, ...base } = current
						if (result.status === "refused") {
							yield* storage.put(bindingKey(id), base)
							return "refused" as const
						}
						const registration: Registration =
							result.status === "registered" &&
							registeredId !== null &&
							(sealed !== null || retrievesSecret) &&
							(webhookPollEvent(source) === null ||
								webhookPoll(source, { id: registeredId, inputs: config.inputs ?? {} }) !== null) &&
							(vendorSecret === null || usableSecret)
								? {
										status: "registered",
										config,
										attempt,
										startedAt,
										id: registeredId,
										authorization: result.authorization,
										expiresAt: result.expiresAt,
										receiverUrl,
									}
								: { status: "uncertain", config, attempt, startedAt }
						const now = yield* Clock.currentTimeMillis
						if (
							setup?.canActivate === true &&
							registration.status === "registered" &&
							registration.authorization !== undefined
						) {
							const activation: StagedActivation = {
								id: registration.id,
								expiresAt: registration.expiresAt,
								receiverUrl: registration.receiverUrl,
								authorization: registration.authorization,
							}
							yield* storage.put(bindingKey(id), {
								...base,
								sealed: retrievesSecret ? null : sealed,
								registration: {
									status: "registering",
									activation,
									config,
									attempt,
									startedAt: now,
								},
								updated_at: now,
							} satisfies Binding)
							return { activation, startedAt: now }
						}
						const saved = {
							...base,
							sealed,
							registration,
							updated_at: now,
						}
						yield* storage.put(bindingKey(id), saved)
						if (
							setup?.canRenew === true &&
							registration.status === "registered" &&
							registration.expiresAt !== null
						) {
							yield* scheduleRenewal({ id, attempt, expiresAt: registration.expiresAt }, now)
						}
						return yield* summarize(id, saved)
					}),
				)
				if (typeof settled === "object" && settled !== null && "activation" in settled) {
					const { activation, startedAt } = settled
					const currentActivation = Effect.gen(function* () {
						const current = yield* loadBinding(id)
						return current?.type === "catalog_webhook" &&
							current.registration?.attempt === attempt &&
							current.registration.status === "registering" &&
							current.registration.activation?.id === activation.id &&
							current.registration.activation.authorization === activation.authorization
							? current
							: null
					})
					const stillCurrent = currentActivation.pipe(Effect.map((current) => current !== null))
					const prepared = { ...config, ...activation }
					let keyReady = !retrievesSecret
					if (retrievesSecret) {
						const receipt = yield* subscription.operations.retrieveSecret(
							scope,
							source,
							prepared,
							`inbound:${id}:${attempt}:secret`,
							stillCurrent,
						)
						if (receipt.status === "retrieved") {
							const secret = Redacted.value(receipt.secret)
							if (catalogSecretAccepted(source, secret)) {
								const sealed = yield* secrets.seal(id, secret)
								keyReady = yield* storage.transaction(
									Effect.gen(function* () {
										const current = yield* currentActivation
										if (current === null) {
											return false
										}
										yield* storage.put(bindingKey(id), { ...current, sealed } satisfies Binding)
										return true
									}),
								)
							}
						}
					}
					const active = keyReady
						? yield* subscription.operations.activate(
								scope,
								source,
								prepared,
								`inbound:${id}:${attempt}:activate`,
								stillCurrent,
							)
						: { status: "uncertain" as const }
					const finished = yield* storage.transaction(
						Effect.gen(function* () {
							const current = yield* currentActivation
							if (current === null) {
								return null
							}
							const now = yield* Clock.currentTimeMillis
							const registration: Registration =
								active.status === "activated"
									? { ...activation, status: "registered", config, attempt, startedAt }
									: { status: "uncertain", activation, config, attempt, startedAt }
							const saved = { ...current, registration, updated_at: now }
							yield* storage.put(bindingKey(id), saved)
							if (
								setup?.canRenew === true &&
								registration.status === "registered" &&
								activation.expiresAt !== null
							) {
								yield* scheduleRenewal({ id, attempt, expiresAt: activation.expiresAt }, now)
							}
							return yield* summarize(id, saved)
						}),
					)
					if (finished === null) {
						yield* discardRetiredActivation(id, active.status !== "uncertain")
					}
					return finished
				}
				if (settled === null && result.status === "registered" && registeredId !== null) {
					const cleanup = yield* subscription.operations.remove(
						scope,
						source,
						{ ...config, id: registeredId },
						`inbound:${id}:discard`,
						result.authorization,
					)
					yield* storage.put(cleanupKey(id), cleanup.status === "removed" ? "removed" : "uncertain")
				}
				return settled
			})

			const revoke = Effect.fnUntraced(function* (
				id: string,
				workspaceId?: WorkspaceId,
			): Effect.fn.Return<InboundRevocation | null> {
				const disabled = yield* storage.transaction(
					Effect.gen(function* () {
						const current = yield* loadBinding(id)
						if (current === null || current === undefined) {
							const revoked = yield* storage.get<boolean | string>(revokedKey(id))
							const owner = revoked === true ? DEFAULT_WORKSPACE_ID : revoked
							return revoked === undefined || (workspaceId !== undefined && owner !== workspaceId)
								? null
								: { type: "previous" as const }
						}
						if (!matchesWorkspace(current, workspaceId)) {
							return null
						}
						const owner = bindingWorkspaceOf(current)
						const registration = "registration" in current ? current.registration : undefined
						const source =
							current.type === "catalog_webhook" ? current.catalog_source : current.type
						yield* storage.put(revokedKey(id), owner)
						yield* storage.delete(bindingKey(id))
						yield* storage.delete(routeKey(id))
						if (registration !== undefined) {
							yield* storage.put(cleanupKey(id), "uncertain")
							if (registration.status !== "registered" && registration.activation !== undefined) {
								const notBefore = registration.startedAt + REGISTRATION_WINDOW_MS
								yield* storage.put(retiredActivationKey(id), {
									source,
									owner,
									config: registration.config,
									activation: registration.activation,
									notBefore,
								} satisfies RetiredActivation)
								yield* cleanupRetiredActivation
									.schedule(id, { at: notBefore, payload: id })
									.pipe(Effect.provideService(RuntimeContext, runtime), Effect.orDie)
							}
							yield* renewal
								.cancel(id)
								.pipe(Effect.provideService(RuntimeContext, runtime), Effect.orDie)
							yield* storage.delete(notificationKey(id))
							yield* notificationPoll
								.cancel(id)
								.pipe(Effect.provideService(RuntimeContext, runtime), Effect.orDie)
						}
						return {
							type: "disabled" as const,
							registration,
							owner,
							source,
						}
					}),
				)
				if (disabled === null) {
					return null
				}
				yield* discardRetiredActivation(id, false)
				if (
					disabled.type === "disabled" &&
					disabled.registration?.status === "registered" &&
					subscription !== null
				) {
					const { registration } = disabled
					const { config } = registration
					const removed = yield* subscription.operations.remove(
						{ workspaceId: disabled.owner, credential: config.credential },
						disabled.source,
						{ ...config, id: registration.id },
						`inbound:${id}:remove`,
						registration.authorization,
					)
					if (removed.status === "removed") {
						yield* storage.put(cleanupKey(id), "removed")
					}
				}
				const cleanup = yield* storage.get<"removed" | "uncertain">(cleanupKey(id))
				return cleanup === undefined ? {} : { subscription_cleanup: cleanup }
			})

			const customVerificationHeaders = (id: string, method: "GET" | "POST") =>
				Effect.gen(function* () {
					const binding = yield* loadBinding(id)
					if (binding?.type === "catalog_webhook") {
						const source = binding.catalog_source
						const challengeHeaders = activationChallengeHeaders(source, method)
						return method === "GET"
							? challengeHeaders
							: [...challengeHeaders, ...webhookHeaders(source)]
					}
					const definition =
						method === "POST" && binding?.type === "custom_webhook"
							? customWebhook(
									binding.verification_kind ?? "hmac_header",
									binding.options,
									binding.event,
								)
							: null
					return definition === null ? [] : webhookHeaders(definition)
				})

			const challengeActivation = (id: string, headers: Readonly<Record<string, string>>) =>
				Effect.gen(function* () {
					const pending = Effect.gen(function* () {
						const binding = yield* loadBinding(id)
						const now = yield* Clock.currentTimeMillis
						return binding?.type === "catalog_webhook" &&
							binding.sealed !== null &&
							binding.registration?.status === "registering" &&
							binding.registration.activation !== undefined &&
							now < binding.registration.startedAt + REGISTRATION_WINDOW_MS
							? {
									source: binding.catalog_source,
									sealed: binding.sealed,
									registration: binding.registration,
								}
							: null
					})
					const current = yield* pending
					if (current === null) {
						return missing
					}
					const secret = yield* secrets.open(id, current.sealed)
					const challenge = yield* Effect.promise(() =>
						answerActivationGetChallenge(
							current.source,
							{ method: "GET", headers: new Headers(headers), body: new Uint8Array() },
							secret,
						),
					)
					if (challenge === null) {
						return missing
					}
					const latest = yield* pending
					return latest?.registration.attempt === current.registration.attempt &&
						latest.sealed === current.sealed
						? response(200, challenge)
						: missing
				})

			const receive = (id: string, headers: Readonly<Record<string, string>>, bytes: Uint8Array) =>
				Effect.gen(function* () {
					if (bytes.byteLength > MAX_INBOUND_BYTES) {
						return response(413, { error: "Body is too large." })
					}
					const binding = yield* loadBinding(id)
					if (binding === undefined || binding === null) {
						return missing
					}
					const now = yield* Clock.currentTimeMillis
					const signedHeaders = new Headers(headers)
					if (binding.type === "custom_webhook") {
						const definition = customWebhook(
							binding.verification_kind ?? "hmac_header",
							binding.options,
							binding.event,
						)
						if (definition === null || binding.sealed === null) {
							return unauthorized
						}
						const secret = yield* secrets.open(id, binding.sealed)
						const delivery = yield* Effect.promise(() =>
							verifyWebhook(definition, { body: bytes, headers: signedHeaders }, secret, {
								nowMs: now,
							}),
						)
						const proof =
							binding.verification_kind === "shared_token" ? "shared_token" : "signature"
						if (!delivery.ok || delivery.proof !== proof) {
							return unauthorized
						}
						const { id: deliveryId, event } =
							delivery.proof === "shared_token" ? delivery.claimed : delivery
						if (deliveryId === null) {
							return unauthorized
						}
						const current = yield* loadBinding(id)
						if (current?.type !== "custom_webhook") {
							return missing
						}
						if (current.sealed !== binding.sealed) {
							return unauthorized
						}
						if (binding.event !== undefined && binding.event !== event) {
							return response(200, { status: "ignored" })
						}
						return yield* dispatch(
							targetAutomationId(binding),
							bindingWorkspaceOf(binding),
							id,
							deliveryId,
							undefined,
							deliveryOf("webhook", event ?? undefined, bytes),
						)
					}
					if (binding.type === "webhook") {
						const secret =
							"secret" in binding ? binding.secret : yield* secrets.open(id, binding.sealed)
						const delivery = yield* Effect.promise(() =>
							verifyWebhook("webhook", { body: bytes, headers: signedHeaders }, secret, {
								nowMs: now,
							}),
						)
						if (!delivery.ok || delivery.id === null) {
							return unauthorized
						}
						if ((yield* loadBinding(id))?.type !== "webhook") {
							return missing
						}
						return yield* dispatch(
							targetAutomationId(binding),
							bindingWorkspaceOf(binding),
							id,
							delivery.id,
							undefined,
							deliveryOf("webhook", undefined, bytes),
						)
					}
					if (binding.type !== "discord") {
						if (binding.type === "notion" && binding.pendingUntil !== null) {
							if (now >= binding.pendingUntil) {
								return unauthorized
							}
							const challenge = yield* Effect.promise(() =>
								webhookHandshake(binding.type, {
									method: "POST",
									headers: signedHeaders,
									body: bytes,
								}),
							)
							if (challenge === null || !("secret" in challenge)) {
								return unauthorized
							}
							if (binding.sealed !== null) {
								return response(200, { status: "awaiting_confirmation" })
							}
							const sealed = yield* secrets.seal(id, challenge.secret)
							return yield* storage.transaction(
								Effect.gen(function* () {
									const current = yield* loadBinding(id)
									const checkedAt = yield* Clock.currentTimeMillis
									if (
										current?.type !== "notion" ||
										current.pendingUntil === null ||
										current.pendingUntil <= checkedAt
									) {
										return unauthorized
									}
									if (current.sealed === null) {
										yield* storage.put(bindingKey(id), { ...current, sealed })
									}
									return response(200, { status: "awaiting_confirmation" })
								}),
							)
						}
						const source = webhookSource(binding)
						const { registration } = binding
						const setup =
							binding.type === "catalog_webhook"
								? subscriptionSetup(source, subscriptionCapabilities)
								: null
						const provisioning = setup?.requiresProvisioningAcknowledgement === true
						if (binding.type === "catalog_webhook" && registration !== undefined) {
							const active = registration.status === "registered"
							const pending = isPendingRegistration(registration, now)
							const receipt = active ? registration : pending ? registration.activation : undefined
							if (receipt !== undefined) {
								const challenge = answerActivationChallenge(
									source,
									{ headers: signedHeaders, body: bytes },
									receipt.id,
								)
								if (challenge !== null) {
									const latest = yield* loadBinding(id)
									return latest?.type === "catalog_webhook" &&
										latest.registration?.attempt === registration.attempt &&
										latest.registration.status !== "uncertain"
										? response(200, challenge)
										: missing
								}
							}
							if (!provisioning) {
								const inactive = inactiveCatalogRegistration(binding, now)
								if (inactive !== null) {
									return inactive
								}
							}
						}
						const sealed =
							provisioning && registration?.status === "registering"
								? (registration.provisioningSeal ?? null)
								: binding.sealed
						if (sealed === null) {
							return unauthorized
						}
						const secret = yield* secrets.open(id, sealed)
						if (provisioning) {
							if (
								registration !== undefined &&
								registration.status !== "registered" &&
								!isPendingRegistration(registration, now)
							) {
								return unauthorized
							}
							const handshake = yield* Effect.promise(() =>
								webhookHandshake(
									source,
									{ method: "POST", headers: signedHeaders, body: bytes },
									secret,
									{
										nowMs: now,
										...catalogWebhookTiming,
									},
								),
							)
							if (handshake !== null && "respond" in handshake && handshake.respond.body === "") {
								const current = yield* loadBinding(id)
								const checkedAt = yield* Clock.currentTimeMillis
								const currentRegistration =
									current?.type === "catalog_webhook" ? current.registration : undefined
								if (
									current?.type !== "catalog_webhook" ||
									(currentRegistration?.status === "registering"
										? currentRegistration.provisioningSeal
										: current.sealed) !== sealed ||
									currentRegistration?.attempt !== registration?.attempt ||
									(currentRegistration !== undefined &&
										currentRegistration.status !== "registered" &&
										!isPendingRegistration(currentRegistration, checkedAt))
								) {
									return missing
								}
								return { ...response(handshake.respond.status, {}), empty: true as const }
							}
						}
						if (binding.type === "catalog_webhook" && webhookPollEvent(source) !== null) {
							if (registration?.status !== "registered") {
								return unauthorized
							}
							const job = { id, attempt: registration.attempt }
							const active = yield* loadNotification(job)
							if (
								active === null ||
								!(yield* Effect.promise(() =>
									verifyWebhookPoll(
										source,
										{ body: bytes, headers: signedHeaders },
										secret,
										active.target,
										{ nowMs: now, receiverUrl: registration.receiverUrl, ...catalogWebhookTiming },
									),
								))
							) {
								return unauthorized
							}
							return yield* storage.transaction(
								Effect.gen(function* () {
									const latest = yield* loadNotification(job)
									if (latest === null || latest.binding.sealed !== binding.sealed) {
										return missing
									}
									const saved = yield* storage.get<NotificationState>(notificationKey(id))
									const catchUp = webhookPollCatchUpSeconds(source)
									const previous =
										saved?.attempt === job.attempt
											? { ...saved, wake: saved.wake + 1 }
											: { attempt: job.attempt, wake: 1, cursor: null, notBefore: now }
									const next =
										catchUp === null
											? previous
											: { ...previous, catchUpUntil: now + catchUp * 1000 }
									yield* storage.put(notificationKey(id), next)
									yield* scheduleNotification(job, next)
									return response(204, {})
								}),
							)
						}
						const delivery = yield* Effect.promise(() =>
							verifyWebhook(source, { body: bytes, headers: signedHeaders }, secret, {
								nowMs: now,
								...(binding.type === "catalog_webhook" ? catalogWebhookTiming : {}),
								...(registration?.status === "registered"
									? { receiverUrl: registration.receiverUrl }
									: {}),
							}),
						)
						if (
							!delivery.ok ||
							(binding.type === "catalog_webhook" && delivery.proof !== "signature")
						) {
							return unauthorized
						}
						if (provisioning && registration?.status === "registering") {
							return response(503, { error: "Registration is pending." })
						}
						const current = yield* loadBinding(id)
						if (
							current?.type !== binding.type ||
							(provisioning &&
								(current.registration?.attempt !== registration?.attempt ||
									(current.registration !== undefined &&
										current.registration.status !== "registered")))
						) {
							return missing
						}
						const route = yield* loadRoute(id, current)
						if (route === undefined) {
							return missing
						}
						if (current.sealed !== binding.sealed) {
							return unauthorized
						}
						if (current.type === "catalog_webhook") {
							const inactive = inactiveCatalogRegistration(current, now)
							if (inactive !== null) {
								return inactive
							}
						}
						if (
							binding.type === "catalog_webhook" &&
							delivery.proof === "signature" &&
							delivery.events !== undefined
						) {
							return yield* dispatchCatalogBatch(id, binding, route, delivery.events)
						}
						if (
							delivery.id === null ||
							delivery.account !==
								(binding.type === "catalog_webhook" ? binding.account : boundAccount(binding)) ||
							delivery.event !== route.event
						) {
							return response(200, { status: "ignored" })
						}
						const incoming =
							binding.type === "catalog_webhook"
								? undefined
								: incomingContext(binding.type, delivery.event, delivery.payload)
						return yield* dispatch(
							targetAutomationId(route),
							bindingWorkspaceOf(binding),
							id,
							delivery.id,
							incoming,
							deliveryOf(source, delivery.event, bytes),
						)
					}
					const command = yield* Effect.promise(() =>
						receiveDiscordInteraction(
							{ body: bytes, headers: signedHeaders },
							binding.public_key,
							now,
						),
					)
					if (command === null) {
						return unauthorized
					}
					if (command.kind === "ping") {
						return response(200, discordInteractionResponses.pong)
					}
					if (
						command.kind !== "command" ||
						command.name !== "checkfu" ||
						command.applicationId !== binding.application_id ||
						command.guildId !== binding.guild_id ||
						command.channelId !== binding.channel_id
					) {
						return response(200, discordPrivateResponse("This command is unavailable here."))
					}
					const jobId = `${id}:${command.id}`
					const sealedToken = yield* secrets.seal(jobKey(jobId), command.token)
					return yield* storage.transaction(
						Effect.gen(function* () {
							if ((yield* loadBinding(id))?.type !== "discord") {
								return missing
							}
							if ((yield* loadJob(jobId)) === undefined) {
								yield* storage.put(jobKey(jobId), {
									type: "pending",
									binding: id,
									sealedToken,
									receivedAt: now,
									until: Math.min(now, command.sentAt) + REPLY_WINDOW_MS,
									run: null,
									delivery: {
										source: "discord",
										event: command.name,
										body: JSON.stringify({
											id: command.id,
											application_id: command.applicationId,
											guild_id: command.guildId,
											channel_id: command.channelId,
											data: { type: 1, name: command.name },
										}),
									},
								} satisfies Job)
								yield* deliver.schedule(jobId, { after: "1 second", payload: jobId })
							}
							return response(200, discordInteractionResponses.deferredPrivate)
						}),
					)
				})
			return {
				list: (cursor?: string, workspaceId?: WorkspaceId) =>
					reportDefects(Effect.orDie(list(cursor, workspaceId))),
				get: (id: string, workspaceId?: WorkspaceId) =>
					reportDefects(Effect.orDie(read(id, workspaceId))),
				update: (id: string, patch?: InboundMetadataPatch, workspaceId?: WorkspaceId) =>
					reportDefects(Effect.orDie(update(id, patch, workspaceId))),
				create: (id: string, input: InboundBindingInput, workspaceId?: WorkspaceId) =>
					reportDefects(Effect.orDie(create(id, input, workspaceId))),
				setup: (id: string, workspaceId?: WorkspaceId) =>
					reportDefects(Effect.orDie(setup(id, workspaceId))),
				confirm: (id: string, token: string, workspaceId?: WorkspaceId) =>
					reportDefects(Effect.orDie(confirm(id, token, workspaceId))),
				setSigningSecret: (id: string, secret: string, workspaceId?: WorkspaceId) =>
					reportDefects(Effect.orDie(setSigningSecret(id, secret, workspaceId))),
				registerSubscription: (
					id: string,
					input: RegisterInboundSubscriptionBody,
					workspaceId: WorkspaceId,
				) => reportDefects(Effect.orDie(registerSubscription(id, input, workspaceId))),
				revoke: (id: string, workspaceId?: WorkspaceId) =>
					reportDefects(Effect.orDie(revoke(id, workspaceId))),
				customVerificationHeaders: (id: string, method: "GET" | "POST" = "POST") =>
					reportDefects(Effect.orDie(customVerificationHeaders(id, method))),
				challengeActivation: (id: string, headers: Readonly<Record<string, string>>) =>
					reportDefects(Effect.orDie(challengeActivation(id, headers))),
				receive: (id: string, headers: Readonly<Record<string, string>>, encoded: string) => {
					const body = Base64.decode(encoded)
					return Result.isFailure(body)
						? Effect.succeed(response(400, { error: "Invalid request body." }))
						: reportDefects(Effect.orDie(receive(id, headers, body.success)))
				},
			}
		}),
	),
)

export const InboundObjectsLive = Layer.effect(
	Inbound,
	Effect.gen(function* () {
		const host = yield* ObjectHost
		const objects = yield* host.declare("InboundIntegrations", yield* inboundObject)
		return {
			list: (cursor, workspaceId) =>
				callPlacedObject<InboundBindingRecordPage>(objects, objectId, "list", cursor, workspaceId),
			get: (id, workspaceId) =>
				callPlacedObject<InboundBindingRecord | null>(objects, objectId, "get", id, workspaceId),
			create: (id, input, workspaceId) =>
				callPlacedObject<(InboundBindingRecord & { readonly signing_secret?: string }) | null>(
					objects,
					objectId,
					"create",
					id,
					input,
					workspaceId,
				),
			update: (id, patch, workspaceId) =>
				callPlacedObject<InboundBindingRecord | null | "invalid">(
					objects,
					objectId,
					"update",
					id,
					patch,
					workspaceId,
				),
			setup: (id, workspaceId) =>
				callPlacedObject<InboundSetup | null>(objects, objectId, "setup", id, workspaceId),
			confirm: (id, token, workspaceId) =>
				callPlacedObject<InboundBindingRecord | null>(
					objects,
					objectId,
					"confirm",
					id,
					token,
					workspaceId,
				),
			setSigningSecret: (id, secret, workspaceId) =>
				callPlacedObject<InboundBindingRecord | null | "invalid" | "managed">(
					objects,
					objectId,
					"setSigningSecret",
					id,
					secret,
					workspaceId,
				),
			registerSubscription: (id, input, workspaceId) =>
				callPlacedObject<InboundRegistrationResult>(
					objects,
					objectId,
					"registerSubscription",
					id,
					input,
					workspaceId,
				),
			revoke: (id, workspaceId) =>
				callPlacedObject<InboundRevocation | null>(objects, objectId, "revoke", id, workspaceId),
			customVerificationHeaders: (id, method = "POST") =>
				callPlacedObject<ReadonlyArray<string>>(
					objects,
					objectId,
					"customVerificationHeaders",
					id,
					method,
				),
			challengeActivation: (id, headers) =>
				callPlacedObject<InboundReply>(objects, objectId, "challengeActivation", id, headers),
			receive: (id, headers, bytes) =>
				callPlacedObject<InboundReply>(
					objects,
					objectId,
					"receive",
					id,
					headers,
					Base64.encode(bytes),
				),
		}
	}),
)
