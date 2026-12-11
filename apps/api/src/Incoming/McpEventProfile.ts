import { parseYamlMapping } from "@checkfu/authoring/yaml"
import { parsePublicHttpsWebhookUrl } from "@checkfu/sdk/WebhookUrl"
import * as Context from "effect/Context"
import * as Schema from "effect/Schema"

const MAX_EVENTS_PER_PROFILE = 64
const MAX_ARGUMENTS_PER_EVENT = 32
const MAX_ENUM_VALUES = 32
const MIN_RENEWAL_TTL_MS = 60_000
const MAX_RENEWAL_TTL_MS = 30 * 24 * 60 * 60 * 1000
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"])

const REQUIRED_TUPLE_FIELDS = [
	"authorized_identity",
	"callback_url",
	"event",
	"canonical_arguments",
] as const

const hasNoControlOrSpace = (value: string): boolean => {
	for (let index = 0; index < value.length; index += 1) {
		const code = value.charCodeAt(index)
		if (code <= 0x20 || code === 0x7f) {
			return false
		}
	}
	return true
}

const isProfileId = (value: string): boolean => /^[a-z][a-z0-9-]{0,63}$/u.test(value)

const isEventName = (value: string): boolean =>
	value.length > 0 && value.length <= 128 && hasNoControlOrSpace(value)

const isArgName = (value: string): boolean =>
	value.length > 0 && value.length <= 64 && !FORBIDDEN_KEYS.has(value) && hasNoControlOrSpace(value)

const ArgumentScalar = Schema.Union([Schema.String, Schema.Finite, Schema.Boolean])

const RawArgumentConstraint = Schema.Struct({
	type: Schema.Literals(["string", "number", "boolean"]),
	required: Schema.optionalKey(Schema.Boolean),
	min_length: Schema.optionalKey(Schema.Int),
	max_length: Schema.optionalKey(Schema.Int),
	enum: Schema.optionalKey(Schema.Array(ArgumentScalar)),
})

const RawEventCapability = Schema.Struct({
	name: Schema.String,
	arguments: Schema.optionalKey(Schema.Record(Schema.String, RawArgumentConstraint)),
	additional_arguments: Schema.optionalKey(Schema.Boolean),
})

const RawMcpEventsSpec = Schema.Struct({
	discovery: Schema.Struct({
		capability: Schema.Literal("events"),
		delivery_mode: Schema.Literal("webhook"),
	}),
	events: Schema.Array(RawEventCapability),
	callback: Schema.Struct({
		signature: Schema.Literal("standard_webhooks"),
		challenge: Schema.Literal("verification"),
		replay: Schema.Literal("unsupported"),
		subscription_header: Schema.Literal("x-mcp-subscription-id"),
	}),
	renewal: Schema.Struct({
		stable_remote_id: Schema.Literal(true),
		ttl_ms: Schema.optionalKey(Schema.Int),
		min_ttl_ms: Schema.optionalKey(Schema.Int),
		max_ttl_ms: Schema.optionalKey(Schema.Int),
	}),
	reconciliation: Schema.Union([
		Schema.Struct({
			mode: Schema.Literal("uncertain_only"),
		}),
		Schema.Struct({
			mode: Schema.Literal("resubscribe_same_tuple"),
			evidence: Schema.String,
			same_tuple_fields: Schema.Array(Schema.String),
		}),
	]),
})

const CatalogMcpEventDefinition = Schema.Struct({
	format: Schema.Literal(1),
	id: Schema.String,
	name: Schema.String,
	reference: Schema.Struct({
		surfaces: Schema.Struct({
			mcp: Schema.Struct({
				url: Schema.String,
				events: RawMcpEventsSpec,
			}),
		}),
	}),
})

const CustomMcpEventDefinition = Schema.Struct({
	format: Schema.Literal(1),
	id: Schema.String,
	name: Schema.String,
	address: Schema.String,
	mcp_events: RawMcpEventsSpec,
})

const McpEventDefinitionInput = Schema.Union([CatalogMcpEventDefinition, CustomMcpEventDefinition])
const decodeMcpEventDefinition = Schema.decodeUnknownSync(McpEventDefinitionInput)

export interface McpEventArgumentConstraint {
	readonly type: "string" | "number" | "boolean"
	readonly required: boolean
	readonly min_length?: number
	readonly max_length?: number
	readonly enum?: ReadonlyArray<string | number | boolean>
}

export interface McpEventCapabilityProfile {
	readonly name: string
	readonly arguments: Readonly<Record<string, McpEventArgumentConstraint>>
	readonly additional_arguments: boolean
}

