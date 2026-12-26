import { CopyButton } from "@checkfu/ui/clipboard"
import { Button, Callout, Field, Select } from "@checkfu/ui/controls"
import { timeAgo } from "@checkfu/ui/format"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { radius, space, color } from "@checkfu/ui/tokens.stylex"
import { Command, Component, UiSchema } from "effect/ui"
import { Html, HtmlCommand } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Effect, Schema } from "effect"
import {
	AgentId,
	ListProfiles,
	ListVersions,
	RefreshVersions,
} from "../effect-ui/AgentVersionData.ts"
import { agentsRollback } from "@checkfu/sdk/fetch"
import { apiRequest, errorMessage } from "../api.ts"
import { GetRunningExperiment } from "../effect-ui/AgentExperimentRead.ts"
import { GetAgent } from "../effect-ui/AgentReads.ts"
import { CatalogChanged, routeLink } from "../effect-ui/Collection.ts"
import { retryButton } from "../effect-ui/RetryButton.ts"
import { FocusOnMount } from "../effect-ui/FocusOnMount.ts"
import { hrefWith, Navigate } from "../effect-ui/Navigation.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"

const Comparison = Component.lazy("AgentVersionComparison", () =>
	import("./AgentVersionComparison.ts").then(
		({ AgentVersionComparison }) => AgentVersionComparison,
	),
)

const styles = stylex.create({
	panel: {
		display: "grid",
		rowGap: space.md,
		borderWidth: 1,
		borderStyle: "solid",
		borderColor: color.border,
		borderRadius: radius.lg,
		padding: space.lg,
	},
	list: { listStyle: "none", margin: 0, padding: 0, maxWidth: "29rem" },
	viewing: { fontWeight: 600 },
	compare: { maxWidth: "18rem" },
	compareControls: { display: "flex", flexWrap: "wrap", alignItems: "end", gap: space.md },
	row: {
		display: "flex",
		alignItems: "center",
		justifyContent: "space-between",
		flexWrap: "wrap",
		gap: space.sm,
		paddingBlock: space.sm,
	},
	footer: { justifySelf: "start" },
})

// The current version opens as the live agent, which can be edited and archived; an older one is a read-only revision.
const revisionHref = (
	id: string,
	version: number,
	compare?: number,
	from?: string,
	head?: number,
) =>
	hrefWith(`/agents/${encodeURIComponent(id)}`, {
		version: version === head ? undefined : version,
		compare,
		view: compare === undefined ? "versions" : undefined,
		from,
	})
const CompareSelect = Html.ref("AgentVersionHistory.compare", "select")

const Versions = { version: Schema.Finite, to_version: Schema.Finite }
const State = UiSchema.TaggedEnum({
	Idle: {},
	Review: Versions,
	Saving: Versions,
	Failed: { error: Schema.String },
	Saved: { version: Schema.Finite },
})
const Message = UiSchema.TaggedEnum({
	Review: Versions,
	Cancel: {},
	Confirm: {},
	Failed: { error: Schema.String },
	Saved: { version: Schema.Finite },
	Open: { href: Schema.String },
	Compare: { value: Schema.String },
	Older: {},
	Retry: {},
})
type Message = typeof Message.Type

class Rollback extends Command.Service<Rollback>()("dashboard/RollbackAgent", {
	args: { id: Schema.String, ...Versions },
	success: Message,
	invalidates: ({ id }) => [GetAgent.entry({ id }), CatalogChanged],
}) {
	static readonly layer = this.toLayer(({ id, version, to_version }) =>
		Effect.promise(async (signal) => {
			try {
				const restored = await apiRequest(agentsRollback, {
					path: { agent_id: id },
					body: { version, to_version },
					signal,
				})
				return Message.Saved({ version: restored.version })
			} catch (error) {
				return Message.Failed({ error: errorMessage(error) })
			}
		}),
	)
}

