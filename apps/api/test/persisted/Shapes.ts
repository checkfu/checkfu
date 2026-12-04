import { RUN_TURN_ACTIVITIES } from "@checkfu/domain/Session/RunTurn.saga"
import { AUTOMATION_RUN_ACTIVITIES } from "@checkfu/domain/Automation/AutomationRunActivities"
import { copyJson } from "@earendil-works/chord/json"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import * as SchemaIssue from "effect/SchemaIssue"
import * as SchemaTransformation from "effect/SchemaTransformation"
import { Checkfu } from "@checkfu/domain/Checkfu.model"
import { Webhooks } from "@checkfu/domain/Webhooks.model"
import { ApiCalls } from "../../src/Api.ts"
import { DOCUMENT_TABLES } from "../../src/ArtifactData/ArtifactDocuments.ts"
import {
	PROVIDER_CREDENTIALS_ACTIVE_INDEX,
	PROVIDER_CREDENTIALS_TABLE,
} from "../../src/Connection/ProviderCredentials.ts"
import { CUSTODY_TABLES } from "../../src/Connection/SecretCustody.ts"
import { OAUTH_GRANTS_TABLE, StoredOAuthGrant } from "../../src/Connection/OAuthGrantStore.ts"
import {
	OAUTH_AUTHORIZATIONS_TABLE,
	OAuthAuthorizationAttempt,
} from "../../src/Connection/OAuthAuthorizations.ts"
import { ArtifactManifest } from "../../src/Artifacts/ArtifactFiles.ts"
import { OwnerMarks } from "@checkfu/domain/Bytes/ByteOwnership"
import { ArtifactLinkClaims } from "../../src/Content/ArtifactLink.ts"
import { Vaults } from "@checkfu/domain/Vaults.model"
import { CHECKFU_PI_DOCS } from "@checkfu/cloudflare-harnesses/internal/Pi/PiDocRegistry"
import type { CheckfuPiDocSpec } from "@checkfu/cloudflare-harnesses/internal/Pi/PiDocRegistry"
import { PiAdmittedExecution, PiHarnessCalls } from "../../src/Pi/PiTurn.ts"
import { HarnessSettledTurn } from "@checkfu/cloudflare-harnesses/internal/Harness/TurnContract"
import { ModelUsage, PositiveInt } from "@checkfu/sdk/Schemas"
import { McpCatalogEntry } from "@checkfu/cloudflare-harnesses/mcp"
import { ActionMemo } from "@checkfu/cloudflare-harnesses/pi"
import { HarnessPauseRow } from "@checkfu/cloudflare-harnesses/internal/Harness/AlternateTurns"
import { HarnessActionRow } from "@checkfu/cloudflare-harnesses/internal/Harness/ToolActions"
import { CANCELLED_OPS_TABLE } from "@checkfu/cloudflare-harnesses/internal/Pi/TurnFence"
import { WEBHOOK_FANOUT_PAYLOADS } from "../../src/Webhooks/FanoutPayloads.ts"
import {
	RetainedWebhookQueueRestored,
	StoredDelivery,
	StoredHealthOutcome,
} from "../../src/Webhooks/WebhookDeliveryEngine.ts"
import { TURN_CALLS_TABLE } from "@checkfu/cloudflare-harnesses/internal/Pi/PiTurnCalls"

export type PersistedSchema = Schema.Codec<unknown, unknown, never, never>

export type PersistedKind =
	| "event"
	| "state"
	| "view"
	| "policy-delivery"
	| "scheduled-command"
	| "command-reply"
	| "saga-input"
	| "saga-step"
	| "saga-result"
	| "pi-doc"
	| "harness-call"
	| "harness-record"
	| "session-table"
	| "webhook-record"
	| "webhook-callback"
	| "vault-table"
	| "provider-credential-table"
	| "vault-record"
	| "artifact-data-table"
	| "artifact-object"
	| "artifact-marks"
	| "signed-link"
	| "api-call"

export interface PersistedShape {
	readonly id: string
	readonly kind: PersistedKind
	readonly schema: PersistedSchema
}

