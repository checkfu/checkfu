import * as Cloudflare from "@alchemy.run/cloudflare"
import { RuntimeContext } from "alchemy/RuntimeContext"
import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import type * as HttpServerRequest from "effect/http/HttpServerRequest"
import type * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Layer from "effect/Layer"
import { placedStub, placement } from "../Placement.ts"
import { SessionDO } from "./Session.do.ts"
import type { SessionObjectShape } from "./Session.do.ts"
import type { SessionStore } from "./SessionStore.ts"

export type SessionStub = SessionObjectShape & {
	readonly connectWebSocket?: (
		request: HttpServerRequest.HttpServerRequest,
	) => Effect.Effect<HttpServerResponse.HttpServerResponse>
}

export interface SessionClientService {
	readonly forSession: (sessionId: string) => SessionStub
}

export class SessionClient extends Context.Service<SessionClient, SessionClientService>()(
	"@checkfu/api/SessionClient",
) {}

const makeSessionClientLayer = <E, R>(
	resolveNamespace: Effect.Effect<Effect.Success<typeof SessionDO>, E, R>,
) =>
	Layer.effect(
		SessionClient,
		Effect.gen(function* () {
			const namespace = yield* resolveNamespace
			const where = yield* Effect.orDie(placement)
			const runtime = yield* Cloudflare.Worker
			const stubs = placedStub(namespace, where)
			const run = <A, E2>(effect: Effect.Effect<A, E2, RuntimeContext>): Effect.Effect<A> =>
				effect.pipe(Effect.provideService(RuntimeContext, runtime), Effect.orDie)

			const stubFor = (sessionId: string): SessionStub => {
				const call = <A, E2>(
					fn: (stub: ReturnType<typeof stubs>) => Effect.Effect<A, E2, RuntimeContext>,
				): Effect.Effect<A> => Effect.suspend(() => run(fn(stubs(sessionId))))
				return {
					init: (input) => call((s) => s.init(input)),
					getMeta: () => call((s) => s.getMeta()),
					getState: () => call((s) => s.getState()),
					applyAction: (action) => call((s) => s.applyAction(action)),
					appendEvent: (input) => call((s) => s.appendEvent(input)),
					listEvents: (options) => call((s) => s.listEvents(options)),
					getLatestSeq: () => call((s) => s.getLatestSeq()),
					recordStep: (input) => call((s) => s.recordStep(input)),
					rebuildSeedForContainer: (maxRecentSteps) =>
						call((s) => s.rebuildSeedForContainer(maxRecentSteps)),
					exportForkSnapshot: (atSeq) => call((s) => s.exportForkSnapshot(atSeq)),
					importForkEvents: (events, headCommitId) =>
						call((s) => s.importForkEvents(events, headCommitId)),
					registerChild: (input) => call((s) => s.registerChild(input)),
					settleChild: (childSessionId, status) =>
						call((s) => s.settleChild(childSessionId, status)),
					listChildren: () => call((s) => s.listChildren()),
					receiveTenantBudgetStop: () => call((s) => s.receiveTenantBudgetStop()),
					getDetails: () => call((s) => s.getDetails()),
					patchDetails: (patch) => call((s) => s.patchDetails(patch)),
					putToolConfirmation: (input) => call((s) => s.putToolConfirmation(input)),
					getToolConfirmation: (id) => call((s) => s.getToolConfirmation(id)),
					resolveToolConfirmation: (input) => call((s) => s.resolveToolConfirmation(input)),
					listPendingToolConfirmations: (turn) => call((s) => s.listPendingToolConfirmations(turn)),
					putSessionOutputs: (input) => call((s) => s.putSessionOutputs(input)),
					getSessionOutputs: (turn) => call((s) => s.getSessionOutputs(turn)),
					listSessionOutputs: (options) => call((s) => s.listSessionOutputs(options)),
					beginModelRequest: (input) => call((s) => s.beginModelRequest(input)),
					settleModelRequest: (input) => call((s) => s.settleModelRequest(input)),
					getModelRequest: (requestId) => call((s) => s.getModelRequest(requestId)),
					listModelRequests: (options) => call((s) => s.listModelRequests(options)),
					getUsageSummary: () => call((s) => s.getUsageSummary()),
					claimIdempotency: (input) => call((s) => s.claimIdempotency(input)),
					createSchedule: (input) => call((s) => s.createSchedule(input)),
					getSchedule: (id) => call((s) => s.getSchedule(id)),
					listSchedules: () => call((s) => s.listSchedules()),
					updateSchedule: (id, patch) => call((s) => s.updateSchedule(id, patch)),
					deleteSchedule: (id) => call((s) => s.deleteSchedule(id)),
					recordScheduleTick: (input) => call((s) => s.recordScheduleTick(input)),
					createInteraction: (input) => call((s) => s.createInteraction(input)),
					getInteraction: (id) => call((s) => s.getInteraction(id)),
					listInteractions: (options) => call((s) => s.listInteractions(options)),
					resolveInteraction: (input) => call((s) => s.resolveInteraction(input)),
					countPendingInteractions: () => call((s) => s.countPendingInteractions()),
					scheduleIdleDream: (idleDelayMs) => call((s) => s.scheduleIdleDream(idleDelayMs)),
					cancelIdleDream: () => call((s) => s.cancelIdleDream()),
					connectWebSocket: (request) => call((s) => s.fetch(request)),
					erase: () => call((s) => s.erase()),
				}
			}

			return { forSession: stubFor } satisfies SessionClientService
		}),
	)

