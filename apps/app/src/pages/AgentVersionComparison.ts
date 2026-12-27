import { canonicalJson } from "@checkfu/sdk/CanonicalJson"
import { Button, Callout } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, font, radius, screen, space } from "@checkfu/ui/tokens.stylex"
import { Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Schema } from "effect"
import { GetAgent, RefreshAgent } from "../effect-ui/AgentReads.ts"
import type { Agent } from "../effect-ui/AgentReads.ts"
import { usd } from "../session-usage-format.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"
import { agentEffortLabels } from "../effort-labels.ts"

const styles = stylex.create({
	frame: {
		border: `1px solid ${color.border}`,
		borderRadius: radius.md,
		overflow: "hidden",
	},
	table: { borderCollapse: "collapse", tableLayout: "fixed", width: "100%" },
	head: { backgroundColor: color.muted, textAlign: "left" },
	cell: {
		borderBottom: `1px solid ${color.border}`,
		paddingBlock: space.lg,
		paddingInline: { default: space.lg, [screen.beforeMd]: space.sm },
		textAlign: "left",
		verticalAlign: "top",
		overflowWrap: "anywhere",
	},
	label: {
		width: { default: "19%", [screen.beforeMd]: "29%" },
		overflowWrap: "break-word",
	},
	later: { borderInlineStart: `1px solid ${color.border}` },
	value: { whiteSpace: "pre-wrap" },
	raw: { margin: 0, marginBlockStart: space.sm, fontSize: font.xs, whiteSpace: "pre-wrap" },
	summary: { cursor: "pointer", color: color.foreground, whiteSpace: "pre-wrap" },
})

type Agent = typeof Agent.Type
type Setting = string | null | { readonly summary: string; readonly value: unknown }
const versionLabel = (id: string, version: number | undefined) =>
	`${id} · ${version === undefined ? "current version" : `v${version}`}`

const kindOf = (tool: { readonly type: string }): string => tool.type

const seconds = (value: number | undefined) => (value === undefined ? null : `${value} s`)
const numberSetting = (value: number | undefined) => (value === undefined ? null : String(value))

const fields: ReadonlyArray<readonly [string, (agent: Agent) => Setting]> = [
	["Name", ({ name }) => name],
	["Description", ({ description }) => description],
	["System prompt", ({ system }) => system],
	["Model", ({ model }) => model.id],
	[
		"Backup models",
		({ model }) => ({
			summary: (model.fallbacks ?? []).map(({ id }) => id).join(", "),
			value: model.fallbacks ?? [],
		}),
	],
	[
		"Model spend limit",
		(agent) =>
			agent.default_model_spend_limit_micro_usd === undefined
				? null
				: usd(agent.default_model_spend_limit_micro_usd),
	],
	["Turn timeout", (agent) => seconds(agent.turn_timeout_seconds)],
	["Stream idle timeout", (agent) => seconds(agent.stream_idle_timeout_seconds)],
	["Action timeout", (agent) => seconds(agent.requires_action_timeout_seconds)],
	["Identical tool call limit", (agent) => numberSetting(agent.max_identical_tool_calls)],
	["Tool calls per turn", (agent) => numberSetting(agent.max_tool_calls_per_turn)],
	[
		"Git author",
		({ git_identity }) =>
			git_identity === undefined ? null : `${git_identity.name} <${git_identity.email}>`,
	],
	[
		"Handoff tools",
		({ handoff_tools = [] }) => ({ summary: handoff_tools.join(", "), value: handoff_tools }),
	],
	[
		"Memory stores",
		({ memory_stores = [] }) => ({
			summary: memory_stores
				.map((store) => (store.type === "default" ? "Default" : store.memory_store_id))
				.join(", "),
			value: memory_stores,
		}),
	],
	["Reasoning effort", ({ model }) => (model.effort ? agentEffortLabels[model.effort] : "Default")],
	["Provider credential", ({ model }) => model.provider_credential_id ?? null],
	["Replies only", ({ replies_only }) => (replies_only === true ? "Yes" : "No")],
	[
		"MCP servers",
		({ mcp_servers }) => ({
			summary: mcp_servers.map(({ name }) => name).join(", "),
			value: mcp_servers,
		}),
	],
	[
		"Tools",
		({ tools }) => ({
			summary: tools
				.map((tool) =>
					tool.type === "mcp_toolset"
						? tool.mcp_server_name
						: tool.type === "agent_toolset"
							? "built-in tools"
							: "name" in tool
								? tool.name
								: kindOf(tool),
				)
				.join(", "),
			value: tools,
		}),
	],
	[
		"Skills",
		({ skills }) => ({
			summary: skills
				.map(({ artifact_id, version }) => versionLabel(artifact_id, version))
				.join("\n"),
			value: skills,
		}),
	],
	[
		"Subagents",
		({ subagents }) =>
			subagents === null
				? null
				: {
						summary: [
							`Up to ${subagents.max_concurrent} at once`,
							...(subagents.agents ?? []).map(({ agent_id, version }) =>
								versionLabel(agent_id, version),
							),
						].join("\n"),
						value: subagents,
					},
	],
	[
		"Metadata",
		({ metadata = {} }) => ({
			summary: Object.keys(metadata).sort().join(", "),
			value: metadata,
		}),
	],
]