interface TaggedSchema extends PersistedSchema {
	readonly tag: string
}
interface CommandClass extends TaggedSchema {
	readonly reply: PersistedSchema | undefined
	readonly rejects: ReadonlyArray<unknown>
}
interface AggregateClass {
	readonly aggregateName: string
	readonly definition: {
		readonly state: PersistedSchema
		readonly events: ReadonlyArray<TaggedSchema>
		readonly commands: ReadonlyArray<CommandClass>
	}
}
interface ViewClass {
	readonly viewName: string
	readonly definition: { readonly version?: number; readonly state: PersistedSchema }
}
interface PolicySource {
	readonly kind?: string
	readonly viewName?: string
	readonly aggregateName?: string
	readonly definition?: { readonly state?: PersistedSchema }
}
interface PolicyClass {
	readonly policyName: string
	readonly definition: {
		readonly from: PolicySource | ReadonlyArray<PolicySource>
		readonly on: ReadonlyArray<PersistedSchema>
	}
}
interface SagaClass {
	readonly sagaName: string
	readonly workflow: {
		readonly payloadSchema: PersistedSchema
		readonly successSchema: PersistedSchema
	}
}
interface PersistedModelClass {
	readonly modelName: string
	readonly aggregates: ReadonlyArray<AggregateClass>
	readonly decisions?: ReadonlyArray<{ readonly command: CommandClass }>
	readonly views?: ReadonlyArray<ViewClass>
	readonly definitions?: { readonly policies?: ReadonlyArray<PolicyClass> }
	readonly sagas?: ReadonlyArray<SagaClass>
}

const commandReply = (model: string, command: CommandClass): PersistedShape => ({
	id: `command-reply:${model}/${command.tag}`,
	kind: "command-reply",
	schema: command.reply ?? Schema.Null,
})

const shapesOfModel = (model: PersistedModelClass): ReadonlyArray<PersistedShape> => {
	const shapes: Array<PersistedShape> = []
	const seenEventIds = new Set<string>()
	for (const aggregate of model.aggregates) {
		const owner = `${model.modelName}.${aggregate.aggregateName}`
		shapes.push({ id: `state:${owner}`, kind: "state", schema: aggregate.definition.state })
		for (const event of aggregate.definition.events) {
			const eventId = `event:${owner}/${event.tag}`
			if (seenEventIds.has(eventId)) {
				continue
			}
			seenEventIds.add(eventId)
			shapes.push({
				id: eventId,
				kind: "event",
				schema: event,
			})
		}
		for (const command of aggregate.definition.commands) {
			shapes.push(commandReply(model.modelName, command))
			if (command.rejects.length === 0) {
				shapes.push({
					id: `scheduled-command:${owner}/${command.tag}`,
					kind: "scheduled-command",
					schema: command,
				})
			}
		}
	}
	for (const decision of model.decisions ?? []) {
		shapes.push(commandReply(model.modelName, decision.command))
	}
	for (const view of model.views ?? []) {
		shapes.push({
			id: viewShapeId(model.modelName, view.viewName, view.definition.version ?? 0),
			kind: "view",
			schema: view.definition.state,
		})
	}
	for (const policy of model.definitions?.policies ?? []) {
		const from = policy.definition.from
		const sources: ReadonlyArray<PolicySource> = Array.isArray(from) ? from : [from]
		for (const source of sources) {
			if (
				source.kind === "View" &&
				source.viewName !== undefined &&
				source.definition?.state !== undefined
			) {
				shapes.push({
					id: policyDeliveryShapeId(model.modelName, policy.policyName, source.viewName),
					kind: "policy-delivery",
					schema: source.definition.state,
				})
			} else if (source.kind === "Aggregate" && source.aggregateName !== undefined) {
				shapes.push({
					id: policyDeliveryShapeId(model.modelName, policy.policyName, source.aggregateName),
					kind: "policy-delivery",
					schema: Schema.Union(policy.definition.on),
				})
			}
		}
	}
	for (const saga of model.sagas ?? []) {
		shapes.push(
			{
				id: `saga-input:${model.modelName}.${saga.sagaName}`,
				kind: "saga-input",
				schema: saga.workflow.payloadSchema,
			},
			{
				id: `saga-result:${model.modelName}.${saga.sagaName}`,
				kind: "saga-result",
				schema: saga.workflow.successSchema,
			},
		)
	}
	return shapes
}

