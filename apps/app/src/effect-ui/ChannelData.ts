import {
	catalogEntriesList,
	catalogEntriesRetrieve,
	inboundChannelsList,
	inboundChannelsListConversations,
	inboundChannelsListEvents,
	inboundChannelsRetrieve,
} from "@checkfu/sdk/fetch"
import type { FetchResult } from "@checkfu/sdk/fetch"
import { Query } from "effect/ui"
import { Effect, Schema } from "effect"
import { apiRequest, isSignedOut } from "../api.ts"
import { ChannelEntry, channelEntry, channelEventReasons } from "../channel-setup.ts"
import { CollectionError, collectionError } from "./Collection.ts"
import { valueOf } from "./query-result.ts"

const MAX_PAGES = 10

const Registration = Schema.Struct({
	status: Schema.Literals(["registered", "manual", "pending", "failed"]),
	detail: Schema.optionalKey(Schema.String),
})

export const AgentChannel = Schema.Struct({
	id: Schema.String,
	type: Schema.String,
	agent_id: Schema.String,
	/** Whether each sender gets a vault of their own, so there is none to link them to. */
	own_vaults: Schema.Boolean,
	agent_updates: Schema.Literals(["follow", "keep"]),
	refused_agent_update: Schema.optionalKey(
		Schema.Struct({ session_id: Schema.String, message: Schema.String }),
	),
	receiver_url: Schema.optionalKey(Schema.String),
	registration: Schema.optionalKey(Registration),
	setup: Schema.optionalKey(
		Schema.Struct({
			steps: Schema.Array(Schema.String),
			values: Schema.Record(Schema.String, Schema.String),
			manifest: Schema.optionalKey(
				Schema.Struct({ body: Schema.String, create_url: Schema.optionalKey(Schema.String) }),
			),
		}),
	),
})
export type AgentChannel = typeof AgentChannel.Type

const agentChannel = ({
	id,
	type,
	agent_id,
	sender_vaults,
	agent_updates,
	refused_agent_update: refused,
	receiver_url,
	registration,
	setup,
}: FetchResult<"inboundChannels.retrieve">): AgentChannel => ({
	id,
	type,
	agent_id,
	own_vaults: sender_vaults !== undefined,
	agent_updates,
	...(refused === undefined
		? {}
		: { refused_agent_update: { session_id: refused.session_id, message: refused.message } }),
	...(receiver_url === undefined ? {} : { receiver_url }),
	...(registration === undefined ? {} : { registration }),
	...(setup === undefined
		? {}
		: {
				setup: {
					steps: setup.steps,
					values: setup.values,
					...(setup.manifest === undefined
						? {}
						: {
								manifest: {
									body: setup.manifest.body,
									...(setup.manifest.create_url === undefined
										? {}
										: { create_url: setup.manifest.create_url }),
								},
							}),
				},
			}),
})

const Activity = Schema.NullOr(
	Schema.Struct({ session_id: Schema.String, last_activity_at: Schema.String }),
)

const conversationPage = (channel_id: string, limit: number, signal: AbortSignal, page?: string) =>
	apiRequest(inboundChannelsListConversations, {
		path: { channel_id },
		query: { limit, ...(page === undefined ? {} : { page }) },
		signal,
	})

const ChannelActivity = Schema.Union([
	Schema.Literals(["empty", "partial", "unavailable"]),
	Schema.Struct({ latest: Schema.String }),
])

// Conversations are ordered by identity. Only a complete scan establishes the latest message.
const channelActivity = async (
	id: string,
	signal: AbortSignal,
): Promise<typeof ChannelActivity.Type> => {
	let latest: string | undefined
	let page: string | undefined
	try {
		for (let round = 0; round < 2; round++) {
			const { data, next_page } = await conversationPage(id, 100, signal, page)
			for (const { last_activity_at } of data) {
				const at = String(last_activity_at)
				if (latest === undefined || at > latest) {
					latest = at
				}
			}
			if (next_page === null) {
				return latest === undefined ? "empty" : { latest }
			}
			page = next_page
		}
	} catch (error) {
		if (isSignedOut(error) || signal.aborted) {
			throw error
		}
	}
	return latest === undefined ? "unavailable" : "partial"
}

export class ListChannelEntries extends Query.Service<ListChannelEntries>()(
	"dashboard/ListChannelEntries",
	{ success: Schema.Array(ChannelEntry), error: CollectionError, staleTime: "Infinity" },
) {
	static readonly layer = this.toLayer(() =>
		Effect.gen(function* () {
			const summaries: Array<{ readonly id: string }> = []
			let page: string | undefined
			for (let round = 0; round < MAX_PAGES; round++) {
				const listed = yield* Effect.tryPromise({
					try: (signal) =>
						apiRequest(catalogEntriesList, {
							query: { kind: "channel", limit: 100, ...(page === undefined ? {} : { page }) },
							signal,
						}),
					catch: collectionError,
				})
				summaries.push(...listed.data)
				if (listed.next_page === null) {
					break
				}
				page = listed.next_page
			}
			return yield* Effect.forEach(
				summaries,
				({ id }) =>
					Effect.tryPromise({
						try: async (signal) =>
							channelEntry(
								await apiRequest(catalogEntriesRetrieve, {
									path: { catalog_entry_id: id },
									signal,
								}),
							),
						catch: collectionError,
					}),
				{ concurrency: 6 },
			)
		}),
	)
}

