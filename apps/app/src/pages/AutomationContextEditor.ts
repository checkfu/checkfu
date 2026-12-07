import { Button, Callout, Field, Select } from "@checkfu/ui/controls"
import { Component } from "effect/ui"
import { Html, HtmlCommand } from "effect/ui/html"
import { sx } from "@checkfu/ui/sx"
import * as stylex from "@stylexjs/stylex"
import { Schema } from "effect"
import { Agent } from "../effect-ui/AgentReads.ts"
import { Approvals, CustomTools } from "../effect-ui/AutomationData.ts"
import { CredentialChecks, Server, VaultOptions } from "../effect-ui/WorkspaceCredentials.ts"
import { MountStatus, Workspace, WorkspaceItem } from "../effect-ui/WorkspaceData.ts"
import { AttachmentRecovery } from "./attachment-recovery.ts"
import { WorkspaceCredentialFields } from "./WorkspaceCredentialFields.ts"
import { WorkspaceFileUpload, WorkspaceSavedFiles } from "./WorkspaceFiles.ts"
import { WorkspaceResources } from "./WorkspaceResources.ts"
import { Message } from "./automation-form-messages.ts"

const styles = stylex.create({ contents: { display: "contents" } })
const SavedFilesTrigger = Html.ref("AutomationContextEditor.savedFiles", "button")

export const AutomationContextEditor = Html.component({
	name: "AutomationContextEditor",
	props: Schema.Struct({
		workspace: Workspace,
		servers: Schema.Array(Server),
		tools: Schema.optional(Schema.NullOr(Agent.fields.tools)),
		credentials: CredentialChecks,
		mountChecks: Schema.Array(Schema.Tuple([Schema.String, MountStatus])),
		mountErrors: Schema.Array(Schema.Tuple([Schema.String, Schema.String])),
		unused: Schema.Array(Schema.String),
		checkingCredentials: Schema.Boolean,
		customTools: CustomTools,
		approvals: Approvals,
		choosingFile: Schema.Boolean,
		attachmentRecovery: AttachmentRecovery,
		vaultOptions: Schema.Struct({ ...VaultOptions.fields, items: Schema.Array(WorkspaceItem) }),
	}),
	model: Schema.Null,
	message: Message,
	events: Message,
	restore: false,
}).make({
	init: () => null,
	update: ($, message) =>
		message._tag === "FileSelected" && message.fromPicker
			? $.emit(message).run(HtmlCommand.focus(SavedFilesTrigger, () => Component.noop))
			: $.emit(message),
	view: (h) => {
		const {
			workspace,
			servers,
			tools,
			credentials,
			mountChecks,
			mountErrors,
			unused,
			checkingCredentials,
			customTools,
			approvals,
			choosingFile,
			attachmentRecovery,
			vaultOptions,
		} = h.props
		return h.div.attrs(sx(styles.contents)).children(
			WorkspaceResources(h, workspace.resources, new Map(mountChecks), new Map(mountErrors), {
				tokens: false,
				add: (kind) => Message.AddedResource({ kind }),
				change: (row) => Message.ChangedResource({ row }),
				remove: (key) => Message.RemovedResource({ key }),
				retry: Message.RetryMounts(),
				openMemory: Message.Navigate({ href: "/memory-stores/new" }),
			}),
			WorkspaceFileUpload(h, {
				props: { mode: "attachment", attachmentRecovery },
				onEmit: {
					Uploaded: ({ id }) => Message.FileSelected({ id }),
					Blocked: ({ blocked }) => Message.UploadBlocked({ blocked }),
					SignInRequired: Message.AttachmentSignInRequired,
				},
			}),
			Button(h, { size: "sm", variant: "outline" })
				.ref(SavedFilesTrigger)
				.attr("aria-expanded", choosingFile ? "true" : "false")
				.on("click", Message.ToggleFiles())
				.children(choosingFile ? "Close saved Files" : "Choose a saved File"),
			choosingFile
				? WorkspaceSavedFiles(h, {
						props: {
							excluded: workspace.resources.flatMap((row) =>
								row.type === "file" ? [row.fileId] : [],
							),
						},
						onEmit: { Picked: ({ id }) => Message.FileSelected({ id, fromPicker: true }) },
					})
				: null,
			WorkspaceCredentialFields(
				h,
				workspace,
				servers,
				tools,
				{ ...vaultOptions, items: vaultOptions.items.filter(({ archived }) => !archived) },
				credentials,
				checkingCredentials,
				{
					change: (workspace) => Message.ChangeWorkspace({ workspace }),
					retry: Message.RetryCredentials(),
					retryVaults: Message.Retry({ kind: "vault" }),
					moreVaults: Message.More({ kind: "vault" }),
				},
			),
			unused.map((name) =>
				Callout(h, "error", [
					`${name} is not in the selected agent. `,
					Button(h, { variant: "ghost", size: "sm" })
						.on("click", Message.RemoveBinding({ name }))
						.children("Remove binding"),
				]).key(name),
			),
			Field(
				h,
				{
					id: "automation-tools",
					label: "Application tools",
				},
				(attrs) => [
					Select(h)
						.attrs(attrs)
						.value(customTools)
						.on("change", ({ value }) =>
							Message.ChangeTools({ value: value === "wait" ? "wait" : "refuse" }),
						)
						.children(
							h.option
								.attr("value", "refuse")
								.children("Refuse tools that need an application response"),
							h.option.attr("value", "wait").children("Wait for my application to respond"),
						),
				],
			),
			Field(
				h,
				{
					id: "automation-approvals",
					label: "Approvals",
					description:
						"Choose Wait for approval to pause before running tools set to Ask first. Use Review tool request in the run to allow or deny a call.",
				},
				(attrs) => [
					Select(h)
						.attrs(attrs)
						.value(approvals)
						.on("change", ({ value }) =>
							Message.ChangeApprovals({ value: value === "wait" ? "wait" : "refuse" }),
						)
						.children(
							h.option.attr("value", "refuse").children("Refuse tools that need approval"),
							h.option.attr("value", "wait").children("Wait for approval"),
						),
				],
			),
		)
	},
})
