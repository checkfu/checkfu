import * as stylex from "@stylexjs/stylex"
import { ui } from "@checkfu/ui/layout-styles"
import { color, font, radius, space } from "@checkfu/ui/tokens.stylex"
import { Button } from "@checkfu/ui/button"
import { Callout } from "@checkfu/ui/callout"
import type { JsonSession } from "@checkfu/sdk/client"
import type { ModelPricingSnapshot } from "@checkfu/sdk/ModelUsageLedger"
import { useInfiniteQuery, useQuery } from "@tanstack/react-query"
import { useState } from "react"
import { checkfu, errorMessage } from "../api.ts"
import { usageRequestsKey } from "../queries.ts"
import { providerReceiptScope } from "../session-usage-format.ts"

const styles = stylex.create({
	section: {
		marginBottom: space.xxl,
		display: "flex",
		flexDirection: "column",
		rowGap: space.lg,
		borderRadius: radius.lg,
		borderStyle: "solid",
		borderWidth: 1,
		borderColor: color.border,
		padding: space.xl,
		fontSize: font.sm,
		lineHeight: "1.25rem",
	},
	toolbar: {
		display: "flex",
		flexWrap: "wrap",
		alignItems: "center",
		justifyContent: "space-between",
		gap: space.md,
	},
	row: {
		display: "flex",
		gap: space.md,
	},
	stack: {
		display: "flex",
		flexDirection: "column",
		rowGap: space.lg,
	},
	details: {
		minWidth: "0",
		borderRadius: radius.md,
		borderStyle: "solid",
		borderWidth: 1,
		borderColor: color.border,
		padding: space.lg,
	},
	summary: {
		cursor: "pointer",
		overflowWrap: "break-word",
	},
	requestUsage: {
		marginTop: space.lg,
		display: "flex",
		flexDirection: "column",
		rowGap: space.lg,
		fontSize: font.xs,
		lineHeight: "1rem",
	},
	savedPrices: {
		display: "flex",
		flexDirection: "column",
		rowGap: space.md,
	},
	facts: {
		display: "grid",
		gridTemplateColumns: "auto 1fr",
		columnGap: space.xl,
		rowGap: space.xs,
	},
	body: {
		display: "contents",
	},
	definition: {
		fontVariantNumeric: "tabular-nums",
	},
})

const dollars = new Intl.NumberFormat("en-US", {
	style: "currency",
	currency: "USD",
	maximumFractionDigits: 6,
})
const usd = (micro: number) => dollars.format(micro / 1_000_000)
type Receipt = Awaited<ReturnType<typeof checkfu.sessions.usageRequests>>["data"][number]
type RecordedUsage = Awaited<ReturnType<typeof checkfu.sessions.usage>>

export function SessionUsage({
	session,
}: {
	readonly session: Pick<JsonSession, "id" | "status" | "archived_at">
}) {
	const [expanded, setExpanded] = useState(false)
	const summary = useQuery({
		queryKey: ["sessions", "usage", session.id],
		queryFn: ({ signal }) => checkfu.sessions.usage(session.id, signal),
		refetchInterval: session.status === "running" && session.archived_at === null ? 5000 : false,
		retry: false,
	})
	const history = useInfiniteQuery({
		queryKey: usageRequestsKey(session.id),
		initialPageParam: undefined as string | undefined,
		queryFn: ({ signal, pageParam }) =>
			checkfu.sessions.usageRequests(session.id, pageParam, signal),
		getNextPageParam: (page) => page.next_page ?? undefined,
		enabled: expanded,
		retry: false,
	})
	const data = summary.data
	const requests = history.data?.pages.flatMap((page) => page.data)
	return (
		<section aria-label="Model usage" {...stylex.props(styles.section)}>
			<div {...stylex.props(styles.toolbar)}>
				<div>
					<h2 {...stylex.props(ui.medium)}>Model usage</h2>
					<UsageTotal data={data} pending={summary.isPending} />
				</div>
				<div {...stylex.props(styles.row)}>
					<Button
						variant="ghost"
						size="sm"
						aria-expanded={expanded}
						onClick={() => setExpanded(!expanded)}
					>
						{expanded ? "Hide requests" : "Show requests"}
					</Button>
					<Button
						variant="ghost"
						size="sm"
						disabled={summary.isFetching || (expanded && history.isFetching)}
						onClick={() => {
							void summary.refetch()
							if (expanded) {
								void history.refetch()
							}
						}}
					>
						Refresh usage
					</Button>
				</div>
			</div>
			{data === undefined ? null : <RecordingScope data={data} />}
			{summary.error === null ? null : (
				<Callout tone="error">{errorMessage(summary.error)}</Callout>
			)}
			{!expanded ? null : (
				<div {...stylex.props(styles.stack)}>
					{history.error === null ? null : (
						<Callout tone="error">{errorMessage(history.error)}</Callout>
					)}
					<RequestList requests={requests} pending={history.isPending} />
					{history.hasNextPage ? (
						<Button
							variant="outline"
							size="sm"
							disabled={history.isFetching}
							onClick={() => void history.fetchNextPage({ cancelRefetch: false })}
						>
							Load more requests
						</Button>
					) : null}
				</div>
			)}
		</section>
	)
}