/** A custom channel is a bridge of the caller's own, so the catalog has no entry to ask for. */
export const channelEntryArgs = (type: string) => (type === "custom" ? undefined : { id: type })

export class GetChannelEntry extends Query.Service<GetChannelEntry>()("dashboard/GetChannelEntry", {
	args: { id: Schema.String },
	success: ChannelEntry,
	error: CollectionError,
	staleTime: "Infinity",
}) {
	static readonly layer = this.toLayer(({ id }) =>
		Effect.tryPromise({
			try: async (signal) =>
				channelEntry(
					await apiRequest(catalogEntriesRetrieve, { path: { catalog_entry_id: id }, signal }),
				),
			catch: collectionError,
		}),
	)
}

const ChannelRow = Schema.Struct({
	id: Schema.String,
	type: Schema.String,
	registration: Schema.optionalKey(Registration),
	stepsLeft: Schema.Boolean,
	activity: ChannelActivity,
})

export class ListAgentChannels extends Query.Service<ListAgentChannels>()(
	"dashboard/ListAgentChannels",
	{
		args: { agent: Schema.String },
		success: Schema.Struct({ rows: Schema.Array(ChannelRow), complete: Schema.Boolean }),
		error: CollectionError,
		staleTime: 0,
	},
) {
	static readonly layer = this.toLayer(({ agent }) =>
		Effect.gen(function* () {
			const channels: Array<FetchResult<"inboundChannels.retrieve">> = []
			let page: string | undefined
			for (let round = 0; round < MAX_PAGES; round++) {
				const listed = yield* Effect.tryPromise({
					try: (signal) =>
						apiRequest(inboundChannelsList, {
							query: { limit: 100, ...(page === undefined ? {} : { page }) },
							signal,
						}),
					catch: collectionError,
				})
				channels.push(...listed.data.filter(({ agent_id }) => agent_id === agent))
				page = listed.next_page ?? undefined
				if (page === undefined) {
					break
				}
			}
			const rows = yield* Effect.forEach(
				channels,
				({ id, type, registration, setup }) =>
					Effect.tryPromise({
						try: (signal) => channelActivity(id, signal),
						catch: collectionError,
					}).pipe(
						Effect.map((activity) => ({
							id,
							type,
							...(registration === undefined ? {} : { registration }),
							stepsLeft: (setup?.steps.length ?? 0) > 0,
							activity,
						})),
					),
				{ concurrency: 4 },
			)
			return { rows, complete: page === undefined }
		}),
	)
}

export class GetAgentChannel extends Query.Service<GetAgentChannel>()("dashboard/GetAgentChannel", {
	args: { id: Schema.String },
	success: AgentChannel,
	error: CollectionError,
	staleTime: 0,
}) {
	static readonly layer = this.toLayer(({ id }) =>
		Effect.tryPromise({
			try: async (signal) =>
				agentChannel(
					await apiRequest(inboundChannelsRetrieve, { path: { channel_id: id }, signal }),
				),
			catch: collectionError,
		}),
	)
}

/** Polls a channel for its first conversation while its watcher is shown and the tab is visible. */
export class WatchFirstMessage extends Query.Service<WatchFirstMessage>()(
	"dashboard/WatchFirstMessage",
	{
		args: { id: Schema.String, attempt: Schema.Finite },
		success: Activity,
		error: CollectionError,
		staleTime: 0,
		refetchInterval: (result) =>
			result._tag === "Success" && valueOf(result) === null ? "3 seconds" : undefined,
	},
) {
	static readonly layer = this.toLayer(({ id }) =>
		Effect.tryPromise({
			try: async (signal) => {
				const { data } = await conversationPage(id, 1, signal)
				const first = data[0]
				return first === undefined
					? null
					: { session_id: first.session_id, last_activity_at: String(first.last_activity_at) }
			},
			catch: collectionError,
		}),
	)
}

const FAILURE_LOOKBACK = 20
const DeliveryFailure = Schema.NullOr(
	Schema.Struct({ why: Schema.optionalKey(Schema.String), created_at: Schema.String }),
)

/** The channel's newest reply or failure, when it is a failure: a later reply clears it. */
export class LatestDeliveryFailure extends Query.Service<LatestDeliveryFailure>()(
	"dashboard/LatestChannelDeliveryFailure",
	{ args: { id: Schema.String }, success: DeliveryFailure, error: CollectionError, staleTime: 0 },
) {
	static readonly layer = this.toLayer(({ id }) =>
		Effect.tryPromise({
			try: async (signal) => {
				const { data } = await apiRequest(inboundChannelsListEvents, {
					path: { channel_id: id },
					query: { limit: FAILURE_LOOKBACK },
					signal,
				})
				const latest = data.find(({ outcome }) => outcome === "replied" || outcome === "failed")
				return latest?.outcome === "failed"
					? {
							...(latest.reason === undefined ? {} : { why: channelEventReasons[latest.reason] }),
							created_at: String(latest.created_at),
						}
					: null
			},
			catch: collectionError,
		}),
	)
}
