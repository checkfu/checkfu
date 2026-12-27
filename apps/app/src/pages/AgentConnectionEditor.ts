import { Button, ButtonLink, Callout } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Schema } from "effect"
import {
	agentConnectionUnavailable,
	parseAgentConnection,
	prepareAgentConnection,
	ReloadAgentConnection,
	ResolveAgentConnection,
} from "../agent-connection.ts"
import { draftOf, emptyDraft } from "../agent-draft.ts"
import { agentTestAccountLabel } from "../agent-test-setup.ts"
import { agentStyles } from "../agent-styles.ts"
import { Agent } from "../effect-ui/AgentData.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"
import {
	AgentEditorEventFields,
	AgentEditorEvents,
	AgentForm,
	testSessionPath,
} from "./AgentForm.ts"

const Message = UiSchema.TaggedEnum({
	...AgentEditorEventFields,
	Retry: {},
	Edit: {},
})

export const AgentConnectionEditor = Html.component({
	name: "AgentConnectionEditor",
	props: Schema.Struct({
		current: Schema.NullOr(Agent),
		connection: Schema.optionalKey(Schema.String),
		returnTo: Schema.optionalKey(Schema.String),
	}),
	model: Schema.Boolean,
	message: Message,
	events: AgentEditorEvents,
	restore: false,
	queries: {
		account: {
			query: ResolveAgentConnection,
			args: ({ props }) => parseAgentConnection(props.connection),
		},
	},
})
	.make({
		init: () => false,
		update: ($, message) => {
			if (message._tag === "Retry") {
				const connection = parseAgentConnection($.props.connection)
				return connection === undefined ? $.model : $.run(ReloadAgentConnection.make(connection))
			}
			if (message._tag === "ChangedEdit") {
				return $.set(true).emit(message)
			}
			return message._tag === "Edit" ? true : $.emit(message)
		},
		view: (h, editing) => {
			const { current, connection, returnTo } = h.props
			const query = h.queries.account
			const account = valueOf(query)
			const error = errorOf(query)
			const parsed = parseAgentConnection(connection)
			if (
				!editing &&
				parsed !== undefined &&
				(query.waiting || (account === undefined && error === undefined))
			) {
				return h.p.attr("role", "status").children("Checking the selected Vault account…")
			}
			const prepared =
				account === null || account === undefined
					? undefined
					: prepareAgentConnection(current === null ? emptyDraft : draftOf(current), account)
			const issue =
				parsed === undefined
					? "This connection link is invalid. Open the account again from its Vault."
					: error !== undefined
						? "Could not check this account. Try again."
						: prepared === undefined
							? agentConnectionUnavailable
							: "error" in prepared
								? prepared.error
								: undefined

			if (
				!editing &&
				current !== null &&
				current.replies_only !== true &&
				prepared?.savedName !== undefined
			) {
				const { credential_id, vault_id, server_url } = prepared.account
				const href = testSessionPath(current.id, current.version, [
					{ server: prepared.savedName, vault_id, credential_id },
				])
				return h.div
					.attrs(sx(agentStyles.form))
					.children(
						h.p
							.attrs(sx(ui.controlHint))
							.children(`Test account · ${agentTestAccountLabel(prepared.account)}`),
						h.p.children(`MCP server · ${prepared.savedName}`),
						h.code.attrs(sx(ui.codeSmall, ui.breakAnywhere)).children(server_url),
						h.div
							.attrs(sx(agentStyles.row))
							.children(
								ButtonLink(h, href).children(`Review test session · v${current.version}`),
								Button(h, { variant: "outline" })
									.on("click", Message.Edit())
									.children("Edit Agent setup"),
								Button(h, { variant: "ghost" }).on("click", Message.Cancelled()).children("Cancel"),
							),
					)
			}

			return h.div.attrs(sx(agentStyles.form)).children(
				issue === undefined
					? null
					: Callout(h, "error", [
							issue,
							error === undefined
								? null
								: Button(h, { size: "sm", variant: "outline" })
										.on("click", Message.Retry())
										.children("Retry account check"),
						]),
				AgentForm(h, {
					props: {
						current,
						...(returnTo === undefined ? {} : { returnTo }),
						...(prepared === undefined || "error" in prepared
							? {}
							: {
									bindingSetup: {
										draft: prepared.draft,
										testAccounts: { [prepared.row]: prepared.account },
									},
								}),
					},
					onEmit: {
						Finished: () => Message.Finished(),
						Cancelled: () => Message.Cancelled(),
						ChangedCreate: Message.ChangedCreate,
						ChangedEdit: Message.ChangedEdit,
					},
				}),
			)
		},
	})
	.pipe(Component.provide([ResolveAgentConnection.layer, ReloadAgentConnection.layer]))
