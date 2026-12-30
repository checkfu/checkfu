import { ReadRole, mayWrite } from "../effect-ui/WorkspaceRole.ts"
import { sessionsOutputsHistory } from "@checkfu/sdk/fetch"
import { sx } from "@checkfu/ui/sx"
import { color, font, radius, space } from "@checkfu/ui/tokens.stylex"
import { Component, Query, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Effect, Schema } from "effect"
import { apiRequest } from "../api.ts"
import { automationRunFilesAnchor } from "../automation-run-path.ts"
import { FocusFragmentTarget } from "../effect-ui/FocusOnMount.ts"
import { withAnchor } from "../effect-ui/Navigation.ts"
import { ReadRunSessionStatus } from "../effect-ui/AutomationRunSessionReads.ts"
import { CollectionError, collectionError } from "../effect-ui/Collection.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"
import {
	LatestOutputs,
	ReadOutputs,
	SessionKey,
	SessionOutputsChanged,
} from "../effect-ui/SessionData.ts"
import type { JsonSessionOutputs } from "../session-details-api.ts"
import { loadingPart } from "../effect-ui/loadingPart.ts"

const SessionOutput = Component.lazy("SessionOutput", () =>
	import("./SessionOutput.ts").then((module) => module.SessionOutput),
)
const styles = stylex.create({
	files: { border: `1px solid ${color.border}`, borderRadius: radius.lg, padding: space.xl },
	summary: { cursor: "pointer", fontSize: font.sm, fontWeight: 500 },
	fileBody: { paddingTop: space.lg },
})
const Message = UiSchema.TaggedEnum({ Toggle: { open: Schema.Boolean } })

class ReadRunOutputs extends Query.Service<ReadRunOutputs>()("dashboard/ReadRunOutputs", {
	args: SessionKey,
	success: LatestOutputs,
	error: CollectionError,
	staleTime: 0,
	tags: [SessionOutputsChanged],
}) {
	static readonly layer = this.toLayer(({ sessionId }) =>
		Effect.tryPromise({
			try: async (signal): Promise<JsonSessionOutputs> => {
				const {
					data: [capture],
				} = await apiRequest(sessionsOutputsHistory, {
					path: { session_id: sessionId },
					query: { order: "asc", limit: 1 },
					signal,
				})
				return capture?.turn === 1
					? { ...capture, type: "session_outputs" }
					: {
							type: "session_outputs",
							session_id: sessionId,
							turn: 0,
							status: "none",
							reason: null,
							files: [],
							skipped: [],
							recorded_at: null,
						}
			},
			catch: collectionError,
		}),
	)
}

export const AutomationRunFiles = Html.component({
	name: "AutomationRunFiles",
	props: Schema.Struct({
		...SessionKey,
		runHref: Schema.String,
		expectCapture: Schema.optionalKey(Schema.Boolean),
		step: Schema.optionalKey(Schema.String),
	}),
	model: Schema.Boolean,
	message: Message,
	restore: false,
	queries: {
		role: { query: ReadRole, args: () => ({ visit: 0 }), restore: false },
		runOutput: {
			query: ReadRunOutputs,
			args: ({ model, props: { sessionId, step } }) =>
				model && step === undefined ? { sessionId } : undefined,
			dropPrevious: true,
		},
		stepOutput: {
			query: ReadOutputs,
			args: ({ model, props: { sessionId, step } }) =>
				model && step !== undefined ? { sessionId } : undefined,
			dropPrevious: true,
		},
		activity: {
			query: ReadRunSessionStatus,
			args: ({ model, props: { sessionId, step } }) =>
				model && step !== undefined ? { sessionId } : undefined,
			dropPrevious: true,
		},
	},
})
	.make({
		init: ({ props }) =>
			typeof window !== "undefined" &&
			window.location.hash === `#${encodeURIComponent(automationRunFilesAnchor(props.sessionId))}`,
		update: { Toggle: (_, { open }) => open },
		view: (h, open) => {
			const { sessionId, step, expectCapture, runHref } = h.props
			const anchor = automationRunFilesAnchor(sessionId)
			const isStep = step !== undefined
			const output = isStep ? h.queries.stepOutput : h.queries.runOutput
			const title = step === undefined ? "Saved files" : `Saved files from ${step}`
			return h.details
				.attrs({
					"aria-label": step === undefined ? "Saved run files" : title,
					open: open ? "" : undefined,
					...sx(styles.files),
				})
				.on("toggle", ({ open }) => Message.Toggle({ open }))
				.children(
					h.summary
						.attrs({ id: anchor, ...sx(styles.summary) })
						.onMount(FocusFragmentTarget({ anchor }))
						.children(title),
					!open
						? null
						: h.div.attrs(sx(styles.fileBody)).children(
								SessionOutput(h, {
									props: {
										writable: mayWrite(h.queries.role),
										sessionId,
										from: withAnchor(runHref, anchor),
										turn: isStep
											? (valueOf(h.queries.activity)?.captureTurn ?? 0)
											: expectCapture
												? 1
												: 0,
										recovery: 0,
										output: valueOf(output),
										problem: errorOf(output),
										waiting: output.waiting,
										heading: null,
										showHistory: isStep,
									},
									fallback: (result) => loadingPart(h, result, "saved files"),
								}),
							),
				)
		},
	})
	.pipe(
		Component.provide([
			ReadRole.layer,
			ReadRunOutputs.layer,
			ReadOutputs.layer,
			ReadRunSessionStatus.layer,
		]),
	)
