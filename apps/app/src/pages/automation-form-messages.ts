import { UiSchema } from "@effect/ui"
import { Schema } from "effect"
import { Automation, CustomTools, Draft } from "../effect-ui/AutomationData.ts"
import { AddKind, ResourceRow, Workspace } from "../effect-ui/WorkspaceData.ts"

const Kind = Schema.Literals(["agent", "environment", "vault"])
export const WorkspaceChoiceKind = Schema.Literals(["agent", "environment"])
export const Text = Schema.Literals(["name", "description", "message", "expression", "timezone"])
export const Receipt = Schema.Struct({
	id: Schema.String,
	signedOut: Schema.Boolean,
	scope: Schema.NullOr(Schema.String),
	scopeChanged: Schema.Boolean,
	submitted: Draft,
})
export const Conflict = Schema.Struct({ label: Schema.String, value: Schema.NullOr(Schema.String) })
export const Recovery = Schema.NullOr(
	Schema.Literals(["signed-out", "ready-to-retry", "changed-scope"]),
)
export const Message = UiSchema.TaggedEnum({
	ChangeText: { field: Text, value: Schema.String },
	SetScheduled: { scheduled: Schema.Boolean },
	ChangeChoice: { kind: WorkspaceChoiceKind, id: Schema.String },
	OpenSetup: { kind: WorkspaceChoiceKind },
	CloseSetup: { id: Schema.optionalKey(Schema.String) },
	ChangeWorkspace: { workspace: Workspace },
	ChangeTools: { value: CustomTools },
	AddedResource: { kind: AddKind },
	ChangedResource: { row: ResourceRow },
	RemovedResource: { key: Schema.String },
	ToggleContext: {},
	ToggleFiles: {},
	FileSelected: { id: Schema.String },
	UploadBlocked: { blocked: Schema.Boolean },
	AttachmentSignInRequired: { key: Schema.String },
	AttachmentAuthenticated: {},
	DismissAttachmentSignIn: {},
	RemoveBinding: { name: Schema.String },
	More: { kind: Kind },
	Retry: { kind: Kind },
	RefreshChoices: {},
	RetryAgent: {},
	RetryEnvironment: {},
	RetryMounts: {},
	RetryCredentials: {},
	Authenticated: {},
	Submit: { confirmReview: Schema.Boolean },
	DiscardAttempt: {},
	Saved: { id: Schema.String },
	Review: { latest: Automation, draft: Draft, conflicts: Schema.Array(Conflict) },
	Accepted: { receipt: Receipt },
	Failed: {
		message: Schema.String,
		scope: Schema.NullOr(Schema.String),
		scopeChanged: Schema.Boolean,
		signedOut: Schema.Boolean,
		missing: Schema.Boolean,
	},
	CheckReceipt: {},
	Checked: {
		id: Schema.String,
		visible: Schema.Boolean,
		signedOut: Schema.Boolean,
		scopeChanged: Schema.Boolean,
	},
	Navigate: { href: Schema.String },
	Cancel: {},
})
