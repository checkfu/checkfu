import { Button, Field, Select } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { screen, space } from "@checkfu/ui/tokens.stylex"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Schema } from "effect"
import { AgentToolset } from "../effect-ui/AgentReads.ts"

const PermissionConfig = {
	enabled: Schema.optionalKey(Schema.Boolean),
	permission_policy: Schema.optionalKey(
		Schema.Struct({ type: Schema.Literals(["always_allow", "always_ask"]) }),
	),
}
const WorkspaceToolPermission = Schema.Struct(PermissionConfig)
const WorkspaceToolName = Schema.Literals([
	"read",
	"ls",
	"find",
	"grep",
	"write",
	"edit",
	"delete",
	"bash",
	"copy_file",
	"save_artifact",
	"send_channel_message",
	"codemode",
	"workspace_history",
	"workspace_diff",
	"workspace_restore",
	"web_search",
	"web_fetch",
	"web_extract",
	"web_screenshot",
])
const labels: Record<typeof WorkspaceToolName.Type, string> = {
	web_search: "Search the web",
	web_fetch: "Fetch web pages",
	web_extract: "Extract page content",
	web_screenshot: "Capture a static web page",
	read: "Read files",
	ls: "List directories",
	find: "Find files",
	grep: "Search file contents",
	write: "Write files",
	edit: "Edit files",
	delete: "Delete files",
	bash: "Run shell commands",
	copy_file: "Copy files",
	save_artifact: "Save artifacts",
	send_channel_message: "Message channel conversations",
	codemode: "Run code-mode tools",
	workspace_history: "List workspace commits",
	workspace_diff: "Compare workspace commits",
	workspace_restore: "Restore the workspace",
}
const styles = stylex.create({
	summary: { cursor: "pointer", paddingBlock: space.sm },
	body: { display: "grid", gap: space.lg, paddingBlock: space.md },
	group: { display: "grid", gap: space.sm, minWidth: 0 },
	legend: { paddingBottom: space.xs },
	fields: {
		display: "grid",
		gap: space.lg,
		gridTemplateColumns: { default: "1fr", [screen.sm]: "repeat(2, minmax(0, 1fr))" },
	},
})

const Availability = Schema.Literals(["inherit", "enabled", "disabled"])
const Approval = Schema.Literals(["inherit", "always_allow", "always_ask"])
const toolName = Schema.is(WorkspaceToolName)
const availability = Schema.is(Availability)
const approval = Schema.is(Approval)

const Message = UiSchema.TaggedEnum({
	Choose: { name: Schema.NullOr(WorkspaceToolName) },
	Set: { name: Schema.NullOr(WorkspaceToolName), permission: WorkspaceToolPermission },
	Reset: {},
})
const Event = UiSchema.TaggedEnum({ Changed: { toolset: Schema.NullOr(AgentToolset) } })
const withoutPermission = <
	Entry extends { readonly enabled?: boolean; readonly permission_policy?: unknown },
>(
	entry: Entry,
): Omit<Entry, "enabled" | "permission_policy"> => {
	const { enabled: _enabled, permission_policy: _policy, ...kept } = entry
	return kept
}
const replacePermission = (
	toolset: typeof AgentToolset.Type | null,
	name: typeof WorkspaceToolName.Type | null,
	permission: typeof WorkspaceToolPermission.Type,
): typeof AgentToolset.Type | null => {
	const empty = Object.keys(permission).length === 0
	const defaults = name === null ? (empty ? undefined : permission) : toolset?.default_config
	const previous = toolset?.configs ?? []
	const configs = [...previous]
	if (name !== null) {
		const index = configs.findIndex((entry) => entry.name === name)
		const existing = configs[index]
		if (existing === undefined) {
			if (!empty) {
				configs.push({ name, ...permission })
			}
		} else {
			// Keep the entry's other settings, such as ones the form has no editor for.
			const entry = { ...withoutPermission(existing), ...permission }
			configs.splice(index, 1, ...(Object.keys(entry).length > 1 ? [entry] : []))
		}
	}
	const {
		default_config: _defaults,
		configs: _configs,
		...rest
	} = toolset ?? {
		type: "agent_toolset" as const,
	}
	return defaults === undefined && configs.length === 0
		? null
		: {
				...rest,
				...(defaults === undefined ? {} : { default_config: defaults }),
				...(configs.length === 0 ? {} : { configs }),
			}
}

