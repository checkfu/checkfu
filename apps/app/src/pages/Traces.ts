import { otelExportersList, otelExportersTest } from "@checkfu/sdk/fetch"
import { DataTable, PageHeader } from "@checkfu/ui/collection"
import { Button, Callout } from "@checkfu/ui/controls"
import { Command, Component, Head, Query, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Effect, Schema } from "effect"
import { apiRequest, errorMessage } from "../api.ts"
import { CollectionError, collectionError } from "../effect-ui/Collection.ts"
import { errorOf, listOf } from "../effect-ui/query-result.ts"

const Updated = Query.Tag("dashboard/TraceExporters")
const Destination = Schema.Struct({
	id: Schema.String,
	name: Schema.String,
	host: Schema.String,
	enabled: Schema.Boolean,
	rate: Schema.Finite,
	delivery: Schema.NullOr(
		Schema.Struct({
			status: Schema.Literals(["retrying", "failed", "delivered"]),
			attempt: Schema.Int,
			http_status: Schema.NullOr(Schema.Int),
			at: Schema.Finite,
		}),
	),
})
class ReadExporters extends Query.Service<ReadExporters>()("dashboard/ReadExporters", {
	args: {},
	success: Schema.Array(Destination),
	error: CollectionError,
	tags: [Updated],
	staleTime: 0,
}) {
	static readonly layer = this.toLayer(() =>
		Effect.tryPromise({
			try: async (signal) =>
				(await apiRequest(otelExportersList, { signal })).data.map((row) => ({
					id: row.id,
					name: row.name,
					host: new URL(row.endpoint).host,
					enabled: row.enabled,
					rate: row.sample_rate,
					delivery: row.last_delivery,
				})),
			catch: collectionError,
		}),
	)
}
const Message = UiSchema.TaggedEnum({
	Refresh: {},
	Test: { id: Schema.String, name: Schema.String },
	Sent: {},
	Failed: { message: Schema.String },
})
const TestState = UiSchema.TaggedEnum({
	Idle: {},
	Sending: { id: Schema.String },
	Failed: { message: Schema.String },
})
const deliveryLabels = { retrying: "Retrying", failed: "Failed", delivered: "Delivered" }

class Probe extends Command.Service<Probe>()("dashboard/ProbeExporter", {
	args: { id: Schema.String, name: Schema.String },
	success: Message,
	invalidates: () => [Updated],
}) {
	static readonly layer = this.toLayer(({ id, name }) =>
		Effect.promise(async (signal) => {
			try {
				await apiRequest(otelExportersTest, { path: { exporter_id: id }, signal })
				return Message.Sent()
			} catch (error) {
				return Message.Failed({ message: `Test of ${name}: ${errorMessage(error)}` })
			}
		}),
	)
}
class Refresh extends Command.Service<Refresh>()("dashboard/RefreshExporters", {
	args: {},
	invalidates: () => [Updated],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}
export const Traces = Html.component({
	name: "Traces",
	props: Schema.Struct({}),
	model: Schema.Struct({ test: TestState }),
	message: Message,
	restore: false,
	queries: { exporters: { query: ReadExporters, args: () => ({}) } },
})
	.make({
		head: () => [Head.title("Traces · Checkfu")],
		init: () => ({ test: TestState.Idle() }),
		update: {
			Refresh: ($) => $.run(Refresh.make({})),
			Test: ($, { id, name }) =>
				$.model.test._tag === "Sending"
					? $.model
					: $.evolve({ test: TestState.Sending({ id }) }).run(Probe.make({ id, name })),
			Sent: ($) => $.evolve({ test: TestState.Idle() }),
			Failed: ($, { message }) => $.evolve({ test: TestState.Failed({ message }) }),
		},
		view: (h, { test }) => {
			const rows = listOf(h.queries.exporters, (rows) => rows)
			const error = errorOf(h.queries.exporters)
			return h.div.children(
				PageHeader(h, {
					title: "Traces",
					focus: true,
					actions: [
						Button(h, { variant: "outline" }).on("click", Message.Refresh()).children("Refresh"),
					],
				}),
				error === undefined ? null : Callout(h, "error", [error.message]),
				test._tag === "Failed" ? Callout(h, "error", [test.message]) : null,
				rows === undefined
					? error === undefined
						? h.p.attr("role", "status").children("Loading trace exporters…")
						: null
					: rows.length === 0
						? h.p.children(
								"No trace exporters. To send completed turns to a collector, run ",
								h.code.children("checkfu otel-exporters create --help"),
								".",
							)
						: DataTable(h, {
								label: "Trace exporters",
								stackOnSmall: true,
								rows,
								rowKey: (row) => row.id,
								empty: "No trace exporters.",
								columns: [
									{ key: "name", heading: "Exporter", cell: (row) => row.name },
									{ key: "host", heading: "Collector", cell: (row) => row.host },
									{
										key: "sample",
										heading: "Sampling",
										cell: (row) =>
											row.enabled ? Number((row.rate * 100).toPrecision(6)) + "%" : "Off",
									},
									{
										key: "last",
										heading: "Last delivery",
										cell: ({ delivery }) =>
											delivery === null
												? "No attempts"
												: deliveryLabels[delivery.status] +
													" · attempt " +
													delivery.attempt +
													(delivery.http_status === null ? "" : " · HTTP " + delivery.http_status),
									},
									{
										key: "when",
										heading: "Attempted",
										cell: ({ delivery }) =>
											delivery === null ? "—" : new Date(delivery.at).toLocaleString(),
									},
									{
										key: "test",
										heading: "Test",
										cell: ({ id, name }) =>
											Button(h, { size: "sm", variant: "outline" })
												.disabled(test._tag === "Sending")
												.on("click", Message.Test({ id, name }))
												.children(
													test._tag === "Sending" && test.id === id ? "Sending…" : "Send test",
												),
									},
								],
							}),
			)
		},
	})
	.pipe(Component.provide([ReadExporters.layer, Probe.layer, Refresh.layer]))