export const viewShapeId = (model: string, view: string, version: number): string =>
	`view:${model}.${view}@v${version}`

export const policyDeliveryShapeId = (model: string, policy: string, view: string): string =>
	`policy-delivery:${model}.${policy}/${view}`

export const parseViewShapeId = (
	id: string,
): { readonly name: string; readonly version: number } | null => {
	const match = /^(view:.+)@v(\d+)$/.exec(id)
	return match?.[1] === undefined || match[2] === undefined
		? null
		: { name: match[1], version: Number(match[2]) }
}

export const piDocShapeId = (kind: string): string => `pi-doc:${kind}`

const validatePiDocRuntimeValue = (
	kind: string,
	version: number,
	validator: (input: unknown) => Effect.Effect<unknown, Schema.SchemaError>,
	rawValue: unknown,
): Effect.Effect<Readonly<Record<string, Schema.Json>>, SchemaIssue.Issue> =>
	Effect.try({
		try: (): Readonly<Record<string, Schema.Json>> => {
			const copied = copyJson(rawValue)
			if (copied === null || typeof copied !== "object" || Array.isArray(copied)) {
				throw new TypeError(`Pi doc "${kind}" v${version} value must be a JSON object`)
			}
			return copied
		},
		catch: (cause) =>
			new SchemaIssue.InvalidValue(
				{
					message: `Pi doc "${kind}" v${version} is not strict JSON: ${
						cause instanceof Error ? cause.message : String(cause)
					}`,
				},
				rawValue,
			),
	}).pipe(Effect.tap((copied) => validator(copied).pipe(Effect.mapError((error) => error.issue))))

export const piDocPersistedSchema = (spec: CheckfuPiDocSpec): PersistedSchema => {
	const def = spec.token.definition
	const family = def.family === true
	let conversationSemantics: {
		readonly history: "latest" | "rewindable"
		readonly fork: "asOf" | "current" | "initial"
	} | null = null
	if (def.scope === "conversation") {
		if (def.history === undefined || def.fork === undefined) {
			throw new Error(
				`Conversation-scoped Pi doc "${def.kind}" must declare both history and fork semantics`,
			)
		}
		conversationSemantics = { history: def.history, fork: def.fork }
	}
	const runtimeSchema = Schema.toType(spec.schema)
	const runtimeCodecJson = Schema.toCodecJson(runtimeSchema)
	const validateCurrent = Schema.decodeUnknownEffect(runtimeSchema)
	const value = Schema.Record(Schema.String, Schema.Json).annotate({
		description: JSON.stringify(Schema.toJsonSchemaDocument(runtimeCodecJson)),
	})
	const wireSchema =
		conversationSemantics !== null
			? Schema.Struct({
					version: Schema.Literal(def.version),
					scope: Schema.Literal("conversation" as const),
					history: Schema.Literal(conversationSemantics.history),
					fork: Schema.Literal(conversationSemantics.fork),
					family: Schema.Literal(family),
					value,
				})
			: Schema.Struct({
					version: Schema.Literal(def.version),
					scope: Schema.Literal(def.scope),
					family: Schema.Literal(family),
					value,
				})
	return wireSchema.pipe(
		Schema.decodeTo(
			runtimeCodecJson,
			SchemaTransformation.transformEffect({
				decode: (envelope) =>
					validatePiDocRuntimeValue(def.kind, def.version, validateCurrent, envelope.value),
				encode: (value: Schema.Json) =>
					validatePiDocRuntimeValue(def.kind, def.version, validateCurrent, value).pipe(
						Effect.map((copied) =>
							conversationSemantics !== null
								? {
										version: def.version,
										scope: "conversation" as const,
										history: conversationSemantics.history,
										fork: conversationSemantics.fork,
										family,
										value: copied,
									}
								: {
										version: def.version,
										scope: def.scope,
										family,
										value: copied,
									},
						),
					),
			}),
		),
	)
}

