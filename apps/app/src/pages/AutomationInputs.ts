import { Description, DescriptionList } from "@checkfu/ui/collection"
import { Button } from "@checkfu/ui/controls"
import { shortId } from "@checkfu/ui/format"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, font, radius, space } from "@checkfu/ui/tokens.stylex"
import { Component, UiSchema } from "@effect/ui"
import type { View } from "@effect/ui"
import { Html } from "@effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Schema } from "effect"
import { artifactPath, hrefWith, Navigate } from "../effect-ui/Navigation.ts"
import { Automation } from "../effect-ui/AutomationData.ts"
import { routeLink } from "../effect-ui/Collection.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"
import { GetMountChecks, mountReferenceKey, ReloadMountChecks } from "../effect-ui/WorkspaceData.ts"
import type { MountKey } from "../effect-ui/WorkspaceData.ts"

const styles = stylex.create({
	details: {
		borderRadius: radius.lg,
		borderStyle: "solid",
		borderWidth: 1,
		borderColor: color.border,
		paddingInline: space.xl,
		paddingBlock: space.lg,
	},
	summary: { cursor: "pointer", fontSize: font.sm, fontWeight: 500 },
	body: { display: "flex", flexDirection: "column", gap: space.lg, paddingTop: space.lg },
	list: { display: "flex", flexDirection: "column", gap: space.md, overflowWrap: "anywhere" },
	metadata: { color: color.mutedText, fontSize: font.sm },
})

type Resource = Automation["resources"][number]
type DashboardResource = Exclude<Resource, { readonly type: "github_repository" }>
const mountRef = (resource: DashboardResource): MountKey => {
	switch (resource.type) {
		case "file":
			return { kind: "file", id: resource.file_id }
		case "memory_store":
			return { kind: "memory", id: resource.memory_store_id }
		case "artifact":
		case "skill":
			return {
				kind: resource.type,
				id: resource.artifact_id,
				...(resource.version === undefined || resource.version === null
					? {}
					: { version: String(resource.version) }),
			}
	}
}

const inputRefs = (resources: ReadonlyArray<Resource>) => {
	const refs = new Map<string, MountKey>()
	for (const resource of resources) {
		if (resource.type !== "github_repository") {
			const ref = mountRef(resource)
			refs.set(mountReferenceKey(ref), ref)
		}
	}
	return refs.size === 0 ? undefined : { refs: [...refs.values()] }
}

const pin = (version: number | undefined) =>
	version === undefined ? " · current version when the run starts" : ` · pinned to v${version}`
const mount = (path: string | undefined) => (path === undefined ? "" : ` · ${path}`)
const access = (mode: string | undefined) => (mode === "read_only" ? " · read-only" : " · writable")
const Message = UiSchema.TaggedEnum({
	Toggled: { open: Schema.Boolean },
	Link: { href: Schema.String },
	Retry: {},
})

