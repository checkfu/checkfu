import * as Domain from "@alchemy.run/domain"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import { WorkspaceId } from "@checkfu/sdk/Schemas"
import { Automation } from "./Automation.aggregate.ts"
import {
	AutomationPollRequested,
	RequestAutomationPoll,
	SettleAutomationPoll,
} from "./AutomationPoll.command.ts"
import {
	automationPollKey,
	automationPollUrl,
	decodeAutomationPollPage,
	decodeAutomationPolling,
} from "./Polling.ts"
import { MAX_AUTOMATION_DELIVERY_BODY_LENGTH } from "./Graph.ts"
import { WorkflowHttp } from "./WorkflowHttp.external.ts"
import { CatalogPoll } from "./CatalogPoll.external.ts"

export class RunAutomationPoll extends Domain.Policy("RunAutomationPoll", {
	from: Automation,
	on: [AutomationPollRequested],
}) {}

const utf8 = new TextEncoder()

export const RunAutomationPollLive = RunAutomationPoll.toLayer(
	Effect.gen(function* () {
		const automations = yield* Automation
		const http = Option.getOrUndefined(yield* Effect.serviceOption(WorkflowHttp))
		const catalog = Option.getOrUndefined(yield* Effect.serviceOption(CatalogPoll))
		return Effect.fn(function* ({ source, event, envelope }) {
			const { revision, activation, scheduled_at, cursor } = event
			const current = yield* automations.get(source.id)
			if (
				current.status !== "active" ||
				current.revision !== revision ||
				current.activation !== activation ||
				current.poll_requested_at !== scheduled_at ||
				current.poll_settled_at === scheduled_at
			) {
				return
			}
			const config = decodeAutomationPolling(event.config)
			// Retained requests already name their next alarm. New ones use the commit time.
			const next =
				event.next_at ??
				(config === undefined
					? undefined
					: DateTime.toEpochMillis(envelope.at) + config.every_seconds * 1000)
			if (next !== undefined) {
				yield* automations.schedule(
					new RequestAutomationPoll({
						automation_id: source.id,
						revision,
						activation,
						scheduled_at: next,
					}),
					{
						at: DateTime.makeUnsafe(next),
						commandId: automationPollKey(revision, activation, next),
					},
				)
			}
			const settle = (input: {
				readonly cursor: string | null
				readonly problem: string | null
				readonly delivery?: { readonly source: string; readonly body: string }
			}) =>
				automations
					.send(
						new SettleAutomationPoll({
							automation_id: source.id,
							revision,
							activation,
							scheduled_at,
							...input,
						}),
						{ commandId: `${automationPollKey(revision, activation, scheduled_at)}/settled` },
					)
					.pipe(Effect.orDie)
			const unavailable = () =>
				settle({ cursor, problem: "Polling is unavailable for this configuration." })
			const accept = (page: {
				readonly items: ReadonlyArray<unknown>
				readonly cursor: string | null
			}) => {
				const body = JSON.stringify(page)
				if (utf8.encode(body).byteLength > MAX_AUTOMATION_DELIVERY_BODY_LENGTH) {
					return settle({ cursor, problem: "The polling page exceeds the 64 KiB delivery limit." })
				}
				return settle({
					cursor: page.cursor ?? cursor,
					problem: null,
					...(page.items.length === 0 || page.cursor === cursor
						? {}
						: { delivery: { source: "poll", body } }),
				})
			}
			if (config === undefined) {
				yield* unavailable()
				return
			}
			const call_id = `${source.id}/${automationPollKey(revision, activation, scheduled_at)}`
			const workspace_id = WorkspaceId.make(current.workspace_id)
			if ("kind" in config) {
				if (catalog === undefined) {
					yield* unavailable()
					return
				}
				const result = yield* catalog
					.read({
						call_id,
						workspace_id,
						polling: config,
						cursor,
						at: DateTime.toEpochMillis(envelope.at),
					})
					.pipe(Effect.option)
				if (Option.isNone(result)) {
					yield* settle({ cursor, problem: "The catalog poll could not read a valid page." })
					return
				}
				yield* accept(result.value.page)
				return
			}
			if (http === undefined) {
				yield* unavailable()
				return
			}
			const response = yield* http
				.send({
					call_id,
					workspace_id,
					large_outputs: true,
					request: {
						method: "GET",
						url: automationPollUrl(config.url, config.cursor_parameter, cursor),
						headers: [["accept", "application/json"]],
						...(config.credential === undefined ? {} : { credential: config.credential }),
					},
				})
				.pipe(Effect.option)
			if (Option.isNone(response)) {
				yield* settle({ cursor, problem: "The polling endpoint could not be reached." })
				return
			}
			const page = Option.getOrUndefined(decodeAutomationPollPage(response.value.output.body))
			if (page === undefined || (page.items.length > 0 && page.cursor === null)) {
				yield* settle({ cursor, problem: "The polling endpoint returned an invalid page." })
				return
			}
			yield* accept(page)
		})
	}),
)