const SAGA_STEPS: ReadonlyArray<PersistedShape> = [
	...Object.values(RUN_TURN_ACTIVITIES).map((activity): PersistedShape => ({
		id: `saga-step:Checkfu.RunTurn/${activity.name}`,
		kind: "saga-step",
		schema: activity.success as unknown as PersistedSchema,
	})),
	...Object.values(AUTOMATION_RUN_ACTIVITIES).map((activity): PersistedShape => ({
		id: `saga-step:Checkfu.ExecuteAutomationRun/${activity.name}`,
		kind: "saga-step",
		schema: ("error" in activity
			? Schema.Exit(activity.success, activity.error, Schema.Defect())
			: activity.success) as unknown as PersistedSchema,
	})),
]

const PI_DOCS: ReadonlyArray<PersistedShape> = CHECKFU_PI_DOCS.map((spec): PersistedShape => ({
	id: piDocShapeId(spec.token.definition.kind),
	kind: "pi-doc",
	schema: piDocPersistedSchema(spec),
}))

const HARNESS_CALLS: ReadonlyArray<PersistedShape> = Object.entries(PiHarnessCalls).flatMap(
	([method, { args, result }]): ReadonlyArray<PersistedShape> => [
		{ id: `harness-call:PiHarness.${method}/args`, kind: "harness-call", schema: args },
		{ id: `harness-call:PiHarness.${method}/result`, kind: "harness-call", schema: result },
	],
)

const SESSION_TABLES: ReadonlyArray<PersistedShape> = [
	{
		id: "session-table:checkfu_cancelled_ops",
		kind: "session-table",
		schema: Schema.Literal(CANCELLED_OPS_TABLE),
	},
	{
		id: "session-table:checkfu_turn_calls",
		kind: "session-table",
		schema: Schema.Literal(TURN_CALLS_TABLE),
	},
]

const WEBHOOK_RECORDS: ReadonlyArray<PersistedShape> = [
	{
		id: "webhook-record:retained-sql-restored",
		kind: "webhook-record",
		schema: RetainedWebhookQueueRestored,
	},
	{
		id: "webhook-record:delivery",
		kind: "webhook-record",
		schema: StoredDelivery,
	},
	{
		id: "webhook-record:health_outcome",
		kind: "webhook-record",
		schema: StoredHealthOutcome,
	},
]

const WEBHOOK_CALLBACKS: ReadonlyArray<PersistedShape> = Object.entries(
	WEBHOOK_FANOUT_PAYLOADS,
).map(([name, schema]): PersistedShape => ({
	id: `webhook-callback:WebhookFanout/${name}`,
	kind: "webhook-callback",
	schema,
}))

const VAULT_TABLES: ReadonlyArray<PersistedShape> = Object.entries(CUSTODY_TABLES).map(
	([name, table]): PersistedShape => ({
		id: `vault-table:${name}`,
		kind: "vault-table",
		schema:
			name === "secrets"
				? Schema.Literals([
						table,
						"CREATE TABLE IF NOT EXISTS secrets (credential_id TEXT PRIMARY KEY, secret TEXT NOT NULL, target TEXT NOT NULL)",
					])
				: Schema.Literal(table),
	}),
)

const ARTIFACT_DATA_TABLES: ReadonlyArray<PersistedShape> = Object.entries(DOCUMENT_TABLES).map(
	([name, table]): PersistedShape => ({
		id: `artifact-data-table:${name}`,
		kind: "artifact-data-table",
		schema: Schema.Literal(table),
	}),
)

const ARTIFACT_OBJECTS: ReadonlyArray<PersistedShape> = [
	{ id: "artifact-object:manifest", kind: "artifact-object", schema: ArtifactManifest },
]

const ARTIFACT_MARKS: ReadonlyArray<PersistedShape> = [
	{ id: "artifact-marks:ArtifactObjects/marks", kind: "artifact-marks", schema: OwnerMarks },
	{ id: "artifact-marks:FileObjects/marks", kind: "artifact-marks", schema: OwnerMarks },
]

const SIGNED_LINKS: ReadonlyArray<PersistedShape> = [
	{ id: "signed-link:ArtifactLink/claims", kind: "signed-link", schema: ArtifactLinkClaims },
]

