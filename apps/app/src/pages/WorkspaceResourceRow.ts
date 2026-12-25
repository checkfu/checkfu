import { ARTIFACT_MOUNT_ROOT, FILE_MOUNT_ROOT } from "@checkfu/sdk/PathSegment"
import {
	REPOSITORY_MOUNT_ROOT,
	isRepositoryMountPath,
	isRepositoryUrl,
} from "@checkfu/sdk/Repository"
import { Button, Callout, Field, Input, Select } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import type { Style } from "@checkfu/ui/sx"
import { color, radius, space } from "@checkfu/ui/tokens.stylex"
import { Component, UiSchema } from "effect/ui"
import type { View } from "effect/ui"
import { Html, HtmlSubscription } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Schema } from "effect"
import { routeLink } from "../effect-ui/Collection.ts"
import { hrefWith } from "../effect-ui/Navigation.ts"
import {
	ListWorkspaceItems,
	MountStatus,
	ReloadWorkspaceItems,
	ResourceRow,
} from "../effect-ui/WorkspaceData.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"
import { editRepositoryUrl } from "../repository-url-edit.ts"
import { RESOURCE_LABELS, checkoutError, repositoryUrlOf } from "../session-resources.ts"
import { namedOptions } from "../option-labels.ts"
import { loadingPart } from "../effect-ui/loadingPart.ts"

const styles = stylex.create({
	stack: { display: "flex", flexDirection: "column", gap: space.lg },
	check: { display: "flex", alignItems: "center", gap: space.md },
	card: {
		display: "flex",
		flexDirection: "column",
		gap: space.lg,
		border: `1px solid ${color.border}`,
		borderRadius: radius.lg,
		padding: space.lg,
	},
	toolbar: { display: "flex", alignItems: "center", justifyContent: "space-between" },
})

const CHECKOUT_FIELD = {
	branch: "Branch name",
	commit: "Commit ID",
	pull_request: "Pull request number",
}

const ResourcePickerKind = Schema.Literals(["memory", "artifact", "skill"])
const PickerMessage = UiSchema.TaggedEnum({
	Selected: { id: Schema.String },
	More: {},
	Retry: {},
	CreateMemory: {},
	SkillEditorOpened: {},
	ReturnedToDraft: {},
})
const FindWorkspace = Component.lazy("WorkspaceNameFinder", () =>
	import("./WorkspaceNameFinder.ts").then(({ WorkspaceNameFinder }) => WorkspaceNameFinder),
)
type PickerMessage = typeof PickerMessage.Type
const Picked = UiSchema.TaggedEnum({ Chosen: { id: Schema.String }, CreateMemory: {} })
const pickerQuery = (kind: typeof ResourcePickerKind.Type) => ({
	kind: kind === "memory" ? ("memory" as const) : ("artifacts" as const),
})

