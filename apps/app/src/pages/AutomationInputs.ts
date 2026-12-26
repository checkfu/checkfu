import { Description, DescriptionList } from "@checkfu/ui/collection"
import { Button } from "@checkfu/ui/controls"
import { shortId } from "@checkfu/ui/format"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, font, radius, space } from "@checkfu/ui/tokens.stylex"
import { Component, UiSchema } from "effect/ui"
import type { View } from "effect/ui"
import { Html } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Schema } from "effect"
import { artifactPath, hrefWith, Navigate } from "../effect-ui/Navigation.ts"
import { Automation } from "../effect-ui/AutomationData.ts"
import { routeLink } from "../effect-ui/Collection.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"
import { GetMountChecks, mountReferenceKey, ReloadMountChecks } from "../effect-ui/WorkspaceData.ts"
import type { MountKey } from "../effect-ui/WorkspaceData.ts"
import { messageOf } from "../automation-labels.ts"
import { checkoutText } from "../session-resource-input.ts"
const contextStyles = stylex.create({
	contents: { display: "contents" },
	panel: {
		display: "flex",
		flexDirection: "column",
		gap: space.lg,
		minWidth: 0,
		border: `1px solid ${color.border}`,
		borderRadius: radius.lg,
		padding: space.xl,
	},
	stack: { display: "flex", flexDirection: "column", gap: space.md },
	title: { fontWeight: 600, letterSpacing: "-0.015em" },
	message: {
		border: `1px solid ${color.border}`,
		borderRadius: radius.lg,
		backgroundColor: `color-mix(in oklab, ${color.muted} 40%, transparent)`,
		padding: space.xl,
		fontSize: font.control,
		overflowWrap: "anywhere",
		whiteSpace: "pre-wrap",
	},
})

const styles = stylex.create({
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
	Link: { href: Schema.String },
	Retry: {},
})

const AutomationInputs = Html.component({
	name: "AutomationInputs",
	props: Automation,
	model: Schema.Void,
	message: Message,
	restore: false,
	queries: {
		names: {
			query: GetMountChecks,
			args: ({ props }) => inputRefs(props.resources),
			dropPrevious: true,
		},
	},
})
	.make({
		init: () => undefined,
		update: {
			Link: ($, { href }) => $.run(Navigate.make({ href })),
			Retry: ($) => {
				const refs = inputRefs($.props.resources)
				return refs === undefined ? $.model : $.run(ReloadMountChecks.make(refs))
			},
		},
		view: (h) => {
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
							: ` · ${row.checkout.type === "pull_request" ? "#" : ""}${checkoutText(row.checkout)}`,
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
								row.type === "artifact" && row.access === "read_write" ? access(row.access) : "",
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

			return h.div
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
								({ mcp_server_name, credential_id }) => [`${mcp_server_name} · ${credential_id}`],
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
						...Description(h, "Approvals", [
							automation.approvals === "wait"
								? "Wait for approval."
								: "Refuse tools that need approval.",
						]),
					]),
				)
		},
	})
	.pipe(Component.provide([GetMountChecks.layer, ReloadMountChecks.layer]))

const ContextMessage = UiSchema.TaggedEnum({ Toggle: { open: Schema.Boolean } })

export const AutomationContext = Html.component({
	name: "AutomationContext",
	props: Automation,
	model: Schema.Boolean,
	message: ContextMessage,
	restore: false,
}).make({
	init: () => false,
	update: { Toggle: (_, { open }) => open },
	view: (h, open) =>
		h.div.attrs(sx(contextStyles.contents)).children(
			h.section
				.attrs(sx(contextStyles.stack))
				.children(
					h.h2.attrs(sx(contextStyles.title)).children("Message"),
					h.pre.attrs(sx(contextStyles.message)).children(messageOf(h.props)),
				),
			h.details
				.attrs({
					"aria-label": "Run context",
					open: open ? "" : undefined,
					...sx(contextStyles.panel),
				})
				.on("toggle", ({ open }) => ContextMessage.Toggle({ open }))
				.children(
					h.summary.attrs(sx(ui.label)).children("Session inputs"),
					open ? AutomationInputs(h, { key: h.props.id, props: h.props }) : null,
				),
		),
})