const renderSetting = (h: Html.H<typeof Message.Type>, setting: Setting) => {
	if (setting === null || setting === "") {
		return h.span.attrs(sx(ui.caption)).children("Not set")
	}
	if (typeof setting === "string") {
		return h.span.attrs(sx(styles.value)).children(setting)
	}
	return setting.summary === ""
		? h.span.attrs(sx(ui.caption)).children("None")
		: h.details.children(
				h.summary.attrs(sx(styles.summary)).children(setting.summary),
				h.pre.attrs(sx(styles.raw)).children(JSON.stringify(setting.value, null, 2)),
			)
}

const Message = UiSchema.TaggedEnum({ Retry: { version: Schema.Finite } })

export const AgentVersionComparison = Html.component({
	name: "AgentVersionComparison",
	props: Schema.Struct({ id: Schema.String, before: Schema.Finite, after: Schema.Finite }),
	model: Schema.Null,
	message: Message,
	restore: false,
	queries: {
		before: { query: GetAgent, args: ({ props: { id, before } }) => ({ id, version: before }) },
		after: { query: GetAgent, args: ({ props: { id, after } }) => ({ id, version: after }) },
	},
})
	.make({
		init: () => null,
		update: {
			Retry: ($, { version }) => $.run(RefreshAgent.make({ id: $.props.id, version })),
		},
		view: (h) => {
			const { id, before, after } = h.props
			const previous = valueOf(h.queries.before)
			const next = valueOf(h.queries.after)
			const beforeError = errorOf(h.queries.before)
			const afterError = errorOf(h.queries.after)
			const failed = beforeError ?? afterError
			if (failed !== undefined) {
				const version = beforeError === undefined ? after : before
				return Callout(h, "error", [
					`Version ${version}: ${failed.message}`,
					" ",
					Button(h, { variant: "outline", size: "sm" })
						.on("click", Message.Retry({ version }))
						.children("Try again"),
				])
			}
			if (
				previous?.id !== id ||
				previous.version !== before ||
				next?.id !== id ||
				next.version !== after
			) {
				return h.p.attrs({ role: "status", ...sx(ui.caption) }).children("Loading version changes…")
			}
			const changes = fields.flatMap(([label, read]) => {
				const oldValue = read(previous)
				const newValue = read(next)
				return canonicalJson(oldValue) === canonicalJson(newValue)
					? []
					: [{ label, oldValue, newValue }]
			})
			return changes.length === 0
				? h.p
						.attrs({ role: "status", ...sx(ui.caption) })
						.children(`Versions ${before} and ${after} have identical settings.`)
				: h.div
						.attrs(sx(styles.frame))
						.children(
							h.table
								.attrs({ "aria-label": "Agent version comparison", ...sx(styles.table) })
								.children(
									h.thead
										.attrs(sx(styles.head))
										.children(
											h.tr.children(
												h.th
													.attrs({ scope: "col", ...sx(styles.cell, styles.label) })
													.children("Setting"),
												h.th
													.attrs({ scope: "col", ...sx(styles.cell) })
													.children(`Version ${before}`),
												h.th
													.attrs({ scope: "col", ...sx(styles.cell, styles.later) })
													.children(`Version ${after}`),
											),
										),
									h.tbody.children(
										changes.map(({ label, oldValue, newValue }) =>
											h.tr
												.key(label)
												.children(
													h.th
														.attrs({ scope: "row", ...sx(styles.cell, styles.label) })
														.children(label),
													h.td.attrs(sx(styles.cell)).children(renderSetting(h, oldValue)),
													h.td
														.attrs(sx(styles.cell, styles.later))
														.children(renderSetting(h, newValue)),
												),
										),
									),
								),
						)
		},
	})
	.pipe(Component.provide([GetAgent.layer, RefreshAgent.layer]))