const ResourcePicker = Html.component({
	name: "WorkspaceResourcePicker",
	props: Schema.Struct({
		kind: ResourcePickerKind,
		fieldId: Schema.String,
		selected: Schema.String,
		check: Schema.NullOr(MountStatus),
	}),
	model: Schema.Struct({ skillEditorOpened: Schema.Boolean }),
	message: PickerMessage,
	events: Picked,
	restore: false,
	queries: { items: { query: ListWorkspaceItems, args: ({ props }) => pickerQuery(props.kind) } },
})
	.make({
		init: () => ({ skillEditorOpened: false }),
		subscriptions: () => [
			HtmlSubscription.onVisibility((visible) =>
				visible ? PickerMessage.ReturnedToDraft() : undefined,
			),
			HtmlSubscription.onWindow("focus", PickerMessage.ReturnedToDraft()),
		],
		update: {
			Selected: ($, { id }) => $.emit(Picked.Chosen({ id })),
			More: ($) => $.loadMore("items"),
			Retry: ($) =>
				valueOf($.queries.items)?.more._tag === "Failed"
					? $.loadMore("items")
					: $.run(ReloadWorkspaceItems.make(pickerQuery($.props.kind))),
			CreateMemory: ($) => $.emit(Picked.CreateMemory()),
			SkillEditorOpened: ($) => $.evolve({ skillEditorOpened: true }),
			ReturnedToDraft: ($) =>
				$.model.skillEditorOpened
					? $.evolve({ skillEditorOpened: false }).run(
							ReloadWorkspaceItems.make(pickerQuery($.props.kind)),
						)
					: $.model,
		},
		view: (h) => {
			const { check, fieldId, kind, selected } = h.props
			const list = valueOf(h.queries.items)
			const items = (list?.items ?? []).filter(({ archived }) => !archived)
			const confirmed = check?._tag === "Active" ? check.label : undefined
			const choices = items.map(({ id, name, version }) => ({
				id,
				label:
					(id === selected ? confirmed : undefined) ??
					(kind === "memory" ? name : `${name} (v${version})`),
			}))
			const options = kind === "artifact" ? choices : namedOptions(choices)
			const outstanding = !items.some(({ id }) => id === selected)
			const label = kind === "memory" ? "Store" : kind === "artifact" ? "Artifact" : "Skill"
			const noun = kind === "memory" ? "memory stores" : "artifacts"
			const problem =
				errorOf(h.queries.items) ?? (list?.more._tag === "Failed" ? list.more.error : undefined)
			const empty = items.length === 0 && selected === "" && list?.more._tag === "End"
			const createSkill =
				kind !== "skill" || selected !== ""
					? null
					: h.p
							.key("create-skill")
							.attrs(sx(ui.controlHint))
							.children(
								h.a
									.attrs({
										href: "/artifacts/new-skill",
										target: "_blank",
										rel: "noopener",
										...sx(ui.underlined),
									})
									.on("click", PickerMessage.SkillEditorOpened())
									.children("Create a skill (new tab)"),
							)
			return h.div.attrs(sx(styles.stack)).children(
				empty
					? Callout(
							h,
							"info",
							kind === "memory"
								? [
										"There are no memory stores yet. ",
										routeLink<PickerMessage>(h, "/memory-stores/new", PickerMessage.CreateMemory())
											.attrs(sx(ui.underlined))
											.children("Create one"),
										".",
									]
								: [
										kind === "skill"
											? "No skills to attach yet."
											: "There are no artifacts to attach yet.",
									],
						)
					: Field(
							h,
							{
								id: fieldId,
								label,
								...(check?._tag === "Gone"
									? {
											error: `The ${label.toLowerCase()} you chose is no longer available. Choose another.`,
										}
									: {}),
							},
							(attrs) => [
								Select(h)
									.attrs({ ...attrs, required: "" })
									.value(selected)
									.on("change", ({ value }) => PickerMessage.Selected({ id: value }))
									.children(
										h.option
											.attrs({ value: "", disabled: "" })
											.children(
												kind === "memory"
													? "Choose a store"
													: kind === "skill"
														? "Choose an artifact with a SKILL.md at its root"
														: "Choose an artifact",
											),
										selected !== "" && outstanding
											? h.option.attr("value", selected).children(confirmed ?? selected)
											: null,
										options.map(({ id, label }) =>
											h.option
												.key(id)
												.attr("value", id)
												.children(kind === "artifact" ? `${label} · ${id}` : label),
										),
									),
							],
						),
				kind === "memory" || (items.length === 0 && list?.more._tag === "End")
					? null
					: FindWorkspace(h, {
							props: { kind: "artifact", fieldId, selected },
							onEmit: { Selected: PickerMessage.Selected },
							fallback: (result) => loadingPart(h, result, "Artifact search"),
						}),
				createSkill,
				list === undefined && problem === undefined
					? h.p.attrs(sx(ui.controlHint)).children(`Loading ${noun}…`)
					: null,
				problem === undefined
					? null
					: Callout(h, "error", [
							problem.message,
							" ",
							Button(h, { size: "sm", variant: "outline" })
								.on("click", PickerMessage.Retry())
								.children("Try again"),
						]),
				list === undefined || list.more._tag === "End" || list.more._tag === "Failed"
					? null
					: Button(h, { size: "sm", variant: "ghost" })
							.disabled(h.queries.items.waiting || list.more._tag === "Loading")
							.on("click", PickerMessage.More())
							.children(`Load more ${noun}`),
			)
		},
	})
	.pipe(Component.provide([ListWorkspaceItems.layer, ReloadWorkspaceItems.layer]))

