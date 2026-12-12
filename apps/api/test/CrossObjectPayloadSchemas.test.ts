import { ModelUsageCalls } from "@checkfu/pi/usage"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import type * as SchemaAST from "effect/SchemaAST"
import { describe, expect, it } from "vitest"
import { ApiCalls } from "../src/ApiCalls.ts"
import { SessionHostCalls } from "../src/Harness/SessionHostCalls.ts"
import {
	SessionDeletionMarkerPayload,
	SessionPendingInputPayload,
	SessionStatusSyncOutboxPayload,
	SessionUsageSettlementOutboxPayload,
} from "../src/Session/SessionStore.ts"
import {
	TenantSettleWorkspaceBudgetsInputSchema,
	TenantSettleWorkspaceBudgetsResultSchema,
	TenantTurnContextInputSchema,
} from "../src/Tenant/Tenant.do.ts"
import { WEBHOOK_FANOUT_PAYLOADS } from "../src/Webhooks/FanoutPayloads.ts"
import {
	AutomationWaitSignalPayload,
	AutomationWaitTimeoutPayload,
} from "../src/Workflow/AutomationRun.do.ts"
import {
	StoredActiveWaitSchema,
	StoredPendingJoinSchema,
	StoredRunPositionSchema,
} from "../src/Workflow/AutomationRunExecutor.ts"

/**
 * Recursively inspects an Effect 4 `SchemaAST.AST` graph and reports any code-derived
 * decoding or constructor defaults.
 *
 * `Schema.TaggedStruct` attaches a `constructorDefault` to its required literal `_tag`
 * property for ergonomic `make()` construction while still requiring `_tag` on decode;
 * literal `_tag` constructor defaults are exempt, whereas every decoding default and
 * every other constructor default is rejected so deferred code updates across Durable
 * Objects never silently disagree on omitted fields.
 */
const findCodeDerivedDefaults = (
	ast: SchemaAST.AST,
	path: string,
	seen: Set<SchemaAST.AST> = new Set(),
	propertyName?: PropertyKey,
): ReadonlyArray<string> => {
	if (seen.has(ast)) {
		return []
	}
	seen.add(ast)

	const hits: Array<string> = []
	if (ast.context?.constructorDefault !== undefined) {
		const isTaggedStructLiteralTag = propertyName === "_tag" && ast._tag === "Literal"
		if (!isTaggedStructLiteralTag) {
			hits.push(`${path}: declares a constructor default`)
		}
	}

	if (ast.encoding !== undefined) {
		for (const link of ast.encoding) {
			const tx = link.transformation
			if (
				tx._tag === "Transformation" &&
				(tx.decode._tag === "TransformOptionalEffect" || tx.decode._tag === "TransformOptional")
			) {
				hits.push(`${path}: declares a decoding default (${tx.decode._tag})`)
			}
			hits.push(...findCodeDerivedDefaults(link.to, `${path}<encoded>`, seen))
		}
	}

	switch (ast._tag) {
		case "Objects": {
			for (const prop of ast.propertySignatures) {
				hits.push(
					...findCodeDerivedDefaults(prop.type, `${path}.${String(prop.name)}`, seen, prop.name),
				)
			}
			for (const sig of ast.indexSignatures) {
				hits.push(
					...findCodeDerivedDefaults(sig.parameter, `${path}[key]`, seen),
					...findCodeDerivedDefaults(sig.type, `${path}[value]`, seen),
				)
			}
			break
		}
		case "Arrays": {
			for (let i = 0; i < ast.elements.length; i += 1) {
				const element = ast.elements[i]
				if (element !== undefined) {
					hits.push(...findCodeDerivedDefaults(element, `${path}[${i}]`, seen))
				}
			}
			for (let i = 0; i < ast.rest.length; i += 1) {
				const rest = ast.rest[i]
				if (rest !== undefined) {
					hits.push(...findCodeDerivedDefaults(rest, `${path}[...${i}]`, seen))
				}
			}
			break
		}
		case "Union": {
			for (let i = 0; i < ast.types.length; i += 1) {
				const member = ast.types[i]
				if (member !== undefined) {
					hits.push(...findCodeDerivedDefaults(member, `${path}|${i}`, seen))
				}
			}
			break
		}
		case "Suspend": {
			hits.push(...findCodeDerivedDefaults(ast.thunk(), `${path}(suspend)`, seen))
			break
		}
		default:
			break
	}

	return hits
}

