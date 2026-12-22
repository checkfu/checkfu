import { Router, UiSchema } from "effect/ui"
import { Schema } from "effect"
import { Approvals, Automation, CustomTools, Draft } from "../effect-ui/AutomationData.ts"
import { AddKind, ResourceRow, Workspace } from "../effect-ui/WorkspaceData.ts"

const Kind = Schema.Literals(["agent", "environment", "vault"])
export const WorkspaceChoiceKind = Schema.Literals(["agent", "environment"])
export const TriggerMode = Schema.Literals(["cron", "once", "manual"])
export const Text = Schema.Literals([
	"name",
	"description",
	"message",
	"expression",
	"timezone",
	"onceAt",
])
export const Conflict = Schema.Struct({ label: Schema.String, value: Schema.NullOr(Schema.String) })
export const Recovery = Schema.NullOr(
	Schema.Literals(["signed-out", "ready-to-retry", "changed-scope"]),
)
export const Message = UiSchema.TaggedEnum({
	ChangeText: { field: Text, value: Schema.String },
	SetTrigger: { trigger: TriggerMode },
	ScheduleVisibility: { visible: Schema.Boolean },
	ScheduleChecked: { at: Schema.Int, upcoming: Schema.Boolean },
	ScheduleExpired: {},
	SetWorkflow: { workflow: Schema.Boolean },
	ChangeChoice: { kind: WorkspaceChoiceKind, id: Schema.String },
	OpenSetup: { kind: WorkspaceChoiceKind },
	CloseSetup: { id: Schema.optionalKey(Schema.String) },
	ChangeWorkspace: { workspace: Workspace },
	ChangeTools: { value: CustomTools },
	ChangeApprovals: { value: Approvals },
	AddedResource: { kind: AddKind },
	ChangedResource: { row: ResourceRow },
	RemovedResource: { key: Schema.String },
	ToggleContext: {},
	ToggleFiles: {},
	FileSelected: { id: Schema.String, fromPicker: Schema.optional(Schema.Boolean) },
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
	Failed: {
		message: Schema.String,
		scope: Schema.NullOr(Schema.String),
		scopeChanged: Schema.Boolean,
		signedOut: Schema.Boolean,
		missing: Schema.Boolean,
	},
	Navigate: { href: Schema.String },
	ReviewNavigation: { attempt: Router.Attempt },
	KeepEditing: {},
	DiscardDraft: {},
	RetryBlocked: {},
	Cancel: {},
})