export interface McpEventManagedProfile {
	readonly id: string
	readonly name: string
	readonly address: string
	readonly discovery: {
		readonly capability: "events"
		readonly delivery_mode: "webhook"
	}
	readonly events: ReadonlyArray<McpEventCapabilityProfile>
	readonly callback: {
		readonly signature: "standard_webhooks"
		readonly challenge: "verification"
		readonly replay: "unsupported"
		readonly subscription_header: "x-mcp-subscription-id"
	}
	readonly renewal: {
		readonly stable_remote_id: true
		readonly ttl_ms?: number
		readonly min_ttl_ms?: number
		readonly max_ttl_ms?: number
	}
	readonly reconciliation: {
		readonly mode: "resubscribe_same_tuple" | "uncertain_only"
		readonly reconcile_by_subscribe: boolean
	}
}

export interface McpEventProfileLookup {
	readonly byAddress: (address: string) => McpEventManagedProfile | null
}

const normalizeApprovedAddress = (value: string): string => {
	if (value.includes("{") || value.includes("}")) {
		throw new Error("MCP event profile requires a concrete public HTTPS address.")
	}
	const parsed = parsePublicHttpsWebhookUrl(value)
	if (parsed === null) {
		throw new Error("MCP event profile address must be a public HTTPS URL.")
	}
	const url = new URL(parsed)
	if (url.hash !== "" || url.username !== "" || url.password !== "") {
		throw new Error("MCP event profile address cannot include credentials or fragments.")
	}
	return url.href
}

const compileArgumentConstraint = (
	eventName: string,
	argName: string,
	raw: typeof RawArgumentConstraint.Type,
): McpEventArgumentConstraint => {
	if (!isArgName(argName)) {
		throw new Error(`Invalid argument name "${argName}" on event "${eventName}".`)
	}
	const { type, required, min_length, max_length, enum: allowed } = raw
	if (min_length !== undefined && (type !== "string" || min_length < 0 || min_length > 4096)) {
		throw new Error(`Argument "${argName}" on event "${eventName}" has an invalid min_length.`)
	}
	if (max_length !== undefined && (type !== "string" || max_length < 1 || max_length > 4096)) {
		throw new Error(`Argument "${argName}" on event "${eventName}" has an invalid max_length.`)
	}
	if (min_length !== undefined && max_length !== undefined && min_length > max_length) {
		throw new Error(
			`Argument "${argName}" on event "${eventName}" has min_length greater than max_length.`,
		)
	}
	if (allowed !== undefined) {
		if (allowed.length === 0 || allowed.length > MAX_ENUM_VALUES) {
			throw new Error(`Argument "${argName}" on event "${eventName}" has an invalid enum list.`)
		}
		for (const item of allowed) {
			if (
				(type === "string" && typeof item !== "string") ||
				(type === "number" && typeof item !== "number") ||
				(type === "boolean" && typeof item !== "boolean")
			) {
				throw new Error(
					`Argument "${argName}" on event "${eventName}" has an enum value with mismatched type.`,
				)
			}
		}
	}
	return {
		type,
		required: required ?? false,
		...(min_length === undefined ? {} : { min_length }),
		...(max_length === undefined ? {} : { max_length }),
		...(allowed === undefined ? {} : { enum: allowed }),
	}
}

const compileEventCapability = (raw: typeof RawEventCapability.Type): McpEventCapabilityProfile => {
	if (!isEventName(raw.name)) {
		throw new Error("Each MCP event capability requires a valid event name.")
	}
	const compiledArgs: Record<string, McpEventArgumentConstraint> = {}
	if (raw.arguments !== undefined) {
		const entries = Object.entries(raw.arguments)
		if (entries.length > MAX_ARGUMENTS_PER_EVENT) {
			throw new Error(`Event "${raw.name}" exceeds the maximum argument constraint count.`)
		}
		for (const [argName, constraint] of entries) {
			compiledArgs[argName] = compileArgumentConstraint(raw.name, argName, constraint)
		}
	}
	return {
		name: raw.name,
		arguments: compiledArgs,
		additional_arguments: raw.additional_arguments ?? false,
	}
}

const checkTtl = (label: string, value: number | undefined): number | undefined => {
	if (value === undefined) {
		return undefined
	}
	if (value < MIN_RENEWAL_TTL_MS || value > MAX_RENEWAL_TTL_MS) {
		throw new Error(`MCP event profile ${label} must be a bounded millisecond integer.`)
	}
	return value
}

