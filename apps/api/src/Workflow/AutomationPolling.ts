import {
	AutomationId,
	CatalogPoll,
	MAX_AUTOMATION_DELIVERY_BODY_LENGTH,
	WorkflowHttp,
	decodeAutomationPolling,
} from "@checkfu/domain/Automation"
import { MAX_AUTOMATION_EACH_ITEMS, WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { providedRuntime } from "../ProvidedRuntime.ts"
import type { AutomationClientService, AutomationStub } from "./AutomationClient.ts"
import { AUTOMATION_AT_CAPACITY } from "./AutomationRunExecutorService.ts"
import type { AutomationRunExecutorService } from "./AutomationRunExecutorService.ts"
import type { AutomationConfigRecord } from "./AutomationStore.ts"

export const POLL_STATE_KEY = "$internal:poll"
const utf8 = new TextEncoder()

/** What an Automation's poll last saw, kept for the polling configuration it ran with. */
const PollState = Schema.Struct({
	polling: Schema.String,
	cursor: Schema.NullOr(Schema.String),
	at: Schema.Finite,
	problem: Schema.NullOr(Schema.String),
	/** When the last poll without a problem ran, kept while polls have one. */
	settled_at: Schema.optionalKey(Schema.Finite),
})
export type PollState = typeof PollState.Type

export const decodePollState = Schema.decodeUnknownOption(Schema.fromJsonString(PollState))

/** A page from a custom polling endpoint. */
const decodePollPage = Schema.decodeUnknownOption(
	Schema.Struct({
		items: Schema.Array(Schema.Json).check(Schema.isMaxLength(MAX_AUTOMATION_EACH_ITEMS)),
		cursor: Schema.NullOr(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512))),
	}),
)

const pollUrl = (url: string, parameter: string | undefined, cursor: string | null): string => {
	const target = new URL(url)
	const name = parameter ?? "cursor"
	if (cursor === null) {
		target.searchParams.delete(name)
	} else {
		target.searchParams.set(name, cursor)
	}
	return target.toString()
}

/** The last poll of the Automation's current polling configuration, if it has polled. */
const readPollState = (
	stub: AutomationStub,
	pollingJson: string | null,
): Effect.Effect<PollState | undefined> =>
	Effect.map(stub.getPollingCursor(POLL_STATE_KEY), (raw) => {
		const state = raw === null ? undefined : Option.getOrUndefined(decodePollState(raw))
		return state !== undefined && state.polling === pollingJson ? state : undefined
	})

/** The Automation a poll alarm came due for, as its object stores it. */
export interface PollTickInput {
	readonly revision?: number
	readonly automationId: string
	readonly workspaceId: string
	readonly status: AutomationConfigRecord["status"]
	readonly pollingJson: string | null
	readonly scheduledAt: number
}

/** Where the poll alarm goes after it came due. */
export type PollRearm = { readonly type: "arm"; readonly dueAt: number } | { readonly type: "stop" }

/**
 * Reads the next page of an Automation's poll, starts one run when the page holds new items, and
 * says when to poll again. The cursor moves only when the page was read and any run it needs was
 * admitted, so a refused poll reads the same items next time.
 */
