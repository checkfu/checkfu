import {
	AutomationCronSchedule,
	AutomationNodeId,
	AutomationSessionInputs,
	MAX_IDENTIFIER_LENGTH,
	NonNegativeInt,
	PositiveInt,
	ResourceId,
} from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as SchemaTransformation from "effect/SchemaTransformation"
import { CredentialId } from "../Vault/Credential.id.ts"
import { VaultId } from "../Vault/Vault.id.ts"
import { WorkspaceId } from "../Workspaces/Workspace.id.ts"
import { AutomationId } from "./Automation.id.ts"
import { onceText, onceTime } from "./OnceTime.ts"
import { nodeVisitKey } from "./WorkflowLoop.ts"

export { AutomationSessionInputs }

export {
	AutomationDescription,
	AutomationName,
	AutomationRunError,
	AutomationTrigger,
	CronExpression,
	MAX_AUTOMATION_ID_LENGTH,
	MAX_AUTOMATION_NAME_LENGTH,
	MAX_CRON_EXPRESSION_LENGTH,
	MAX_TIMEZONE_LENGTH,
	NonNegativeInt,
	PositiveInt,
	Timezone,
} from "@checkfu/sdk/Schemas"

export const LAST_INSTANT = 8_640_000_000_000_000

// Zero is a once time that does not name a real instant; decisions refuse it.
// Stored defaults use the same empty ID and zero version as the Automation snapshot.
export const StoredAutomationDefaultId = Schema.String.check(
	Schema.isMaxLength(MAX_IDENTIFIER_LENGTH),
)

export const OnceInstant = Schema.String.pipe(
	Schema.decodeTo(
		NonNegativeInt.check(Schema.isLessThanOrEqualTo(LAST_INSTANT)),
		SchemaTransformation.transform({ decode: onceTime, encode: onceText }),
	),
)

export const AutomationSchedule = Schema.Union([
	AutomationCronSchedule,
	Schema.Struct({ type: Schema.Literal("once"), at: OnceInstant }),
])
export type AutomationSchedule = typeof AutomationSchedule.Type

export const NO_SESSION_INPUTS: AutomationSessionInputs = {
	resources: [],
	vault_ids: [],
	mcp_server_credentials: [],
	machine_credentials: [],
	custom_tools: "refuse",
	approvals: "refuse",
}

export const overrideAutomationSessionInputs = (
	defaults: AutomationSessionInputs,
	override: Partial<AutomationSessionInputs>,
): AutomationSessionInputs => ({
	resources: override.resources ?? defaults.resources,
	vault_ids: override.vault_ids ?? defaults.vault_ids,
	mcp_server_credentials: override.mcp_server_credentials ?? defaults.mcp_server_credentials,
	machine_credentials: override.machine_credentials ?? defaults.machine_credentials,
	custom_tools: override.custom_tools ?? defaults.custom_tools,
	approvals: override.approvals ?? defaults.approvals,
})

export const hasAutomationSessionInputs = (override: Partial<AutomationSessionInputs>): boolean =>
	Object.keys(NO_SESSION_INPUTS).some((key) => Object.hasOwn(override, key))

export const MAX_AUTOMATION_SESSION_INPUTS_TEXT_LENGTH = 200_000

export const AutomationSessionInputsText = Schema.String.check(
	Schema.isMaxLength(MAX_AUTOMATION_SESSION_INPUTS_TEXT_LENGTH),
)

const sessionInputsJson = Schema.fromJsonString(AutomationSessionInputs)
const encodeSessionInputsJson = Schema.encodeUnknownOption(sessionInputsJson)
const fitsSessionInputsText = Schema.is(AutomationSessionInputsText)

export const encodeSessionInputs = (inputs: AutomationSessionInputs): string | undefined =>
	Option.getOrUndefined(Option.filter(encodeSessionInputsJson(inputs), fitsSessionInputsText))

const storedSessionInputsJson = Schema.fromJsonString(
	Schema.Struct({
		...AutomationSessionInputs.fields,
		approvals: AutomationSessionInputs.fields.approvals.pipe(
			Schema.withDecodingDefaultKey(Effect.succeed("refuse")),
		),
	}),
)

export const decodeSessionInputs = Schema.decodeOption(storedSessionInputsJson)