type TextOptions = {
	readonly description?: string
	readonly placeholder?: string
	readonly style?: Style
	readonly error?: string | undefined
	readonly type?: string
	readonly min?: string
	readonly required?: boolean
}

function text<M>(
	h: Html.H<M>,
	id: string,
	label: string,
	value: string,
	change: (value: string) => M,
	options: TextOptions = {},
) {
	return Field(
		h,
		{
			id,
			label,
			...(options.description === undefined ? {} : { description: options.description }),
			...(options.error === undefined ? {} : { error: options.error }),
		},
		(attrs) => [
			Input(h, { style: options.style, invalid: options.error !== undefined })
				.attrs({
					...attrs,
					type: options.type ?? "text",
					min: options.min,
					placeholder: options.placeholder,
					required: options.required ? "" : undefined,
					autocomplete: options.type === "password" ? "new-password" : undefined,
				})
				.value(value)
				.on("input", ({ value }) => change(value)),
		],
	)
}

function resourceFields<M>(
	h: Html.H<M>,
	draft: ResourceRow,
	check: MountStatus | undefined,
	error: string | undefined,
	tokens: boolean,
	change: (draft: ResourceRow) => M,
	retry: M,
	openMemory: M,
): View.Children<M, never> {
	const id = `resource-${draft.key}`
	if (draft.type === "github_repository") {
		const mount = draft.mountPath.trim()
		return [
			text(
				h,
				`${id}-url`,
				"Repository URL",
				draft.url,
				(url) => change({ ...draft, ...editRepositoryUrl(draft, url) }),
				{
					required: true,
					type: "url",
					placeholder: "https://github.com/owner/repo",
					description: "Paste a repository URL, a full commit link, or a file permalink.",
					error:
						draft.url.trim() === "" || isRepositoryUrl(repositoryUrlOf(draft.url))
							? undefined
							: "Enter the GitHub repository’s HTTPS URL. Choose a branch under Checkout.",
				},
			),
			tokens
				? text(
						h,
						`${id}-token`,
						"Repository access token",
						draft.token,
						(token) => change({ ...draft, token }),
						{
							type: "password",
							description: "Private repositories need a token. Changing repositories clears it.",
						},
					)
				: h.p
						.attrs(sx(ui.hint))
						.children(
							"Scheduled runs use public repositories. Session repository tokens cannot be saved in an automation.",
						),
			Field(
				h,
				{
					id: `${id}-checkout`,
					label: "Checkout",
					description:
						"Use the default branch, a named branch, a pull request, or a full commit ID. Tags are unsupported.",
				},
				(attrs) => [
					Select(h)
						.attrs(attrs)
						.value(draft.checkoutKind)
						.on("change", ({ value }) => {
							if (
								value !== "default" &&
								value !== "branch" &&
								value !== "commit" &&
								value !== "pull_request"
							) {
								return undefined
							}
							return change({ ...draft, checkoutKind: value, checkout: "" })
						})
						.children(
							h.option.attr("value", "default").children("Default branch"),
							h.option.attr("value", "branch").children("Branch"),
							h.option.attr("value", "pull_request").children("Pull request"),
							h.option.attr("value", "commit").children("Commit"),
						),
				],
			),
			draft.checkoutKind === "default"
				? null
				: text(
						h,
						`${id}-ref`,
						CHECKOUT_FIELD[draft.checkoutKind],
						draft.checkout,
						(checkout) => change({ ...draft, checkout }),
						{ required: true, error: checkoutError(draft) },
					),
			h.label.attrs(sx(styles.check, ui.body)).children(
				h.input
					.attr("type", "checkbox")
					.checked(draft.access === "read_only")
					.on("change", ({ checked }) =>
						change({ ...draft, access: checked ? "read_only" : "read_write" }),
					),
				"Read-only",
			),
			text(
				h,
				`${id}-path`,
				"Mount path",
				draft.mountPath,
				(mountPath) => change({ ...draft, mountPath }),
				{
					style: ui.code,
					description: "Defaults to /workspace/<repository>.",
					error:
						mount === "" || isRepositoryMountPath(mount)
							? undefined
							: `Use an absolute path under ${REPOSITORY_MOUNT_ROOT} without spaces.`,
				},
			),
		]
	}
	if (draft.type === "file") {
		return [
			savedFileNotice(h, draft.fileId, check, retry),
			text(
				h,
				`${id}-path`,
				"File mount path",
				draft.mountPath,
				(mountPath) => change({ ...draft, mountPath }),
				{
					error,
					description: `Relative to ${FILE_MOUNT_ROOT}.`,
					...(check?._tag === "Active" ? { placeholder: check.label } : {}),
				},
			),
		]
	}
	if (draft.type === "memory_store") {
		return [
			ResourcePicker(h, {
				key: draft.key,
				props: {
					kind: "memory",
					fieldId: `${id}-store`,
					selected: draft.memoryStoreId,
					check: check ?? null,
				},
				onEmit: {
					Chosen: ({ id }) => change({ ...draft, memoryStoreId: id }),
					CreateMemory: () => openMemory,
				},
			}),
			mountNotice(h, draft, check, retry),
			Field(h, { id: `${id}-access`, label: "Access" }, (attrs) => [
				Select(h)
					.attrs(attrs)
					.value(draft.access)
					.on("change", ({ value }) =>
						change({ ...draft, access: value === "read_only" ? "read_only" : "read_write" }),
					)
					.children(
						h.option.attr("value", "read_write").children("Read and write"),
						h.option.attr("value", "read_only").children("Read only"),
					),
			]),
			text(
				h,
				`${id}-instructions`,
				"Memory instructions",
				draft.instructions,
				(instructions) => change({ ...draft, instructions }),
				{ description: "How this session should use the store." },
			),
		]
	}
	return [
		ResourcePicker(h, {
			key: draft.key,
			props: {
				kind: draft.type,
				fieldId: `${id}-artifact`,
				selected: draft.artifactId,
				check: check ?? null,
			},
			onEmit: (event) =>
				event._tag === "Chosen" ? change({ ...draft, artifactId: event.id }) : undefined,
		}),
		mountNotice(h, draft, check, retry),
		draft.type === "artifact"
			? Field(
					h,
					{
						id: `${id}-access`,
						label: "Access",
						...(draft.access === undefined
							? {}
							: {
									description:
										"The agent can save changed files as the Artifact's next version. Starts from the current version.",
								}),
					},
					(attrs) => [
						Select(h)
							.attrs(attrs)
							.value(draft.access ?? "read_only")
							.on("change", ({ value }) => {
								const { access: _, ...mounted } = draft
								return change(
									value === "read_write"
										? { ...mounted, version: "", access: "read_write" }
										: mounted,
								)
							})
							.children(
								h.option.attr("value", "read_only").children("Read only"),
								h.option.attr("value", "read_write").children("Read and write"),
							),
					],
				)
			: null,
		draft.type === "artifact" && draft.access !== undefined
			? null
			: text(
					h,
					`${id}-version`,
					"Version",
					draft.version,
					(version) => change({ ...draft, version }),
					{
						type: "number",
						min: "1",
						description: "Defaults to the current version.",
					},
				),
		draft.type !== "artifact"
			? null
			: text(
					h,
					`${id}-path`,
					"Mount directory",
					draft.mountPath,
					(mountPath) => change({ ...draft, mountPath }),
					{
						style: ui.code,
						error,
						description: `Under ${ARTIFACT_MOUNT_ROOT}. Leave empty to use the Artifact name.`,
					},
				),
	]
}

