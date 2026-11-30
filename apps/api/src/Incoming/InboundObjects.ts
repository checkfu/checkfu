import { Automation } from "@checkfu/domain/Automation/Automation.aggregate"
import { automationRunId } from "@checkfu/domain/Automation/Automation.id"
import { AutomationRunView } from "@checkfu/domain/Automation/AutomationRunView.view"
import { AutomationView } from "@checkfu/domain/Automation/AutomationView.view"
import { RunAutomation } from "@checkfu/domain/Automation/RunAutomation.command"
import { Session } from "@checkfu/domain/Session/Session.aggregate"
import type { SessionId } from "@checkfu/domain/Session/Session.id"
import { SessionView } from "@checkfu/domain/Session/SessionView.view"
import { discordReplyRequest, verifyDiscordInteraction } from "@checkfu/integrations/channels"
import { verifyWebhookDelivery } from "@checkfu/integrations/triggers"
import type { InboundBinding, InboundBindingInput } from "@checkfu/sdk/Api"
import * as Alchemy from "alchemy"
import { ObjectHost, ObjectState, reportDefects } from "alchemy/Workers/ObjectHost"
import * as Clock from "effect/Clock"
import * as Digest from "effect/crypto/Digest"
import * as Effect from "effect/Effect"
import * as Base64 from "effect/encoding/Base64"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import { idempotentCommandId } from "../Http/HttpHelpers.ts"
import { callPlacedObject } from "../Placement.ts"
import { DiscordNetwork, Inbound, MAX_INBOUND_BYTES } from "./Inbound.ts"
import type { InboundReply } from "./Inbound.ts"

const objectId = "bindings"
const bindingKey = (id: string) => `binding:${id}`
const jobKey = (id: string) => `discord:${id}`
const response = (status: number, body: Schema.JsonObject): InboundReply => ({ status, body })
const missing = response(404, { error: "Inbound endpoint not found." })
const unauthorized = response(401, { error: "Invalid or expired signature." })
const privateMessage = (content: string) =>
	response(200, { type: 4, data: { content, flags: 64, allowed_mentions: { parse: [] } } })

const DiscordCommand = Schema.Struct({
	type: Schema.Literal(2),
	id: Schema.String.check(Schema.isPattern(/^[0-9]{1,20}$/u)),
	application_id: Schema.String,
	guild_id: Schema.String,
	channel_id: Schema.String,
	token: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9._~-]{3,512}$/u)),
	data: Schema.Struct({ type: Schema.Literal(1), name: Schema.Literal("checkfu") }),
})
const decodeInteraction = Schema.decodeUnknownOption(
	Schema.fromJsonString(Schema.Union([Schema.Struct({ type: Schema.Literal(1) }), DiscordCommand])),
)
const decodeBody = new TextDecoder("utf-8", { fatal: true })
const readInteraction = (bytes: Uint8Array) => {
	try {
		return Option.getOrNull(decodeInteraction(decodeBody.decode(bytes)))
	} catch {
		return null
	}
}

type Binding =
	| (Extract<InboundBindingInput, { type: "webhook" }> & { readonly secret: string })
	| Extract<InboundBindingInput, { type: "discord" }>

type RunRef = {
	readonly number: number
	readonly session: SessionId
}

type Job =
	| {
			readonly type: "pending"
			readonly binding: string
			readonly token: string
			readonly receivedAt: number
			readonly until: number
			readonly run: RunRef | null
	  }
	| { readonly type: "done"; readonly until: number }

const REPLY_WINDOW_MS = 14 * 60 * 1000