describe("Cross-object RPC payload schemas", () => {
	it("detects decoding and constructor defaults while allowing optionalKey and TaggedStruct _tag", () => {
		const WithDecodingDefaultKey = Schema.Struct({
			model: Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed("default-model"))),
		})
		const WithDecodingDefault = Schema.Struct({
			limit: Schema.Int.pipe(Schema.withDecodingDefault(Effect.succeed(100))),
		})
		const WithConstructorDefault = Schema.Struct({
			provider: Schema.String.pipe(Schema.withConstructorDefault(Effect.succeed("openai"))),
		})
		const ExplicitSchema = Schema.TaggedStruct("Turn", {
			model: Schema.String,
			effort: Schema.optionalKey(Schema.String),
		})

		expect(findCodeDerivedDefaults(WithDecodingDefaultKey.ast, "Test")).toHaveLength(1)
		expect(findCodeDerivedDefaults(WithDecodingDefault.ast, "Test")).toHaveLength(1)
		expect(findCodeDerivedDefaults(WithConstructorDefault.ast, "Test")).toHaveLength(1)
		expect(findCodeDerivedDefaults(ExplicitSchema.ast, "Explicit")).toEqual([])
	})

	it("forbids code-derived defaults across every ApiCalls, SessionHostCalls, ModelUsageCalls, and WebhookFanout payload schema", () => {
		const violations: Array<string> = []

		for (const [name, call] of Object.entries(ApiCalls)) {
			violations.push(
				...findCodeDerivedDefaults(call.args.ast, `ApiCalls.${name}.args`),
				...findCodeDerivedDefaults(call.result.ast, `ApiCalls.${name}.result`),
			)
		}
		for (const [name, call] of Object.entries(SessionHostCalls)) {
			violations.push(
				...findCodeDerivedDefaults(call.args.ast, `SessionHostCalls.${name}.args`),
				...findCodeDerivedDefaults(call.result.ast, `SessionHostCalls.${name}.result`),
			)
		}
		for (const [name, call] of Object.entries(ModelUsageCalls)) {
			violations.push(
				...findCodeDerivedDefaults(call.args.ast, `ModelUsageCalls.${name}.args`),
				...findCodeDerivedDefaults(call.result.ast, `ModelUsageCalls.${name}.result`),
			)
		}
		for (const [name, schema] of Object.entries(WEBHOOK_FANOUT_PAYLOADS)) {
			violations.push(...findCodeDerivedDefaults(schema.ast, `WEBHOOK_FANOUT_PAYLOADS.${name}`))
		}
		violations.push(
			...findCodeDerivedDefaults(SessionDeletionMarkerPayload.ast, "SessionDeletionMarker"),
			...findCodeDerivedDefaults(SessionPendingInputPayload.ast, "SessionPendingInput"),
			...findCodeDerivedDefaults(SessionStatusSyncOutboxPayload.ast, "SessionOutbox.status_sync"),
			...findCodeDerivedDefaults(
				SessionUsageSettlementOutboxPayload.ast,
				"SessionOutbox.usage_settlement",
			),
			...findCodeDerivedDefaults(
				AutomationWaitTimeoutPayload.ast,
				"AutomationRun.wait_timeout_payload",
			),
			...findCodeDerivedDefaults(
				AutomationWaitSignalPayload.ast,
				"AutomationRun.wait_signal_payload",
			),
			...findCodeDerivedDefaults(StoredActiveWaitSchema.ast, "AutomationRun.active_wait"),
			...findCodeDerivedDefaults(StoredPendingJoinSchema.ast, "AutomationRun.pending_join"),
			...findCodeDerivedDefaults(StoredRunPositionSchema.ast, "AutomationRun.position"),
			...findCodeDerivedDefaults(
				TenantTurnContextInputSchema.ast,
				"TenantDO.readTurnContext.input",
			),
			...findCodeDerivedDefaults(
				TenantSettleWorkspaceBudgetsInputSchema.ast,
				"TenantDO.settleWorkspaceBudgets.input",
			),
			...findCodeDerivedDefaults(
				TenantSettleWorkspaceBudgetsResultSchema.ast,
				"TenantDO.settleWorkspaceBudgets.result",
			),
		)

		expect(violations).toEqual([])
	})
})
