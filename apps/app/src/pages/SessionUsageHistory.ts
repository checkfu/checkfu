import { Description, DescriptionList } from "@checkfu/ui/collection"
import { Button, Callout } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, radius, space } from "@checkfu/ui/tokens.stylex"
import { Component, Query, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Effect, Option, Schema } from "effect"
import { sessionPanels } from "../session-panel-api.ts"
import { collectionError, CollectionError } from "../effect-ui/Collection.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"
import { SessionKey, SessionUsageChanged } from "../effect-ui/SessionData.ts"
import { dollars, usd } from "../session-usage-format.ts"

const styles = stylex.create({
	stack: { display: "flex", flexDirection: "column", rowGap: space.md },
	details: {
		minWidth: 0,
		border: `1px solid ${color.border}`,
		borderRadius: radius.md,
		padding: space.lg,
	},
	summary: { cursor: "pointer", overflowWrap: "anywhere" },
})
type Receipt = Awaited<ReturnType<typeof sessionPanels.usageRequests>>["data"][number]
const Receipt = Schema.declare<Receipt>(
	(value): value is Receipt =>
		typeof value === "object" && value !== null && "id" in value && "pricing" in value,
)

class ReadUsageRequests extends Query.InfiniteService<ReadUsageRequests>()(
	"dashboard/ReadSessionUsageRequests",
	{
		args: SessionKey,
		page: Schema.Struct({
			data: Schema.Array(Receipt),
			next_page: Schema.NullOr(Schema.String),
			cursor: Schema.NullOr(Schema.String),
		}),
		items: (page) => page.data,
		key: (request) => request.id,
		cursor: Schema.String,
		next: (page, pages) =>
			Option.fromUndefinedOr(
				page.next_page === null ||
					page.next_page.trim() === "" ||
					pages.some(({ cursor }) => cursor === page.next_page)
					? undefined
					: page.next_page,
			),
		error: CollectionError,
		staleTime: 0,
		tags: [SessionUsageChanged],
	},
) {
	static readonly layer = this.toLayer(({ sessionId }, cursor) =>
		Effect.tryPromise({
			try: async (signal) => ({
				...(await sessionPanels.usageRequests(sessionId, Option.getOrUndefined(cursor), signal)),
				cursor: Option.getOrNull(cursor),
			}),
			catch: collectionError,
		}),
	)
}

const Message = UiSchema.TaggedEnum({ More: {} })
type Message = typeof Message.Type

export const SessionUsageHistory = Html.component({
	name: "SessionUsageHistory",
	props: Schema.Struct(SessionKey),
	model: Schema.Null,
	message: Message,
	restore: false,
	queries: {
		requests: { query: ReadUsageRequests, args: ({ props }) => props, restore: false },
	},
})
	.make({
		init: () => null,
		update: { More: ($) => $.loadMore("requests") },
		view: (h) => {
			const requests = valueOf(h.queries.requests)
			const problem =
				errorOf(h.queries.requests) ??
				(requests?.more._tag === "Failed" ? requests.more.error : undefined)
			return h.div.attrs(sx(styles.stack)).children(
				problem === undefined ? null : Callout(h, "error", [problem.message]),
				requests === undefined && problem === undefined
					? h.p.attr("role", "status").children("Loading requests…")
					: null,
				problem === undefined && requests?.items.length === 0
					? h.p.children("No metered requests.")
					: null,
				requests?.items.map((request) => requestDetails(h, request)),
				requests === undefined || requests.more._tag === "End"
					? null
					: Button(h, { variant: "outline", size: "sm" })
							.disabled(requests.more._tag === "Loading")
							.on("click", Message.More())
							.children("Load more requests"),
			)
		},
	})
	.pipe(Component.provide(ReadUsageRequests.layer))

function requestDetails(h: Html.H<Message>, request: Receipt) {
	const { pricing, cost } = request
	const price =
		request.status === "pending"
			? "Pending"
			: cost.type === "unknown"
				? "Cost unavailable"
				: cost.type === "cancelled_before_dispatch"
					? "Cancelled before dispatch"
					: `${cost.type === "provider_reported" ? "Reported" : "Estimated"} ${usd(cost.micro_usd)}`
	const rates = (price: {
		readonly input: number
		readonly output: number
		readonly cache_read: number
		readonly cache_write: number
	}) =>
		DescriptionList(h, [
			...Description(h, "Input", [dollars.format(price.input)]),
			...Description(h, "Output", [dollars.format(price.output)]),
			...Description(h, "Cache read", [dollars.format(price.cache_read)]),
			...Description(h, "Five minute cache write", [dollars.format(price.cache_write)]),
		])
	const usage = request.usage
	return h.details
		.key(request.id)
		.attrs(sx(styles.details))
		.children(
			h.summary
				.attrs(sx(styles.summary))
				.children(`#${request.sequence} · ${request.provider}/${request.model} · ${price}`),
			h.div.attrs(sx(styles.stack)).children(
				h.p.children(
					`Turn ${request.turn} · Started ${request.started_at}`,
					request.settled_at === null ? "" : ` · Settled ${request.settled_at}`,
				),
				h.p.children(
					usage === null
						? "Token usage unavailable."
						: `${usage.input_tokens} input; ${usage.output_tokens} output; ${usage.cache_read_input_tokens ?? 0} cache read; ${usage.cache_creation_input_tokens ?? 0} cache write tokens.`,
				),
				pricing.type === "unknown"
					? h.p.children(
							"Pricing unavailable: ",
							pricing.reason === "custom_provider"
								? "custom provider."
								: pricing.reason === "unlisted_model"
									? "model absent from the price catalog."
									: "no reliable price.",
						)
					: h.div.attrs(sx(styles.stack)).children(
							h.p.attrs(sx(ui.medium)).children("Saved prices per million tokens"),
							rates(pricing.per_million_tokens),
							pricing.tiers.map((tier) =>
								h.div
									.key(String(tier.input_tokens_above))
									.children(
										h.p.children(
											`Above ${tier.input_tokens_above.toLocaleString()} input tokens, including cached input:`,
										),
										rates(tier),
									),
							),
							pricing.image_output_per_million_tokens === null
								? null
								: h.p.children(
										`Image output: ${dollars.format(pricing.image_output_per_million_tokens)} per million tokens.`,
									),
							h.p.children(
								`One hour cache writes: ${pricing.long_cache_write_input_multiplier}× the input price. Source: ${pricing.source}.`,
							),
						),
			),
		)
}