export const AgentWorkspaceTools = Html.component({
	name: "AgentWorkspaceTools",
	props: Schema.Struct({
		toolset: Schema.NullOr(AgentToolset),
		issue: Schema.NullOr(Schema.String),
	}),
	model: Schema.NullOr(WorkspaceToolName),
	message: Message,
	events: Event,
	restore: false,
}).make({
	init: () => null,
	update: {
		Choose: ($, { name }) => $.set(name),
		Set: ($, { name, permission }) =>
			$.emit(Event.Changed({ toolset: replacePermission($.props.toolset, name, permission) })),
		Reset: ($) => $.emit(Event.Changed({ toolset: null })),
	},
	view: (h, selected) => {
		const { toolset, issue } = h.props
		const defaultAvailability = toolset?.default_config?.enabled === false ? "Disabled" : "Enabled"
		const defaultPolicy = toolset?.default_config?.permission_policy?.type
		const defaultApproval = (name: typeof WorkspaceToolName.Type) =>
			defaultPolicy === "always_ask" ||
			(defaultPolicy === undefined && name === "send_channel_message")
				? "Require approval"
				: "Run automatically"

		const fields = (
			name: typeof WorkspaceToolName.Type | null,
			permission: typeof WorkspaceToolPermission.Type,
		) => {
			const { enabled, permission_policy } = permission
			const prefix = name === null ? "workspace-default" : `workspace-tool-${name}`
			const defaultLabel = name === null ? "Harness default" : "Workspace default"
			return h.div.attrs(sx(styles.fields)).children(
				Field(h, { id: `${prefix}-availability`, label: "Availability" }, (attrs) => [
					Select(h)
						.attrs(attrs)
						.value(enabled === undefined ? "inherit" : enabled ? "enabled" : "disabled")
						.on("change", ({ value }) =>
							availability(value)
								? Message.Set({
										name,
										permission: {
											...(value === "inherit" ? {} : { enabled: value === "enabled" }),
											...(permission_policy === undefined ? {} : { permission_policy }),
										},
									})
								: undefined,
						)
						.children(
							h.option
								.attr("value", "inherit")
								.children(
									`${defaultLabel} (${name === null ? "Enabled" : name.startsWith("web_") ? "Disabled" : defaultAvailability})`,
								),
							h.option.attr("value", "enabled").children("Enabled"),
							h.option.attr("value", "disabled").children("Disabled"),
						),
				]),
				Field(h, { id: `${prefix}-approval`, label: "Approval" }, (attrs) => [
					Select(h)
						.attrs(attrs)
						.value(permission_policy?.type ?? "inherit")
						.on("change", ({ value }) =>
							approval(value)
								? Message.Set({
										name,
										permission: {
											...(enabled === undefined ? {} : { enabled }),
											...(value === "inherit" ? {} : { permission_policy: { type: value } }),
										},
									})
								: undefined,
						)
						.children(
							h.option
								.attr("value", "inherit")
								.children(
									`${defaultLabel} (${name === null ? "Run automatically" : defaultApproval(name)})`,
								),
							h.option.attr("value", "always_allow").children("Run automatically"),
							h.option.attr("value", "always_ask").children("Require approval"),
						),
				]),
			)
		}
		const overrides = toolset?.configs ?? []
		return h.details.attr("open", issue === null ? undefined : "").children(
			h.summary.attrs(sx(styles.summary, ui.label)).children("Workspace tools"),
			h.div.attrs(sx(styles.body)).children(
				issue === null
					? [
							h.p
								.attrs(sx(ui.hint))
								.children("Per-tool overrides take precedence over the default policy."),
							h.fieldset
								.attrs(sx(styles.group))
								.children(
									h.legend.attrs(sx(ui.label, styles.legend)).children("Default policy"),
									fields(null, toolset?.default_config ?? {}),
								),
							Field(h, { id: "workspace-tool-choice", label: "Tool override" }, (attrs) => [
								Select(h)
									.attrs(attrs)
									.value(selected ?? "")
									.on("change", ({ value }) =>
										Message.Choose({ name: toolName(value) ? value : null }),
									)
									.children(
										h.option.attr("value", "").children("Choose a tool"),
										WorkspaceToolName.literals.map((name) =>
											h.option
												.key(name)
												.attr("value", name)
												.children(
													labels[name],
													overrides.some((item) => item.name === name) ? " (customized)" : null,
												),
										),
									),
							]),
							selected === null
								? null
								: h.fieldset
										.attrs(sx(styles.group))
										.children(
											h.legend.attrs(sx(ui.label, styles.legend)).children(labels[selected]),
											fields(selected, overrides.find((item) => item.name === selected) ?? {}),
										),
						]
					: h.p.attr("role", "alert").attrs(sx(ui.controlError)).children(issue),
				toolset === null
					? null
					: Button(h, { type: "button", variant: "outline", size: "sm" })
							.on("click", Message.Reset())
							.children("Reset workspace tools"),
			),
		)
	},
})
