import { Description, DescriptionList } from "@checkfu/ui/collection"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, font, radius, space } from "@checkfu/ui/tokens.stylex"
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { artifactPath } from "../effect-ui/Navigation.ts"
import type { Automation } from "../effect-ui/AutomationData.ts"

const styles = stylex.create({
	details: {
		display: "flex",
		flexDirection: "column",
		gap: space.lg,
		borderRadius: radius.lg,
		borderStyle: "solid",
		borderWidth: 1,
		borderColor: color.border,
		paddingInline: space.xl,
		paddingBlock: space.lg,
	},
	summary: { cursor: "pointer", fontSize: font.sm, fontWeight: 500 },
	list: { display: "flex", flexDirection: "column", gap: space.md, overflowWrap: "break-word" },
})

type Resource = Automation["resources"][number]
const pin = (version: number | undefined) =>
	version === undefined ? " · current version when the run starts" : ` · pinned to v${version}`
const mount = (path: string | undefined) => (path === undefined ? "" : ` · ${path}`)
const access = (mode: string | undefined) => (mode === "read_only" ? " · read-only" : " · writable")

export function automationInputs<M>(
	h: Html.H<M>,
	automation: Automation,
	link: (href: string, title: string) => View.Content<M>,
) {
	const resourceDetail = (row: Resource) => {
		switch (row.type) {
			case "github_repository":
				return [
					h.a.attr("href", row.url).attrs(sx(ui.link)).children(row.url),
					row.checkout === null || row.checkout === undefined
						? ""
						: ` · ${row.checkout.type === "branch" ? row.checkout.name : row.checkout.sha}`,
					access(row.access),
					mount(row.mount_path),
				]
			case "memory_store":
				return [
					link(
						`/memory-stores/${encodeURIComponent(row.memory_store_id)}`,
						`Memory ${row.memory_store_id}`,
					),
					access(row.access),
					row.instructions === null || row.instructions === undefined || row.instructions === ""
						? null
						: h.pre.attrs(sx(ui.preserveLines, ui.muted)).children(row.instructions),
				]
			case "file":
				return [`File ${row.file_id} · read-only`, mount(row.mount_path)]
			case "artifact":
			case "skill":
				return [
					link(
						artifactPath(row.artifact_id, row.version ?? undefined),
						`${row.type === "skill" ? "Skill" : "Artifact"} ${row.artifact_id}`,
					),
					pin(row.version),
					row.type === "artifact" ? mount(row.mount_path) : "",
				]
		}
	}
	const list = <T>(
		items: ReadonlyArray<T>,
		view: (item: T) => View.Children<M, never>,
		empty = "None",
	) =>
		items.length === 0
			? empty
			: h.ul.attrs(sx(styles.list)).children(items.map((item) => h.li.children(view(item))))
	return h.details
		.attrs({ "aria-label": "Run context", ...sx(styles.details) })
		.children(
			h.summary.attrs(sx(styles.summary)).children("Declared session inputs"),
			h.p
				.attrs(sx(ui.hint))
				.children(
					automation.status === "archived"
						? "Inputs saved for this archived Automation."
						: "Each new run uses these settings. Open a past run’s Session to see what it used.",
				),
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
			]),
		)
}