function savedFileNotice<M>(
	h: Html.H<M>,
	fileId: string,
	check: MountStatus | undefined,
	retry: M,
) {
	switch (check?._tag) {
		case "Active":
			return h.p.attrs(sx(ui.body, ui.breakAnywhere)).children(
				h.a
					.attrs({
						href: hrefWith("/files", { file: fileId }),
						target: "_blank",
						rel: "noopener noreferrer",
						"aria-label": `Preview ${check.label} (new tab)`,
						title: "Open file preview in a new tab",
						...sx(ui.underlined),
					})
					.children(check.label),
				" · read-only",
			)
		case "Gone":
			return Callout(h, "error", ["This saved file is no longer available."])
		case "Failed":
			return Callout(h, "error", [
				check.signedOut
					? h.a
							.attrs({ href: "/sign-in", target: "_blank", rel: "noopener", ...sx(ui.underlined) })
							.children("Sign in again")
					: "Could not check this file.",
				" ",
				Button(h, { size: "sm", variant: "ghost" }).on("click", retry).children("Retry file check"),
			])
		default:
			return h.p.attrs({ role: "status", ...sx(ui.hint) }).children("Checking saved file…")
	}
}

function mountNotice<M>(
	h: Html.H<M>,
	draft: ResourceRow,
	check: MountStatus | undefined,
	retry: M,
) {
	const label =
		draft.type === "memory_store" ? "store" : draft.type === "skill" ? "skill" : "artifact"
	if (check?._tag === "Invalid") {
		return Callout(h, "error", [
			check.message,
			" ",
			Button(h, { size: "sm", variant: "ghost" }).on("click", retry).children(`Recheck ${label}`),
		])
	}
	if (check?._tag === "Failed") {
		return Callout(h, "error", [
			`Could not check the selected ${label}. `,
			Button(h, { size: "sm", variant: "ghost" }).on("click", retry).children("Try again"),
		])
	}
	const selected =
		draft.type === "memory_store"
			? draft.memoryStoreId !== ""
			: (draft.type === "artifact" || draft.type === "skill") && draft.artifactId !== ""
	return check === undefined && selected
		? h.p.attrs(sx(ui.controlHint)).children(`Checking selected ${label}…`)
		: null
}

