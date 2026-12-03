import { Component } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Schema } from "effect"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"
import { ReadOutputs, SessionKey } from "../effect-ui/SessionData.ts"
import { SessionOutput } from "./SessionOutput.ts"

export const AutomationRunFiles = Html.component({
	name: "AutomationRunFiles",
	props: Schema.Struct({ ...SessionKey, turn: Schema.Int }),
	model: Schema.Null,
	message: Schema.Never,
	restore: false,
	queries: {
		output: {
			query: ReadOutputs,
			args: ({ props: { sessionId } }) => ({ sessionId }),
			dropPrevious: true,
		},
	},
})
	.make({
		init: () => null,
		update: {},
		view: (h) =>
			SessionOutput(h, {
				props: {
					...h.props,
					recovery: 0,
					output: valueOf(h.queries.output),
					problem: errorOf(h.queries.output),
					waiting: h.queries.output.waiting,
					heading: null,
				},
			}),
	})
	.pipe(Component.provide(ReadOutputs.layer))
