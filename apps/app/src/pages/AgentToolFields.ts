import { Button } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { Component } from "effect/ui"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { newServer, withServer, withoutServer, workspaceToolIssue } from "../agent-draft.ts"
import type { AgentDraft, DraftProblems } from "../agent-draft.ts"
import type { AgentTestAccount, AgentTestAccounts } from "../agent-test-setup.ts"
import { addCustomToolId, addServerId, toolFormStyles as styles } from "../agent-styles.ts"
import { Plus } from "../effect-ui/Collection.ts"

const EMPTY_SCHEMA = '{\n  "type": "object",\n  "properties": {}\n}'
const AgentServerRow = Component.lazy("AgentServerRow", () =>
	import("./AgentToolRows.ts").then(({ AgentServerRow }) => AgentServerRow),
)
const AgentCustomToolRow = Component.lazy("AgentCustomToolRow", () =>
	import("./AgentToolRows.ts").then(({ AgentCustomToolRow }) => AgentCustomToolRow),
)
const AgentOpenApiTools = Component.lazy("AgentOpenApiTools", () =>
	import("./AgentOpenApiTools.ts").then(({ AgentOpenApiTools }) => AgentOpenApiTools),
)

const AgentWorkspaceTools = Component.lazy("AgentWorkspaceTools", () =>
	import("./AgentWorkspaceTools.ts").then(({ AgentWorkspaceTools }) => AgentWorkspaceTools),
)

const toolSection = <M, C extends View.Children<M>>(
	h: Html.H<M>,
	title: string,
	description: string,
	children: C,
) =>
	h.section
		.attrs(sx(styles.section))
		.children(
			h.h2.attrs(sx(ui.label)).children(title),
			h.p.attrs(sx(ui.controlHint)).children(description),
			children,
		)

export function AgentToolFields<M>(
	h: Html.H<M>,
	draft: AgentDraft,
	problems: DraftProblems,
	change: (draft: AgentDraft) => M,
	testing: {
		readonly accounts: typeof AgentTestAccounts.Type
		readonly choose: (row: string, account: typeof AgentTestAccount.Type | null) => M
	},
	openApi: {
		readonly visible: boolean
		readonly toggle: M
		readonly service: string | undefined
	},
) {
	const fallback = (result: { readonly _tag: string }) =>
		h.p
			.attr("role", "status")
			.children(
				result._tag === "Failure" ? "Could not load the tool editor." : "Loading tool editor…",
			)
	return [
		draft.builtins === undefined && draft.repliesOnly
			? null
			: AgentWorkspaceTools(h, {
					props: { toolset: draft.builtins ?? null, issue: workspaceToolIssue(draft) },
					fallback,
					onEmit: {
						Changed: ({ toolset }) => {
							const { builtins: _builtins, ...rest } = draft
							return change(toolset === null ? rest : { ...rest, builtins: toolset })
						},
					},
				}),
		toolSection(
			h,
			"MCP servers",
			"Choose a Vault for the server when setting up a Session or Automation.",
			[
				...draft.servers.map((server, index) => {
					const problem = problems.servers.get(index)
					const testAccount = testing.accounts[server.row]
					return AgentServerRow(h, {
						key: server.row,
						props: {
							server,
							problem,
							testAccount: testAccount?.server_url === server.url ? testAccount : undefined,
						},
						fallback,
						onEmit: {
							Changed: ({ server }) => change(withServer(draft, server)),
							Removed: () => change(withoutServer(draft, server.row)),
							TestAccount: ({ account }) => testing.choose(server.row, account),
						},
					})
				}),
				Button(h, { variant: "outline", size: "sm" })
					.attr("id", addServerId)
					.on("click", () => change({ ...draft, servers: [...draft.servers, newServer()] }))
					.children(Plus(h), "Add server"),
				h.a
					.attrs({ href: "/vaults", target: "_blank", rel: "noopener", ...sx(ui.link) })
					.children("Manage connection credentials (new tab)"),
			],
		),
		toolSection(h, "Custom tools", "Your app runs these tools. The turn waits for its result.", [
			...draft.customTools.map((tool, index) => {
				const problem = problems.customTools.get(index)
				return AgentCustomToolRow(h, {
					key: String(index),
					props: { tool, index, problem },
					fallback,
					onEmit: {
						Changed: ({ tool }) =>
							change({
								...draft,
								customTools: draft.customTools.map((entry, at) => (at === index ? tool : entry)),
							}),
						Removed: () =>
							change({
								...draft,
								customTools: draft.customTools.filter((_, at) => at !== index),
							}),
					},
				})
			}),
			Button(h, { variant: "outline", size: "sm" })
				.attr("id", addCustomToolId)
				.on(
					"click",
					change({
						...draft,
						customTools: [
							...draft.customTools,
							{ name: "", description: "", schema: EMPTY_SCHEMA },
						],
					}),
				)
				.children(Plus(h), "Add custom tool"),
		]),
		toolSection(h, "OpenAPI toolsets", "Choose which operations to expose.", [
			Button(h, { type: "button", variant: "outline", size: "sm" })
				.attr("aria-expanded", openApi.visible ? "true" : "false")
				.on("click", openApi.toggle)
				.children(openApi.visible ? "Hide OpenAPI editor" : "Edit OpenAPI toolsets"),
			openApi.visible
				? AgentOpenApiTools(h, {
						props: {
							apis: draft.apis ?? [],
							serverNames: draft.servers.map(({ name }) => name.trim()),
							service: openApi.service,
						},
						fallback,
						onEmit: {
							Changed: ({ apis }) => change({ ...draft, apis }),
						},
					})
				: null,
		]),
	]
}
