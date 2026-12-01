import * as Domain from "@alchemy.run/domain"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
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
import { WorkflowHttp } from "./WorkflowHttp.external.ts"

export class RunAutomationPoll extends Domain.Policy("RunAutomationPoll", {
	from: Automation,
	on: [AutomationPollRequested],
}) {}

export const RunAutomationPollLive = RunAutomationPoll.toLayer(
	Effect.gen(function* () {
		const automations = yield* Automation
		const http = Option.getOrUndefined(yield* Effect.serviceOption(WorkflowHttp))
		return Effect.fn(function* ({ source, event }) {
			const { revision, activation, scheduled_at, next_at, cursor } = event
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
			yield* automations.schedule(
				new RequestAutomationPoll({
					automation_id: source.id,
					revision,
					activation,
					scheduled_at: next_at,
				}),
				{
					at: DateTime.makeUnsafe(next_at),
					commandId: automationPollKey(revision, activation, next_at),
				},
			)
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
			const config = decodeAutomationPolling(event.config)
			if (http === undefined || config === undefined) {
				yield* settle({ cursor, problem: "Polling is unavailable for this configuration." })
				return
			}
			const response = yield* http
				.send({
					call_id: `${source.id}/${automationPollKey(revision, activation, scheduled_at)}`,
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
			const delivery =
				page.items.length === 0 || page.cursor === cursor
					? undefined
					: { source: "poll", body: JSON.stringify(page) }
			yield* settle({
				cursor: page.cursor ?? cursor,
				problem: null,
				...(delivery === undefined ? {} : { delivery }),
			})
		})
	}),
)