export const SessionClientLive = makeSessionClientLayer(SessionDO)

export const makeSessionClientFromStores = (
	getStore: (sessionId: string) => SessionStore,
): SessionClientService => ({
	forSession: (sessionId) => {
		const s = () => getStore(sessionId)
		return {
			init: (input) => Effect.sync(() => s().initSession(input)),
			getMeta: () => Effect.sync(() => s().getMeta()),
			getState: () => Effect.sync(() => s().getState()),
			applyAction: (action) => Effect.sync(() => s().applyAction(action)),
			appendEvent: (input) => Effect.promise(() => s().appendEvent(input)),
			listEvents: (options) => Effect.sync(() => s().listEvents(options)),
			getLatestSeq: () => Effect.sync(() => s().getLatestSeq()),
			recordStep: (input) => Effect.promise(() => s().recordStep(input)),
			rebuildSeedForContainer: (maxRecentSteps) =>
				Effect.sync(() => s().rebuildSeedForContainer(maxRecentSteps)),
			exportForkSnapshot: (atSeq) => Effect.sync(() => s().exportForkSnapshot(atSeq)),
			importForkEvents: (events, headCommitId) =>
				Effect.sync(() => s().importForkEvents(events, headCommitId)),
			registerChild: (input) => Effect.sync(() => s().registerChild(input)),
			settleChild: (childSessionId, status) =>
				Effect.sync(() => s().settleChild(childSessionId, status)),
			listChildren: () => Effect.sync(() => s().listChildren()),
			receiveTenantBudgetStop: () =>
				Effect.sync(() => s().applyAction({ type: "tenant_budget_stop" })),
			getDetails: () => Effect.sync(() => s().getDetails()),
			patchDetails: (patch) => Effect.sync(() => s().patchDetails(patch)),
			putToolConfirmation: (input) => Effect.sync(() => s().putToolConfirmation(input)),
			getToolConfirmation: (id) => Effect.sync(() => s().getToolConfirmation(id)),
			resolveToolConfirmation: (input) => Effect.sync(() => s().resolveToolConfirmation(input)),
			listPendingToolConfirmations: (turn) =>
				Effect.sync(() => s().listPendingToolConfirmations(turn)),
			putSessionOutputs: (input) => Effect.sync(() => s().putSessionOutputs(input)),
			getSessionOutputs: (turn) => Effect.sync(() => s().getSessionOutputs(turn)),
			listSessionOutputs: (options) => Effect.sync(() => s().listSessionOutputs(options)),
			beginModelRequest: (input) => Effect.sync(() => s().beginModelRequest(input)),
			settleModelRequest: (input) => Effect.sync(() => s().settleModelRequest(input)),
			getModelRequest: (requestId) => Effect.sync(() => s().getModelRequest(requestId)),
			listModelRequests: (options) => Effect.sync(() => s().listModelRequests(options)),
			getUsageSummary: () => Effect.sync(() => s().getUsageSummary()),
			claimIdempotency: (input) => Effect.sync(() => s().claimIdempotency(input)),
			createSchedule: (input) => Effect.sync(() => s().createSchedule(input)),
			getSchedule: (id) => Effect.sync(() => s().getSchedule(id)),
			listSchedules: () => Effect.sync(() => s().listSchedules()),
			updateSchedule: (id, patch) => Effect.sync(() => s().updateSchedule(id, patch)),
			deleteSchedule: (id) => Effect.sync(() => s().deleteSchedule(id)),
			recordScheduleTick: (input) => Effect.sync(() => s().recordScheduleTick(input)),
			createInteraction: (input) => Effect.sync(() => s().createInteraction(input)),
			getInteraction: (id) => Effect.sync(() => s().getInteraction(id)),
			listInteractions: (options) => Effect.sync(() => s().listInteractions(options)),
			resolveInteraction: (input) => Effect.sync(() => s().resolveInteraction(input)),
			countPendingInteractions: () => Effect.sync(() => s().countPendingInteractions()),
			scheduleIdleDream: (idleDelayMs) =>
				Effect.map(Clock.currentTimeMillis, (nowMs) => nowMs + Math.max(1000, idleDelayMs)),
			cancelIdleDream: () => Effect.succeed(false),
			erase: () => Effect.sync(() => s().eraseAll()),
		}
	},
})
