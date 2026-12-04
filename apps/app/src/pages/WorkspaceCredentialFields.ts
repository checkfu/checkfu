import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { font, space } from "@checkfu/ui/tokens.stylex"
import { Component } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import type { Agent } from "../effect-ui/AgentReads.ts"
import type { CredentialChecks, Server, VaultOptions } from "../effect-ui/WorkspaceCredentials.ts"
import type { Workspace } from "../effect-ui/WorkspaceData.ts"

const Options = Component.lazy("WorkspaceCredentialOptions", () =>
	import("./WorkspaceCredentialOptions.ts").then(
		({ WorkspaceCredentialOptions }) => WorkspaceCredentialOptions,
	),
)
const styles = stylex.create({
	fields: { display: "flex", flexDirection: "column", gap: space.md, minWidth: 0 },
	row: { display: "flex", alignItems: "center", gap: space.md, fontSize: font.control },
})
interface CredentialControls<M> {
	readonly change: (workspace: Workspace) => M
	readonly retry: M
	readonly retryVaults: M
	readonly moreVaults: M
}

export type ReviewTools = (typeof Agent.Type)["tools"] | null

export function WorkspaceCredentialFields<M>(
	h: Html.H<M>,
	workspace: Workspace,
	servers: ReadonlyArray<Server>,
	tools: ReviewTools | undefined,
	vaultOptions: VaultOptions,
	checks: CredentialChecks,
	checking: boolean,
	controls: CredentialControls<M>,
	error?: { readonly server: string; readonly message: string },
) {
	const { forMachine, machine, vaultIds } = workspace
	return h.div.attrs(sx(styles.fields)).children(
		h.label.attrs(sx(styles.row)).children(
			h.input
				.attr("type", "checkbox")
				.checked(forMachine)
				.on("change", ({ checked }) =>
					controls.change({ ...workspace, forMachine: checked, machine: checked ? machine : {} }),
				),
			"Use vault credentials from the session’s machine (command line tools)",
		),
		servers.length === 0 && !forMachine && vaultIds.length === 0
			? null
			: Options(h, {
					props: { workspace, servers, tools, vaultOptions, checks, checking, error },
					onEmit: {
						Changed: ({ workspace }) => controls.change(workspace),
						Retry: () => controls.retry,
						RetryVaults: () => controls.retryVaults,
						MoreVaults: () => controls.moreVaults,
					},
					fallback: () =>
						h.p.attrs({ role: "status", ...sx(ui.controlHint) }).children("Loading credentials…"),
				}),
	)
}