const RowEvent = UiSchema.TaggedEnum({
	Edited: { row: ResourceRow },
	Retry: {},
	OpenMemory: {},
	Removed: {},
})

export const WorkspaceResourceRow = Html.component({
	name: "WorkspaceResourceRow",
	props: Schema.Struct({
		draft: ResourceRow,
		check: Schema.NullOr(MountStatus),
		error: Schema.NullOr(Schema.String),
		tokens: Schema.Boolean,
	}),
	model: Schema.Null,
	message: RowEvent,
	events: RowEvent,
	restore: false,
}).make({
	init: () => null,
	update: {
		Edited: ($, { row }) => $.emit(RowEvent.Edited({ row })),
		Retry: ($) => $.emit(RowEvent.Retry()),
		OpenMemory: ($) => $.emit(RowEvent.OpenMemory()),
		Removed: ($) => $.emit(RowEvent.Removed()),
	},
	view: (h) => {
		const { draft, check, error, tokens } = h.props
		return h.div
			.attrs(sx(styles.card))
			.children(
				h.div
					.attrs(sx(styles.toolbar))
					.children(
						h.span.attrs(sx(ui.label)).children(RESOURCE_LABELS[draft.type]),
						Button(h, { size: "icon-sm", variant: "ghost" })
							.attr("aria-label", `Remove ${RESOURCE_LABELS[draft.type].toLowerCase()}`)
							.on("click", RowEvent.Removed())
							.children(h.span.attr("aria-hidden", "true").children("×")),
					),
				h.div
					.attrs(sx(styles.stack))
					.children(
						resourceFields(
							h,
							draft,
							check ?? undefined,
							error ?? undefined,
							tokens,
							(row) => RowEvent.Edited({ row }),
							RowEvent.Retry(),
							RowEvent.OpenMemory(),
						),
					),
			)
	},
})