/** Compiles either a catalog ServiceDefinition or a custom profile definition through one validator. */
export const compileMcpEventProfile = (definition: unknown): McpEventManagedProfile => {
	const decoded = decodeMcpEventDefinition(definition)
	if (!isProfileId(decoded.id) || decoded.name.trim() === "") {
		throw new Error("An MCP event profile requires a valid id and a non-empty name.")
	}
	const rawAddress = "reference" in decoded ? decoded.reference.surfaces.mcp.url : decoded.address
	const profile =
		"reference" in decoded ? decoded.reference.surfaces.mcp.events : decoded.mcp_events
	const address = normalizeApprovedAddress(rawAddress)

	if (profile.events.length === 0 || profile.events.length > MAX_EVENTS_PER_PROFILE) {
		throw new Error("MCP event profile must declare a bounded non-empty list of webhook events.")
	}
	const seen = new Set<string>()
	const events: Array<McpEventCapabilityProfile> = []
	for (const entry of profile.events) {
		const compiled = compileEventCapability(entry)
		if (seen.has(compiled.name)) {
			throw new Error(`Duplicate MCP event capability "${compiled.name}".`)
		}
		seen.add(compiled.name)
		events.push(compiled)
	}

	const ttl_ms = checkTtl("renewal.ttl_ms", profile.renewal.ttl_ms)
	const min_ttl_ms = checkTtl("renewal.min_ttl_ms", profile.renewal.min_ttl_ms)
	const max_ttl_ms = checkTtl("renewal.max_ttl_ms", profile.renewal.max_ttl_ms)
	if (min_ttl_ms !== undefined && max_ttl_ms !== undefined && min_ttl_ms > max_ttl_ms) {
		throw new Error("MCP event profile renewal.min_ttl_ms cannot exceed renewal.max_ttl_ms.")
	}
	if (
		ttl_ms !== undefined &&
		((min_ttl_ms !== undefined && ttl_ms < min_ttl_ms) ||
			(max_ttl_ms !== undefined && ttl_ms > max_ttl_ms))
	) {
		throw new Error("MCP event profile renewal.ttl_ms must fall within [min_ttl_ms, max_ttl_ms].")
	}

	if (profile.reconciliation.mode === "resubscribe_same_tuple") {
		const { evidence, same_tuple_fields: fields } = profile.reconciliation
		const hasEvidence = evidence.trim().length > 0
		const hasAllFields =
			fields.length === REQUIRED_TUPLE_FIELDS.length &&
			REQUIRED_TUPLE_FIELDS.every((requiredField) => fields.includes(requiredField))
		if (!hasEvidence || !hasAllFields) {
			throw new Error(
				"Safe resubscribe reconciliation requires explicit evidence and same_tuple_fields.",
			)
		}
	}

	return {
		id: decoded.id,
		name: decoded.name.trim(),
		address,
		discovery: profile.discovery,
		events,
		callback: profile.callback,
		renewal: {
			stable_remote_id: true,
			...(ttl_ms === undefined ? {} : { ttl_ms }),
			...(min_ttl_ms === undefined ? {} : { min_ttl_ms }),
			...(max_ttl_ms === undefined ? {} : { max_ttl_ms }),
		},
		reconciliation: {
			mode: profile.reconciliation.mode,
			reconcile_by_subscribe: profile.reconciliation.mode === "resubscribe_same_tuple",
		},
	}
}

/** Parses YAML and compiles it through the same validator used for catalog profiles. */
export const compileMcpEventProfileYaml = (source: string): McpEventManagedProfile =>
	compileMcpEventProfile(parseYamlMapping(source))

export const validateMcpEventSubscriptionArgs = (
	profile: McpEventManagedProfile,
	eventName: string,
	args: Schema.JsonObject,
): boolean => {
	const capability = profile.events.find((entry) => entry.name === eventName)
	if (capability === undefined) {
		return false
	}
	for (const [key, value] of Object.entries(args)) {
		if (!isArgName(key)) {
			return false
		}
		const constraint = Object.hasOwn(capability.arguments, key)
			? capability.arguments[key]
			: undefined
		if (constraint === undefined) {
			if (!capability.additional_arguments) {
				return false
			}
			continue
		}
		if (constraint.type === "string") {
			if (typeof value !== "string") {
				return false
			}
			if (constraint.min_length !== undefined && value.length < constraint.min_length) {
				return false
			}
			if (constraint.max_length !== undefined && value.length > constraint.max_length) {
				return false
			}
		} else if (constraint.type === "number") {
			if (typeof value !== "number" || !Number.isFinite(value)) {
				return false
			}
		} else if (typeof value !== "boolean") {
			return false
		}
		if (constraint.enum !== undefined && !constraint.enum.includes(value)) {
			return false
		}
	}
	for (const [key, constraint] of Object.entries(capability.arguments)) {
		if (constraint.required && !Object.hasOwn(args, key)) {
			return false
		}
	}
	return true
}

export const makeMcpEventProfileLookup = (
	profiles: ReadonlyArray<McpEventManagedProfile>,
): McpEventProfileLookup => {
	const index = new Map<string, McpEventManagedProfile>()
	for (const profile of profiles) {
		if (index.has(profile.address)) {
			throw new Error(`Duplicate MCP event profile address "${profile.address}".`)
		}
		index.set(profile.address, profile)
	}
	return {
		byAddress: (address: string) => {
			const parsed = parsePublicHttpsWebhookUrl(address)
			if (parsed === null) {
				return null
			}
			return index.get(new URL(parsed).href) ?? null
		},
	}
}

export const emptyMcpEventProfileLookup: McpEventProfileLookup = makeMcpEventProfileLookup([])

export const McpEventProfiles = Context.Reference<McpEventProfileLookup>(
	"@checkfu/api/Incoming/McpEventProfiles",
	{ defaultValue: () => emptyMcpEventProfileLookup },
)