const API_CALLS: ReadonlyArray<PersistedShape> = Object.entries(ApiCalls).flatMap(
	([method, call]): ReadonlyArray<PersistedShape> => [
		{ id: `api-call:Api.${method}/args`, kind: "api-call", schema: call.args },
		{ id: `api-call:Api.${method}/result`, kind: "api-call", schema: call.result },
		...("error" in call
			? [{ id: `api-call:Api.${method}/error`, kind: "api-call" as const, schema: call.error }]
			: []),
	],
)

const HARNESS_RECORDS: ReadonlyArray<PersistedShape> = Object.entries({
	action: HarnessActionRow,
	"mcp-catalog": McpCatalogEntry,
	"pi-action-memo": ActionMemo,
	"pi-admitted-execution": PiAdmittedExecution,
	outcome: HarnessSettledTurn,
	pause: HarnessPauseRow,
	"pause-usage": ModelUsage,
	"reported-tools": Schema.Array(Schema.String),
	"tool-slot": PositiveInt,
}).map(([name, schema]) => ({
	id: `harness-record:${name}`,
	kind: "harness-record",
	schema: Schema.toType(schema),
}))

export const persistedShapes: ReadonlyArray<PersistedShape> = [
	...shapesOfModel(Checkfu as unknown as PersistedModelClass),
	...shapesOfModel(Webhooks as unknown as PersistedModelClass),
	...shapesOfModel(Vaults as unknown as PersistedModelClass),
	...SAGA_STEPS,
	...PI_DOCS,
	...HARNESS_CALLS,
	...HARNESS_RECORDS,
	...SESSION_TABLES,
	...WEBHOOK_RECORDS,
	...WEBHOOK_CALLBACKS,
	...VAULT_TABLES,
	{
		id: "provider-credential-table:provider_credentials",
		kind: "provider-credential-table",
		schema: Schema.Literal(PROVIDER_CREDENTIALS_TABLE),
	},
	{
		id: "provider-credential-table:provider_credentials_active",
		kind: "provider-credential-table",
		schema: Schema.Literal(PROVIDER_CREDENTIALS_ACTIVE_INDEX),
	},
	{
		id: "vault-table:oauth_grants",
		kind: "vault-table",
		schema: Schema.Literal(OAUTH_GRANTS_TABLE),
	},
	{ id: "vault-record:oauth_grants@1", kind: "vault-record", schema: StoredOAuthGrant },
	{
		id: "vault-table:oauth_authorizations_v1",
		kind: "vault-table",
		schema: Schema.Literal(OAUTH_AUTHORIZATIONS_TABLE),
	},
	{
		id: "vault-record:oauth_authorizations@1",
		kind: "vault-record",
		schema: OAuthAuthorizationAttempt,
	},
	...ARTIFACT_DATA_TABLES,
	...ARTIFACT_OBJECTS,
	...ARTIFACT_MARKS,
	...SIGNED_LINKS,
	...API_CALLS,
]

export const registryProblems = (
	shapes: ReadonlyArray<PersistedShape> = persistedShapes,
): ReadonlyArray<string> => {
	const problems: Array<string> = []
	const seen = new Set<string>()
	for (const shape of shapes) {
		if (seen.has(shape.id)) {
			problems.push(`${shape.id} is listed twice`)
		}
		seen.add(shape.id)
		if (shape.id.includes("undefined")) {
			problems.push(`${shape.id} has an unnamed part`)
		}
		if (!Schema.isSchema(shape.schema)) {
			problems.push(`${shape.id} is not a Schema`)
		}
	}
	for (const kind of [
		"event",
		"state",
		"view",
		"policy-delivery",
		"scheduled-command",
		"command-reply",
		"saga-input",
		"saga-step",
		"saga-result",
		"pi-doc",
		"harness-call",
		"harness-record",
		"session-table",
		"webhook-record",
		"webhook-callback",
		"vault-table",
		"provider-credential-table",
		"artifact-data-table",
		"artifact-object",
		"artifact-marks",
		"signed-link",
		"api-call",
	] as const) {
		if (!shapes.some((shape) => shape.kind === kind)) {
			problems.push(`no ${kind} shape was found`)
		}
	}
	return problems
}
