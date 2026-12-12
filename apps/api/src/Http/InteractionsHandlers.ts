import { WebhookEvents } from "@checkfu/domain/Webhook"
import { ERROR_CODES } from "@checkfu/sdk/ErrorCodes"
import { Actor, InteractionId, InteractionQuestion, SessionId } from "@checkfu/sdk/Schemas"
import type { InteractionSnapshot, WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Clock from "effect/Clock"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { SessionClient } from "../Session/SessionClient.ts"
import { SessionRunner } from "../Session/SessionRunner.ts"
import type { SessionInteractionRecord } from "../Session/SessionStore.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import type { TenantInteractionRecord } from "../Tenant/TenantStore.ts"
import { CheckfuApi } from "./Api.ts"
import { handled, randomId, reject } from "./HttpHelpers.ts"
import { CurrentWorkspace } from "./WorkspaceContext.ts"

const decodeQuestions = Schema.decodeOption(
	Schema.fromJsonString(Schema.Array(InteractionQuestion)),
)
const decodeJsonObject = Schema.decodeOption(Schema.fromJsonString(Schema.JsonObject))
const decodeActor = Schema.decodeOption(Schema.fromJsonString(Actor))

const toSnapshot = (
	record: SessionInteractionRecord | TenantInteractionRecord,
): InteractionSnapshot => {
	const questions = decodeQuestions(record.questions_json)
	const payload = decodeJsonObject(record.payload_json)
	const resolution =
		record.resolution_json === null ? Option.none() : decodeJsonObject(record.resolution_json)
	const actor = record.actor_json === null ? Option.none() : decodeActor(record.actor_json)
	const resolvedBy =
		record.resolved_by_json === null ? Option.none() : decodeActor(record.resolved_by_json)
	return {
		id: InteractionId.make(record.id),
		type: "session_interaction",
		session_id: SessionId.make(record.session_id),
		kind: record.kind,
		status: record.status,
		title: record.title,
		prompt: record.prompt,
		tool_name: record.tool_name,
		tool_use_id: record.tool_use_id,
		questions: Option.isSome(questions) ? questions.value : [],
		payload: Option.isSome(payload) ? payload.value : {},
		resolution: Option.isSome(resolution) ? resolution.value : null,
		actor: Option.isSome(actor) ? actor.value : null,
		resolved_by: Option.isSome(resolvedBy) ? resolvedBy.value : null,
		expires_at: record.expires_at_ms === null ? null : DateTime.makeUnsafe(record.expires_at_ms),
		created_at: DateTime.makeUnsafe(record.created_at_ms),
		resolved_at: record.resolved_at_ms === null ? null : DateTime.makeUnsafe(record.resolved_at_ms),
	}
}

export const SessionInteractionsLive = HttpApiBuilder.group(
	CheckfuApi,
	"session_interactions",
	(handlers) =>
		Effect.gen(function* () {
			const tenants = yield* TenantClient
			const sessions = yield* SessionClient
			const runner = yield* SessionRunner
			const random = yield* SecureRandom.SecureRandom
			const webhooks = yield* Effect.serviceOption(WebhookEvents)

			const requireSession = (sessionId: SessionId, workspaceId: WorkspaceId) =>
				Effect.gen(function* () {
					const snapshot = yield* runner.getSession(sessionId, workspaceId)
					if (snapshot === null || snapshot.workspace_id !== workspaceId) {
						return yield* reject(404, `Session ${sessionId} not found.`)
					}
					return snapshot
				})

			return handlers
				.handle("create", ({ params, payload }) =>
					handled(
						Effect.gen(function* () {
							const workspaceId = yield* CurrentWorkspace
							const session = yield* requireSession(params.session_id, workspaceId)
							const nowMs = yield* Clock.currentTimeMillis
							const id = InteractionId.make(yield* randomId(random, "int"))
							const expiresAtMs =
								payload.expires_in_seconds === undefined
									? null
									: nowMs + payload.expires_in_seconds * 1000
							const record = yield* sessions.forSession(params.session_id).createInteraction({
								id,
								session_id: params.session_id,
								kind: payload.kind,
								title: payload.title,
								prompt: payload.prompt ?? null,
								tool_name: payload.tool_name ?? null,
								tool_use_id: payload.tool_use_id ?? null,
								questions_json: JSON.stringify(payload.questions ?? []),
								payload_json: JSON.stringify(payload.payload ?? {}),
								actor_json: payload.actor === undefined ? null : JSON.stringify(payload.actor),
								expires_at_ms: expiresAtMs,
							})
							yield* tenants.forTenant(workspaceId).upsertWorkspaceInteraction({
								...record,
								workspace_id: workspaceId,
							})
							yield* sessions.forSession(params.session_id).appendEvent({
								eventId: yield* randomId(random, "sevt"),
								turn: Math.max(1, session.turn),
								type: "session.interaction_requested",
								payload: {
									interaction_id: record.id,
									kind: record.kind,
									title: record.title,
								},
							})
							if (Option.isSome(webhooks)) {
								yield* webhooks.value
									.publish({
										event_id: yield* randomId(random, "whevt"),
										workspace_id: workspaceId,
										event_type: "session.interaction_requested",
										resource_type: "session_interaction",
										resource_id: record.id,
										occurred_at: nowMs,
										data: {
											interaction_id: record.id,
											session_id: params.session_id,
											kind: record.kind,
											title: record.title,
										},
									})
									.pipe(Effect.ignore)
							}
							return toSnapshot(record)
						}),
					),
				)
				.handle("list", ({ params, query }) =>
					handled(
						Effect.gen(function* () {
							const workspaceId = yield* CurrentWorkspace
							yield* requireSession(params.session_id, workspaceId)
							const rows = yield* sessions.forSession(params.session_id).listInteractions({
								...(query.status === undefined ? {} : { status: query.status }),
								...(query.limit === undefined ? {} : { limit: query.limit }),
							})
							return {
								data: rows.map(toSnapshot),
								next_page: null,
							}
						}),
					),
				)
				.handle("resolve", ({ params, payload }) =>
					handled(
						Effect.gen(function* () {
							const workspaceId = yield* CurrentWorkspace
							const session = yield* requireSession(params.session_id, workspaceId)
							const targetStatus = payload.status ?? "resolved"
							const outcome = yield* sessions.forSession(params.session_id).resolveInteraction({
								id: params.interaction_id,
								status: targetStatus,
								resolution_json: JSON.stringify(payload.resolution ?? {}),
								resolved_by_json:
									payload.actor === undefined ? null : JSON.stringify(payload.actor),
							})
							if (outcome.record === null) {
								return yield* reject(404, `Interaction ${params.interaction_id} not found.`)
							}
							if (!outcome.resolved) {
								return yield* reject(
									409,
									`Interaction ${params.interaction_id} is already ${outcome.record.status}.`,
									{ code: ERROR_CODES.interactionAlreadyResolved },
								)
							}
							yield* tenants.forTenant(workspaceId).upsertWorkspaceInteraction({
								...outcome.record,
								workspace_id: workspaceId,
							})
							yield* sessions.forSession(params.session_id).appendEvent({
								eventId: yield* randomId(random, "sevt"),
								turn: Math.max(1, session.turn),
								type: "session.interaction_resolved",
								payload: {
									interaction_id: outcome.record.id,
									status: outcome.record.status,
									resolution: payload.resolution ?? {},
									...(payload.actor === undefined ? {} : { resolved_by: payload.actor }),
								},
							})
							if (Option.isSome(webhooks)) {
								const resolvedAtMs = yield* Clock.currentTimeMillis
								yield* webhooks.value
									.publish({
										event_id: yield* randomId(random, "whevt"),
										workspace_id: workspaceId,
										event_type: "session.interaction_resolved",
										resource_type: "session_interaction",
										resource_id: outcome.record.id,
										occurred_at: resolvedAtMs,
										data: {
											interaction_id: outcome.record.id,
											session_id: params.session_id,
											status: outcome.record.status,
										},
									})
									.pipe(Effect.ignore)
							}
							return toSnapshot(outcome.record)
						}),
					),
				)
		}),
)

export const InteractionsLive = HttpApiBuilder.group(CheckfuApi, "interactions", (handlers) =>
	Effect.gen(function* () {
		const tenants = yield* TenantClient
		return handlers.handle("list", ({ query }) =>
			handled(
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const rows = yield* tenants.forTenant(workspaceId).listWorkspaceInteractions({
						workspace_id: workspaceId,
						...(query.status === undefined ? {} : { status: query.status }),
						...(query.session_id === undefined ? {} : { session_id: query.session_id }),
						...(query.limit === undefined ? {} : { limit: query.limit }),
					})
					return {
						data: rows.map(toSnapshot),
						next_page: null,
					}
				}),
			),
		)
	}),
)