function RequestList({
	requests,
	pending,
}: {
	readonly requests: ReadonlyArray<Receipt> | undefined
	readonly pending: boolean
}) {
	if (pending) {
		return <p role="status">Loading requests…</p>
	}
	if (requests === undefined) {
		return null
	}
	if (requests.length === 0) {
		return <p>No recorded requests.</p>
	}
	return requests.map((request) => <RequestDetails key={request.id} request={request} />)
}

function UsageTotal({
	data,
	pending,
}: {
	readonly data: RecordedUsage | undefined
	readonly pending: boolean
}) {
	if (data === undefined) {
		return <p role="status">{pending ? "Loading usage…" : "Usage unavailable."}</p>
	}
	return (
		<p>
			{data.known_cost_micro_usd === null
				? "Cost unavailable"
				: `Known subtotal ${usd(data.known_cost_micro_usd)}`}
			{` · ${data.requests_started} recorded requests`}
		</p>
	)
}

function RecordingScope({ data }: { readonly data: RecordedUsage }) {
	return (
		<p {...stylex.props(ui.caption)}>
			{data.requests_started === 0
				? "No model requests have been recorded for this session."
				: `Recording since ${data.recorded_since ?? "the first recorded request"}. ${data.requests_started - data.requests_settled} pending; ${data.unpriced_requests} unpriced; ${data.unreported_usage_requests} without reported token usage.`}{" "}
			The subtotal excludes pending and unpriced requests, earlier usage, infrastructure and tool
			charges. Estimates use the price saved with each request. {providerReceiptScope}
		</p>
	)
}

function RequestDetails({ request }: { readonly request: Receipt }) {
	const price =
		request.status === "pending"
			? "Pending"
			: request.cost.type === "unknown"
				? "Cost unavailable"
				: request.cost.type === "cancelled_before_dispatch"
					? "Cancelled before dispatch"
					: `${request.cost.type === "provider_reported" ? "Reported" : "Estimated"} ${usd(request.cost.micro_usd)}`
	return (
		<details {...stylex.props(styles.details)}>
			<summary {...stylex.props(styles.summary)}>
				#{request.sequence} · {request.provider}/{request.model} · {price}
			</summary>
			<div {...stylex.props(styles.requestUsage)}>
				<p>
					Turn {request.turn} · Started {request.started_at}
					{request.settled_at === null ? "" : ` · Settled ${request.settled_at}`}
				</p>
				<p>
					{request.usage === null
						? "Token usage unavailable."
						: `${request.usage.input_tokens} input; ${request.usage.output_tokens} output; ${request.usage.cache_read_input_tokens ?? 0} cache read; ${request.usage.cache_creation_input_tokens ?? 0} cache write tokens.`}
				</p>
				<PricingDetails pricing={request.pricing} />
			</div>
		</details>
	)
}

function PricingDetails({ pricing }: { readonly pricing: ModelPricingSnapshot }) {
	if (pricing.type === "unknown") {
		return (
			<p>
				Pricing unavailable:{" "}
				{pricing.reason === "custom_provider"
					? "custom provider"
					: pricing.reason === "unlisted_model"
						? "model absent from the price catalog"
						: "no reliable price"}
				.
			</p>
		)
	}
	return (
		<div {...stylex.props(styles.savedPrices)}>
			<p {...stylex.props(ui.medium)}>Saved prices per million tokens</p>
			<Rates rates={pricing.per_million_tokens} />
			{pricing.tiers.map((tier) => (
				<div key={tier.input_tokens_above}>
					<p>
						Above {tier.input_tokens_above.toLocaleString()} input tokens, including cached input:
					</p>
					<Rates rates={tier} />
				</div>
			))}
			{pricing.image_output_per_million_tokens === null ? null : (
				<p>
					Image output: {dollars.format(pricing.image_output_per_million_tokens)} per million
					tokens.
				</p>
			)}
			<p>
				One hour cache writes: {pricing.long_cache_write_input_multiplier}× the input price. Source:{" "}
				{pricing.source}.
			</p>
		</div>
	)
}

function Rates({
	rates,
}: {
	readonly rates: {
		readonly input: number
		readonly output: number
		readonly cache_read: number
		readonly cache_write: number
	}
}) {
	return (
		<dl {...stylex.props(styles.facts)}>
			{(
				[
					["Input", rates.input],
					["Output", rates.output],
					["Cache read", rates.cache_read],
					["Five minute cache write", rates.cache_write],
				] as const
			).map(([name, amount]) => (
				<div key={name} {...stylex.props(styles.body)}>
					<dt {...stylex.props(ui.muted)}>{name}</dt>
					<dd {...stylex.props(styles.definition)}>{dollars.format(amount)}</dd>
				</div>
			))}
		</dl>
	)
}