export const MAX_PAUSE_REASON_LENGTH = 128

export const PAUSED_MANUALLY = "manual"
export const SCHEDULE_EXHAUSTED = "schedule_exhausted"

export const PauseReason = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isMaxLength(MAX_PAUSE_REASON_LENGTH),
)

export const MAX_LIVE_AUTOMATIONS = 100
export const MAX_PENDING_CURSOR_SESSIONS = 64
export const MAX_MCP_EVENT_RECONCILIATIONS = 3

export const AutomationSessionPosition = Schema.Struct({
	after: Schema.NullOr(Schema.String.check(Schema.isMaxLength(512))),
	pending: Schema.Array(ResourceId).check(Schema.isMaxLength(MAX_PENDING_CURSOR_SESSIONS)),
})
export type AutomationSessionPosition = typeof AutomationSessionPosition.Type

const SessionCursorKey = Schema.String.check(Schema.isMaxLength(384))
const positions = Schema.Record(SessionCursorKey, AutomationSessionPosition)
const readPositions = Schema.decodeUnknownOption(Schema.fromJsonString(positions))
const utf8 = new TextEncoder()

export const sessionCursorPositions = (text: string) =>
	Option.getOrThrowWith(
		readPositions(text),
		() => new Error("The Automation Session cursors could not be read."),
	)

export const fitsSessionCursorPositions = (text: string) =>
	utf8.encode(text).byteLength <= 64 * 1024 &&
	Option.exists(readPositions(text), (values) => Object.keys(values).length <= 128)

export const mergeSessionCursorPosition = (
	staged: string,
	cursor: string,
	position: AutomationSessionPosition,
): string => JSON.stringify({ ...sessionCursorPositions(staged), [cursor]: position })

export const McpEventSubscriptionConfiguration = Schema.Struct({
	workspace_id: WorkspaceId,
	automation_id: AutomationId,
	vault_id: VaultId,
	credential_id: CredentialId,
	credential_revision: Schema.String,
	address: Schema.String,
	callback_url: Schema.String,
	event: Schema.String,
	arguments_json: Schema.String,
	reconcile_by_subscribe: Schema.Boolean,
})
export type McpEventSubscriptionConfiguration = typeof McpEventSubscriptionConfiguration.Type

export const workflowForkBranchId = (forkId: string, branch: number) => `${forkId}/${branch}`

export const workflowForkId = (runId: string, position: number) => `${runId}/parallel/${position}`

export const AutomationWait = Schema.Struct({
	node: AutomationNodeId,
	kind: Schema.Literals(["delay", "approval", "signal"]),
	message: Schema.NullOr(Schema.String),
	deadline: NonNegativeInt,
	token: Schema.optionalKey(ResourceId),
	visit: Schema.optionalKey(PositiveInt),
})
export type AutomationWait = typeof AutomationWait.Type

export const AutomationWaitResolution = Schema.Literals([
	"elapsed",
	"received",
	"approved",
	"declined",
	"timed_out",
	"cancelled",
])
export type AutomationWaitResolution = typeof AutomationWaitResolution.Type

export const automationWaitTimer = (node: string, visit = 1) =>
	`workflow-wait:${nodeVisitKey(node, visit)}`

export const AutomationStepStart = Schema.Struct({
	at: NonNegativeInt,
	stop: Schema.NullOr(Schema.Literals(["cancelled", "timed_out", "budget_exceeded"])),
})
export type AutomationStepStart = typeof AutomationStepStart.Type

export const AGENT_UNAVAILABLE = "agent_unavailable"
export const ENVIRONMENT_UNAVAILABLE = "environment_unavailable"
export const SESSION_CONFLICT = "session_conflict"
export const RESOURCE_UNAVAILABLE = "resource_unavailable"
export const AGENT_UNAVAILABLE_MESSAGE =
	"The automation's agent or pinned agent version is not available."
export const ENVIRONMENT_UNAVAILABLE_MESSAGE = "The automation's environment is not available."
export const RESOURCE_UNAVAILABLE_MESSAGE =
	"A file, artifact, skill or memory store the automation mounts is not available."
export const SESSION_CONFLICT_MESSAGE =
	"A session this run did not create already has the run's session id."