export const makeAutomationPoll = Effect.gen(function* () {
	const catalog = Option.getOrUndefined(yield* Effect.serviceOption(CatalogPoll))
	const http = Option.getOrUndefined(yield* Effect.serviceOption(WorkflowHttp))
	const withRuntime = yield* providedRuntime
	return (
		automations: AutomationClientService,
		startRun: AutomationRunExecutorService["startRun"],
	) =>
		(input: PollTickInput): Effect.Effect<PollRearm> =>
			Effect.gen(function* () {
				const config = decodeAutomationPolling(input.pollingJson ?? undefined)
				if (input.status !== "active" || config === undefined || input.pollingJson === null) {
					return { type: "stop" } as const
				}
				const pollingJson = input.pollingJson
				const stub = automations.forAutomation(input.automationId)
				let revision = input.revision
				if (revision === undefined) {
					const details = yield* stub.getDetails()
					if (details.polling_json !== pollingJson) {
						return { type: "stop" } as const
					}
					revision = details.revision
				}
				const previous = yield* readPollState(stub, pollingJson)
				const cursor = previous?.cursor ?? null
				const settledAt = previous?.settled_at ?? previous?.at ?? 0
				const at = yield* Clock.currentTimeMillis
				const call_id = `${input.automationId}/poll:${input.scheduledAt}`
				const workspace_id = WorkspaceId.make(input.workspaceId)

				const read: Effect.Effect<
					| { readonly problem: string }
					| { readonly items: number; readonly cursor: string | null; readonly body: string }
				> = Effect.gen(function* () {
					if ("kind" in config) {
						if (catalog === undefined) {
							return { problem: "Polling is unavailable for this configuration." }
						}
						const result = yield* catalog
							.read({ call_id, workspace_id, polling: config, cursor, at })
							.pipe(Effect.option)
						if (Option.isNone(result)) {
							return { problem: "The catalog poll could not read a valid page." }
						}
						const { page } = result.value
						return { items: page.items.length, cursor: page.cursor, body: JSON.stringify(page) }
					}
					if (http === undefined) {
						return { problem: "Polling is unavailable for this configuration." }
					}
					const response = yield* withRuntime(
						http.send({
							call_id,
							workspace_id,
							large_outputs: true,
							request: {
								method: "GET",
								url: pollUrl(config.url, config.cursor_parameter, cursor),
								headers: [["accept", "application/json"]],
								...(config.credential === undefined ? {} : { credential: config.credential }),
							},
						}),
					).pipe(Effect.option)
					if (Option.isNone(response)) {
						return { problem: "The polling endpoint could not be reached." }
					}
					const page = Option.getOrUndefined(decodePollPage(response.value.output.body))
					if (page === undefined || (page.items.length > 0 && page.cursor === null)) {
						return { problem: "The polling endpoint returned an invalid page." }
					}
					return {
						items: page.items.length,
						cursor: page.cursor ?? cursor,
						body: JSON.stringify(page),
					}
				})

				const settle = (
					page: Effect.Success<typeof read>,
				): Effect.Effect<{ readonly cursor: string | null; readonly problem: string | null }> =>
					Effect.gen(function* () {
						if ("problem" in page) {
							return { cursor, problem: page.problem }
						}
						if (page.items === 0 || page.cursor === null || page.cursor === cursor) {
							return { cursor: page.cursor, problem: null }
						}
						if (utf8.encode(page.body).byteLength > MAX_AUTOMATION_DELIVERY_BODY_LENGTH) {
							return { cursor, problem: "The polling page exceeds the 64 KiB delivery limit." }
						}
						const started = yield* startRun({
							automation_id: AutomationId.make(input.automationId),
							workspace_id,
							trigger_type: "poll",
							expectedRevision: revision,
							// a poll repeated because its cursor or its run's start was lost finds the run it started
							slot_id: `poll:${settledAt}:${pollingJson}:${page.cursor}`,
							delivery: { source: "poll", body: page.body },
						}).pipe(Effect.catchCause(() => Effect.succeed({ status: "failed" as const })))
						switch (started.status) {
							case "started":
							case "duplicate":
								return { cursor: page.cursor, problem: null }
							case "at_capacity":
								return {
									cursor,
									problem: `${AUTOMATION_AT_CAPACITY} The next poll will retry.`,
								}
							default:
								return {
									cursor,
									problem: "The poll could not start a run. The next poll will retry.",
								}
						}
					})
				const settled = yield* settle(yield* read)
				yield* stub.setPollingCursor(
					POLL_STATE_KEY,
					JSON.stringify({
						polling: pollingJson,
						at,
						...settled,
						...(settled.problem === null ? {} : { settled_at: settledAt }),
					} satisfies PollState),
					revision,
				)
				return {
					type: "arm",
					dueAt: Math.max(at, input.scheduledAt) + config.every_seconds * 1000,
				} as const
			})
})