const inboundObject = Effect.gen(function* () {
	const automations = yield* Automation
	const deploymentViews = yield* AutomationView
	const runs = yield* AutomationRunView
	const sessions = yield* SessionView
	const digest = yield* Digest.Digest
	const network = yield* DiscordNetwork

	const start = Effect.fnUntraced(function* (
		binding: Binding,
		bindingId: string,
		deliveryId: string,
	) {
		const id = binding.deployment_id
		const commandId = yield* idempotentCommandId(digest, "inbound-run", [bindingId, deliveryId])
		return yield* automations.send(new RunAutomation({ automation_id: id }), { commandId }).pipe(
			Effect.map((receipt): RunRef | null => {
				const event = receipt.events.find((item) => item._tag === "automation.fired")
				return event === undefined ? null : { number: event.run, session: event.session_id }
			}),
			Effect.catchTag(["AutomationNotFound", "AutomationArchivedError"], () =>
				Effect.succeed(null),
			),
		)
	})

	const result = Effect.fnUntraced(function* (binding: Binding, run: RunRef) {
		const deployment = Automation.ref(binding.deployment_id)
		const attempts = yield* runs.list(deployment, { after: run.number - 1, take: 1 })
		const attempt = attempts.entries[0]?.event
		if (attempt?.run === run.number && attempt._tag === "automation.run_failed") {
			return "Checkfu could not start the deployment."
		}
		const ref = Session.ref(run.session)
		const ended = yield* sessions.list(ref, {
			where: { _tag: "session.status_idle", turn: 1 },
			take: 1,
		})
		const terminal = ended.entries[0]
		if (terminal?.event._tag !== "session.status_idle") {
			const latest = Option.getOrNull(yield* sessions.get(ref))
			return latest?.status === "terminated" ? "The Checkfu session ended without a reply." : null
		}
		if (terminal.event.stop_reason.type === "requires_action") {
			return "The Checkfu run needs action. Open its session in Checkfu to continue."
		}
		const messages = yield* sessions.list(ref, {
			where: { _tag: "agent.message" },
			order: "desc",
			after: terminal.envelope.seq,
			take: 1,
		})
		const event = messages.entries[0]?.event
		const text =
			event?._tag === "agent.message" ? event.content.map((block) => block.text).join("\n") : ""
		return text.trim() === "" ? "The Checkfu run ended without a text reply." : text
	})

	return { deploymentViews, start, result, network }
}).pipe(
	Effect.map(({ deploymentViews, start, result, network }) =>
		Effect.gen(function* () {
			// Keep protocol tokens inside object storage. Alarm jobs carry only an interaction ID.
			const { storage } = yield* ObjectState
			const loadBinding = (id: string) => storage.get<Binding | null>(bindingKey(id))
			const loadJob = (id: string) => storage.get<Job>(jobKey(id))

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
				const run = job.run ?? (yield* start(binding, job.binding, id))
				if (job.run === null && run !== null) {
					yield* storage.put(jobKey(id), { ...job, run })
				}
				const reply =
					run === null ? "Checkfu could not start the deployment." : yield* result(binding, run)
				if (reply === null) {
					yield* afterAttempt(id, Math.min(job.until, now + 3000))
					return
				}
				if ((yield* loadBinding(job.binding))?.type !== "discord") {
					yield* finish(id, job.until)
					return
				}
				const sent = yield* Effect.tryPromise({
					try: async (signal) => {
						const request = discordReplyRequest(binding.application_id, job.token, reply)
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
				if (
					sent.status === 429 ||
					sent.status >= 500 ||
					(sent.status === 404 && now - job.receivedAt < 10_000)
				) {
					const delay = sent.status === 429 ? sent.retryDelay : 3000
					yield* afterAttempt(id, Math.min(job.until, now + delay))
					return
				}
				yield* finish(id, job.until)
			})
			const deliver: Alchemy.Callback<string> = yield* Alchemy.makeCallback(
				"replyToDiscord",
				(id: string) => Effect.orDie(runJob(id)),
			)

			const create = (id: string, input: InboundBindingInput) =>
				Effect.gen(function* () {
					const deployment = Option.getOrNull(
						yield* deploymentViews.get(Automation.ref(input.deployment_id)),
					)
					if (deployment?.status !== "active") {
						return null
					}
					const binding: Binding =
						input.type === "webhook"
							? {
									...input,
									secret: "whsec_" + Base64.encode(crypto.getRandomValues(new Uint8Array(32))),
								}
							: input
					return yield* storage.transaction(
						Effect.gen(function* () {
							if ((yield* loadBinding(id)) !== undefined) {
								return null
							}
							yield* storage.put(bindingKey(id), binding)
							return {
								id,
								type: input.type,
								deployment_id: input.deployment_id,
								path: `/v1/incoming/${id}`,
								...(binding.type === "webhook" ? { signing_secret: binding.secret } : {}),
							} satisfies InboundBinding
						}),
					)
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
					if (binding.type === "webhook") {
						const delivery = yield* Effect.promise(() =>
							verifyWebhookDelivery(bytes, signedHeaders, binding.secret, now),
						)
						if (delivery === null) {
							return unauthorized
						}
						if ((yield* loadBinding(id))?.type !== "webhook") {
							return missing
						}
						const run = yield* start(binding, id, delivery)
						return run === null
							? response(404, { error: "Deployment not found." })
							: response(200, {
									run_id: automationRunId(binding.deployment_id, run.number),
									session_id: run.session,
								})
					}
					const verified = yield* Effect.promise(() =>
						verifyDiscordInteraction(bytes, signedHeaders, binding.public_key, now),
					)
					if (!verified) {
						return unauthorized
					}
					const command = readInteraction(bytes)
					if (command?.type === 1) {
						return response(200, { type: 1 })
					}
					if (
						command === null ||
						command.application_id !== binding.application_id ||
						command.guild_id !== binding.guild_id ||
						command.channel_id !== binding.channel_id
					) {
						return privateMessage("This command is unavailable here.")
					}
					const sentAt = Number(signedHeaders.get("x-signature-timestamp")) * 1000
					return yield* storage.transaction(
						Effect.gen(function* () {
							if ((yield* loadBinding(id))?.type !== "discord") {
								return missing
							}
							const jobId = `${id}:${command.id}`
							if ((yield* loadJob(jobId)) === undefined) {
								yield* storage.put(jobKey(jobId), {
									type: "pending",
									binding: id,
									token: command.token,
									receivedAt: now,
									until: Math.min(now, sentAt) + REPLY_WINDOW_MS,
									run: null,
								} satisfies Job)
								yield* deliver.schedule(jobId, { after: "1 second", payload: jobId })
							}
							return response(200, { type: 5, data: { flags: 64 } })
						}),
					)
				})
			return {
				create: (id: string, input: InboundBindingInput) =>
					reportDefects(Effect.orDie(create(id, input))),
				revoke: (id: string) => reportDefects(Effect.orDie(storage.put(bindingKey(id), null))),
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
			create: (id, input) =>
				callPlacedObject<InboundBinding | null>(objects, objectId, "create", id, input),
			revoke: (id) => callPlacedObject<void>(objects, objectId, "revoke", id),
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