export const AgentVersionHistory = Html.component({
	name: "AgentVersionHistory",
	props: Schema.Struct({
		...AgentId.fields,
		archived: Schema.Boolean,
		version: Schema.Finite,
		compare: Schema.optionalKey(Schema.Finite),
		from: Schema.optional(Schema.String),
	}),
	model: State,
	message: Message,
	restore: false,
	queries: {
		profiles: { query: ListProfiles, args: ({ props: { id } }) => ({ id }) },
		versions: { query: ListVersions, args: ({ props: { id } }) => ({ id }) },
		experiment: {
			query: GetRunningExperiment,
			args: ({ props: { id, archived }, queries }) =>
				!archived && (valueOf(queries.versions)?.items[0]?.version ?? 0) > 1 ? { id } : undefined,
		},
	},
})
	.make({
		init: ($) =>
			$.props.compare === undefined || $.props.compare === $.props.version
				? State.Idle()
				: $.set(State.Idle()).run(HtmlCommand.focus(CompareSelect, () => Component.noop)),
		update: {
			Review: ($, { version, to_version }) =>
				$.model._tag === "Saving" || $.props.archived
					? $.model
					: State.Review({ version, to_version }),
			Cancel: ($) => ($.model._tag === "Review" ? State.Idle() : $.model),
			Confirm: ($) => {
				if ($.model._tag !== "Review" || $.props.archived) {
					return $.model
				}
				const { version, to_version } = $.model
				return $.set(State.Saving({ version, to_version })).run(
					Rollback.make({ id: $.props.id, version, to_version }),
				)
			},
			Failed: (_, { error }) => State.Failed({ error }),
			Saved: ($, { version }) =>
				$.set(State.Saved({ version })).run(
					Navigate.make({
						href: revisionHref($.props.id, version, undefined, $.props.from, version),
					}),
				),
			Open: ($, { href }) => $.run(Navigate.make({ href })),
			Compare: ($, { value }) => {
				const target = Number(value)
				const { id, version, from } = $.props
				const items = valueOf($.queries.versions)?.items
				const head = items?.[0]?.version
				if (value === "") {
					return $.run(Navigate.make({ href: revisionHref(id, version, undefined, from, head) }))
				}
				return target !== version && items?.some((item) => item.version === target) === true
					? $.run(Navigate.make({ href: revisionHref(id, version, target, from, head) }))
					: $.model
			},
			Older: ($) => $.loadMore("versions"),
			Retry: ($) =>
				valueOf($.queries.versions)?.more._tag === "Failed"
					? $.loadMore("versions")
					: $.run(RefreshVersions.make({ id: $.props.id })),
		},
		view: (h, state) => {
			const { id, version: selected, compare, from } = h.props
			const profiles = valueOf(h.queries.profiles) ?? []
			const page = valueOf(h.queries.versions)
			const more = page?.more
			const error =
				errorOf(h.queries.versions) ?? (more?._tag === "Failed" ? more.error : undefined)
			const head = page?.items[0]?.version
			const experiment = valueOf(h.queries.experiment) ?? null
			const nameOf = (version: number) =>
				`Version ${version}${
					version === experiment?.candidate
						? " (in an experiment)"
						: version === (experiment?.baseline ?? head)
							? " (current)"
							: ""
				}`
			const target = compare === selected ? undefined : compare
			const choices =
				page?.items.map(({ version }) => version).filter((version) => version !== selected) ?? []
			if (target !== undefined && !choices.includes(target)) {
				choices.push(target)
			}
			return h.section
				.attrs({
					"aria-label": "Agent version history",
					...sx(styles.panel),
				})
				.children(
					errorOf(h.queries.profiles) !== undefined
						? Callout(h, "error", ["Could not load agent profiles."])
						: profiles.length === 0
							? null
							: h.section.attr("aria-label", "Agent profiles").children(
									h.h3.attrs(sx(ui.caption)).children("Profiles"),
									h.ul.attrs(sx(styles.list)).children(
										profiles.map(({ name, version, generation, follow }) => {
											const href = revisionHref(id, version, undefined, from, head)
											return h.li
												.key(name)
												.attrs(sx(styles.row))
												.children(
													h.strong.children(name),
													h.span
														.attrs(sx(ui.caption))
														.children(
															`${follow === "latest" ? "Follows latest" : "Fixed"} · generation ${generation}`,
														),
													routeLink<Message>(h, href, Message.Open({ href }))
														.attrs(sx(ui.underlined))
														.children(`v${version}`),
												)
										}),
									),
								),
					choices.length === 0
						? null
						: h.div.attrs(sx(styles.compareControls)).children(
								h.div.attrs(sx(styles.compare)).children(
									Field(
										h,
										{ id: "compare-agent-version", label: `Compare version ${selected} with` },
										(attrs) => [
											Select(h)
												.ref(CompareSelect)
												.attrs(attrs)
												.value(target === undefined ? "" : String(target))
												.on("change", ({ value }) => Message.Compare({ value }))
												.children(
													h.option
														.attr("value", "")
														.children(
															target === undefined ? "Choose a version" : "Clear comparison",
														),
													choices.map((version) =>
														h.option
															.key(String(version))
															.attr("value", String(version))
															.children(nameOf(version)),
													),
												),
										],
									),
								),
								target === undefined
									? null
									: CopyButton(h, {
											key: String(target),
											props: {
												label: "Copy comparison link",
												link: true,
												value: revisionHref(id, selected, target),
											},
										}),
							),
					target === undefined
						? null
						: Comparison(h, {
								props: {
									id,
									before: Math.min(selected, target),
									after: Math.max(selected, target),
								},
								fallback: (result) =>
									h.p
										.attrs({ role: "status", ...sx(ui.caption) })
										.children(
											result._tag === "Failure"
												? "Could not open the comparison. Reload to try again."
												: "Loading version comparison…",
										),
							}),
					error === undefined
						? null
						: Callout(h, "error", [error.message, " ", retryButton(h, error, Message.Retry())]),
					state._tag === "Failed"
						? Callout(h, "error", [state.error])
						: state._tag === "Saved"
							? h.p.attr("role", "status").children(`Published version ${state.version}.`)
							: null,
					page === undefined
						? error === undefined
							? h.p.attr("role", "status").children("Loading versions…")
							: null
						: h.ul.attrs(sx(styles.list)).children(
								page.items.map(({ version, updated_at }) => {
									const latest = version === head
									const href = revisionHref(id, version, undefined, from, head)
									const viewing = version === selected
									return h.li
										.key(String(version))
										.attrs(sx(styles.row))
										.children(
											routeLink<Message>(h, href, Message.Open({ href }))
												.attrs(sx(ui.underlined, viewing && styles.viewing))
												.attr("aria-current", viewing ? "page" : undefined)
												.onMount(
													FocusOnMount({
														enabled: viewing && target === undefined,
														onlyWhenUnfocused: true,
														fromId: "agent-version-history-toggle",
													}),
												)
												.children(nameOf(version)),
											h.time
												.attrs({
													datetime: updated_at,
													title: new Date(updated_at).toLocaleString(),
													...sx(ui.caption),
												})
												.children(timeAgo(updated_at)),
											latest || head === undefined || h.props.archived || experiment !== null
												? null
												: (state._tag === "Review" || state._tag === "Saving") &&
													  state.to_version === version
													? h.div.children(
															h.p
																.attrs(sx(ui.hint))
																.children(
																	`Publish version ${version} as version ${state.version + 1}? Existing sessions and the draft stay unchanged.`,
																),
															Button(h, { size: "sm" })
																.disabled(state._tag === "Saving")
																.on("click", Message.Confirm())
																.children(
																	state._tag === "Saving" ? "Restoring…" : "Confirm rollback",
																),
															Button(h, { size: "sm", variant: "outline" })
																.disabled(state._tag === "Saving")
																.on("click", Message.Cancel())
																.children("Cancel"),
														)
													: Button(h, { size: "sm", variant: "outline" })
															.attr("aria-label", `Roll back to version ${version}`)
															.disabled(state._tag === "Saving")
															.on("click", Message.Review({ version: head, to_version: version }))
															.children("Roll back"),
										)
								}),
							),
					more?._tag === "Available" || more?._tag === "Loading"
						? h.div.attrs(sx(styles.footer)).children(
								Button(h, { variant: "outline", size: "sm" })
									.disabled(more._tag === "Loading")
									.on("click", Message.Older())
									.children(more._tag === "Loading" ? "Loading older versions…" : "Older versions"),
							)
						: null,
				)
		},
	})
	.pipe(
		Component.provide([
			ListProfiles.layer,
			ListVersions.layer,
			GetRunningExperiment.layer,
			RefreshVersions.layer,
			Rollback.layer,
		]),
	)