export const AutomationInputs = Html.component({
	name: "AutomationInputs",
	props: Automation,
	model: Schema.Boolean,
	message: Message,
	restore: false,
	queries: {
		names: {
			query: GetMountChecks,
			args: ({ props, model }) => (model ? inputRefs(props.resources) : undefined),
			dropPrevious: true,
		},
	},
})
	.make({
		init: () => false,
		update: {
			Toggled: (_, { open }) => open,
			Link: ($, { href }) => $.run(Navigate.make({ href })),
			Retry: ($) => {
				const refs = inputRefs($.props.resources)
				return refs === undefined ? $.model : $.run(ReloadMountChecks.make(refs))
			},
		},
		view: (h, open) => {
			const automation = h.props
			const checks = valueOf(h.queries.names) ?? []
			const names = new Map(checks.map(({ ref, result }) => [mountReferenceKey(ref), result]))
			const unavailable =
				errorOf(h.queries.names) !== undefined ||
				checks.some(({ result }) => result._tag === "Failed")
			const link = (href: string, title: string) =>
				routeLink(h, href, Message.Link({ href })).attrs(sx(ui.underlined)).children(title)
			const metadata = (...parts: ReadonlyArray<string>) =>
				h.span.attrs(sx(styles.metadata)).children(...parts)
			const resourceDetail = (row: Resource) => {
				if (row.type === "github_repository") {
					return [
						h.a.attr("href", row.url).attrs(sx(ui.link)).children(row.url),
						row.checkout === null || row.checkout === undefined
							? ""
							: ` · ${row.checkout.type === "branch" ? row.checkout.name : row.checkout.sha}`,
						access(row.access),
						mount(row.mount_path),
					]
				}

				const ref = mountRef(row)
				const check = names.get(mountReferenceKey(ref))
				const title =
					(check?._tag === "Active"
						? (check.name ?? check.label)
						: check?._tag === "Gone"
							? check.name
							: undefined) ?? shortId(ref.id)
				const status =
					check?._tag === "Gone"
						? " · unavailable"
						: check?._tag === "Invalid"
							? ` · ${check.message}`
							: ""
				switch (row.type) {
					case "memory_store":
						return [
							link(`/memory-stores/${encodeURIComponent(ref.id)}`, title),
							metadata(" · Memory store", access(row.access), status),
							row.instructions === null || row.instructions === undefined || row.instructions === ""
								? null
								: h.pre.attrs(sx(ui.preserveLines, ui.muted)).children(row.instructions),
						]
					case "file":
						return [
							link(hrefWith("/files", { file: ref.id }), title),
							metadata(" · File · read-only", mount(row.mount_path), status),
						]
					case "artifact":
					case "skill":
						return [
							link(artifactPath(ref.id, row.version ?? undefined), title),
							metadata(
								row.type === "skill" ? " · Skill" : " · Artifact",
								pin(row.version ?? undefined),
								row.type === "artifact" ? mount(row.mount_path) : "",
								status,
							),
						]
				}
			}
			const list = <T>(
				items: ReadonlyArray<T>,
				view: (item: T) => View.Children<typeof Message.Type, never>,
				empty = "None",
			) =>
				items.length === 0
					? empty
					: h.ul.attrs(sx(styles.list)).children(items.map((item) => h.li.children(view(item))))

			return h.details
				.attrs({ "aria-label": "Run context", open: open ? "" : undefined, ...sx(styles.details) })
				.on("toggle", ({ open }) => Message.Toggled({ open }))
				.children(
					h.summary.attrs(sx(styles.summary)).children("Session inputs"),
					h.div
						.attrs(sx(styles.body))
						.children(
							h.p
								.attrs(sx(ui.hint))
								.children(
									automation.status === "archived"
										? "Inputs saved for this archived Automation."
										: "Each new run uses these settings. Open a past run’s Session to see what it used.",
								),
							h.queries.names.waiting
								? h.p.attr("role", "status").attrs(sx(ui.hint)).children("Looking up names…")
								: unavailable
									? h.p
											.attrs(sx(ui.hint))
											.children(
												"Some resource names are unavailable. ",
												Button(h, { size: "sm", variant: "ghost" })
													.on("click", Message.Retry())
													.children("Try again"),
											)
									: null,
							DescriptionList(h, [
								...Description(h, "Resources", [list(automation.resources, resourceDetail)]),
								...Description(h, "Vaults", [
									list([...new Set(automation.vault_ids)], (id) => [
										link(`/vaults/${encodeURIComponent(id)}`, id),
									]),
								]),
								...Description(h, "MCP credentials", [
									list(
										automation.mcp_server_credentials,
										({ mcp_server_name, credential_id }) => [
											`${mcp_server_name} · ${credential_id}`,
										],
										"No explicit bindings. Match from the chosen Vaults.",
									),
								]),
								...Description(h, "Machine credentials", [
									list(automation.machine_credentials, ({ credential_id, env }) => [
										env === undefined ? credential_id : `${credential_id} · $${env}`,
									]),
								]),
								...Description(h, "Application tools", [
									automation.custom_tools === "wait"
										? "Wait for my application to respond."
										: "Refuse tools that need an application response.",
								]),
							]),
						),
				)
		},
	})
	.pipe(Component.provide([GetMountChecks.layer, ReloadMountChecks.layer]))
