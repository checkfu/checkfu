import { Button, Input } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { shellStyles } from "@checkfu/ui/shell-styles"
import { sx } from "@checkfu/ui/sx"
import { color, font, radius, space } from "@checkfu/ui/tokens.stylex"
import { Component, UiSchema } from "effect/ui"
import { Html, HtmlCommand, HtmlSubscription } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Schema } from "effect"
import {
	corePageTitle,
	coreSectionFor,
	coreSidebarGroups,
	navigationIcon,
} from "./CoreDashboard.ts"
import type { SidebarEntry } from "./CoreDashboard.ts"
import { followsLink } from "./Navigation.ts"
import { DashboardRoute } from "./routes.ts"

const styles = stylex.create({
	trigger: { display: "flex" },
	dialog: {
		boxSizing: "border-box",
		width: "min(30rem, calc(100% - 2rem))",
		maxWidth: "none",
		maxHeight: "min(32rem, calc(100% - 2rem))",
		overflowY: "auto",
		margin: "auto",
		padding: space.lg,
		borderWidth: 1,
		borderStyle: "solid",
		borderColor: color.border,
		borderRadius: radius.lg,
		backgroundColor: { default: color.background, "::backdrop": "rgb(0 0 0 / 24%)" },
		boxShadow: "0 12px 36px rgb(0 0 0 / 16%)",
		color: color.foreground,
	},
	header: {
		display: "flex",
		alignItems: "center",
		justifyContent: "space-between",
		gap: space.md,
		marginBlockEnd: space.md,
	},
	title: { fontSize: font.lg, fontWeight: 600 },
	results: {
		display: "flex",
		flexDirection: "column",
		gap: space.xs,
		listStyle: "none",
		padding: 0,
		marginBlock: space.md,
	},
	firstMatch: { backgroundColor: color.muted },
})

const pages = coreSidebarGroups.flatMap(({ entries }) => entries)
const additionalPages: ReadonlyArray<SidebarEntry> = (
	[
		"NewSession",
		"NewAgent",
		"NewEnvironment",
		"NewAutomation",
		"NewArtifact",
		"NewSkill",
		"NewMemoryStore",
		"NewVault",
		"WorkflowApprovals",
		"WorkspaceWorkflowRuns",
	] as const
).map((_tag) => {
	const route = { _tag, params: {}, search: {} }
	const href = DashboardRoute.printPath(route)
	return {
		href,
		title: corePageTitle(route) ?? href,
		icon: coreSectionFor(href)?.href.slice(1) ?? "",
	}
})
const searchable = [...pages, ...additionalPages]
const Filter = Html.ref("DashboardPageFinder.filter", "input")
const PageLink = Html.ref("DashboardPageFinder.page", "a")
const pageHref = (page: SidebarEntry) => page.destination ?? page.href

const Message = UiSchema.TaggedEnum({
	Opened: {},
	Closed: {},
	Filtered: { text: Schema.String },
	FocusMoved: { href: Schema.NullOr(Schema.String) },
	Selected: { href: Schema.String },
})
const moveFocus = (page: SidebarEntry | undefined) =>
	Message.FocusMoved({ href: page === undefined ? null : pageHref(page) })
const plainKey = ({ key, alt, ctrl, meta, shift, composing }: Html.KeyPayload) =>
	alt || ctrl || meta || shift || composing ? undefined : key

const open = Message.Opened()
const shortcut = HtmlSubscription.onDocument(
	"keydown",
	({ key, ctrl, meta, alt, shift, composing, repeat, modal, defaultPrevented }) =>
		key === "k" &&
		(ctrl || meta) &&
		!alt &&
		!shift &&
		!composing &&
		!repeat &&
		!modal &&
		!defaultPrevented
			? open
			: undefined,
	{ preventDefault: true },
)

export const DashboardPageFinder = Html.component({
	name: "DashboardPageFinder",
	model: Schema.Struct({ open: Schema.Boolean, text: Schema.String }),
	message: Message,
	events: Schema.TaggedStruct("Selected", { href: Schema.String }),
	restore: false,
}).make({
	init: () => ({ open: false, text: "" }),
	subscriptions: () => [shortcut],
	update: {
		Opened: ($) => $.evolve({ open: true, text: "" }),
		Closed: ($) => $.evolve({ open: false }),
		Filtered: ($, { text }) => $.evolve({ text }),
		FocusMoved: ($, { href }) =>
			$.run(
				href === null
					? HtmlCommand.focus(Filter, () => Component.noop)
					: HtmlCommand.focus(PageLink.at(href), () => Component.noop),
			),
		Selected: ($, message) => $.evolve({ open: false }).emit(message),
	},
	view: (h, model) => {
		const { text } = model
		const query = text.trim().toLowerCase()
		const matches =
			query === "" ? pages : searchable.filter(({ title }) => title.toLowerCase().includes(query))
		const first = matches[0]
		return h.div.attrs(sx(styles.trigger)).children(
			Button(h, { size: "sm", variant: "ghost" })
				.attrs({
					"aria-label": "Find a page",
					"aria-haspopup": "dialog",
					"aria-keyshortcuts": "Control+K Meta+K",
					title: "Find a page (Ctrl or ⌘ + K)",
				})
				.on("click", open)
				.children("Find"),
			model.open
				? h.dialog
						.attrs({ "aria-labelledby": "dashboard-page-finder-title", ...sx(styles.dialog) })
						.modal(true)
						.on("cancel", Message.Closed())
						.on("keydown", ({ key }) => (key === "Escape" ? Message.Closed() : undefined), {
							preventDefault: true,
						})
						.children(
							h.div
								.attrs(sx(styles.header))
								.children(
									h.h2
										.attrs({ id: "dashboard-page-finder-title", ...sx(styles.title) })
										.children("Find a page"),
									Button(h, { size: "sm", variant: "ghost" })
										.on("click", Message.Closed())
										.children("Close"),
								),
							Input(h, { style: ui.fullWidth })
								.ref(Filter)
								.attrs({ "aria-label": "Filter pages", placeholder: "Filter pages", autofocus: "" })
								.value(text)
								.on("input", ({ value }) => Message.Filtered({ text: value }))
								.on(
									"keydown",
									(event) => {
										if (first === undefined) {
											return undefined
										}
										switch (plainKey(event)) {
											case "ArrowDown":
												return moveFocus(first)
											case "ArrowUp":
												return moveFocus(matches.at(-1))
											case "Enter":
												return query === ""
													? undefined
													: Message.Selected({ href: pageHref(first) })
											default:
												return undefined
										}
									},
									{ preventDefault: true },
								),
							first === undefined
								? h.p.attrs({ role: "status", ...sx(ui.muted) }).children("No matching pages")
								: h.ul.attrs(sx(styles.results)).children(
										matches.map((page, index) => {
											const href = pageHref(page)
											return h.li.key(href).children(
												h.a
													.ref(PageLink.at(href))
													.attrs({
														href,
														...sx(
															shellStyles.link,
															query !== "" && first === page && styles.firstMatch,
														),
													})
													.on(
														"keydown",
														(event) => {
															switch (plainKey(event)) {
																case "ArrowDown":
																	return moveFocus(matches[index + 1])
																case "ArrowUp":
																	return moveFocus(matches[index - 1])
																default:
																	return undefined
															}
														},
														{ preventDefault: true },
													)
													.on(
														"click",
														(event) =>
															followsLink(event) ? Message.Selected({ href }) : undefined,
														{ preventDefault: true },
													)
													.children(navigationIcon(h, page.icon ?? page.href.slice(1)), page.title),
											)
										}),
									),
						)
				: null,
		)
	},
})
