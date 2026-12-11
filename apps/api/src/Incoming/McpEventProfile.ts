import { parseYamlMapping } from "@checkfu/authoring/yaml"
import { connectors } from "@checkfu/integrations/connectors"
import {
	canReconcileMcpEventSubscribe,
	mcpEventProfile,
	validateMcpEventArguments,
} from "@checkfu/integrations/mcp-events"
import type { McpEventProfile, McpEventProfileSource } from "@checkfu/integrations/mcp-events"
import { mcpSetup, mcpSetupUrl } from "@checkfu/integrations/mcp-setup"
import { validateDefinition } from "@checkfu/integrations/validate"
import type { ServiceDefinition } from "@checkfu/integrations/validate"
import { parsePublicHttpsWebhookUrl } from "@checkfu/sdk/WebhookUrl"
import * as Context from "effect/Context"
import type * as Schema from "effect/Schema"

export interface McpEventManagedProfile {
	readonly id: string
	readonly name: string
	readonly address: string
	readonly profile: McpEventProfile
	readonly reconcileBySubscribe: boolean
	readonly defaultTtlMs?: number
}

export interface McpEventProfileLookup {
	readonly byAddress: (address: string) => McpEventManagedProfile | null
	readonly list: () => ReadonlyArray<McpEventManagedProfile>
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

const isServiceDefinition = (
	definition: ReturnType<typeof validateDefinition> extends infer R
		? R extends { readonly ok: true; readonly definition: infer D }
			? D
			: never
		: never,
): definition is ServiceDefinition => !Object.hasOwn(definition.reference, "kind")

/** Compiles either a catalog ID or a custom ServiceDefinition through @checkfu/integrations/mcp-events. */
export const compileMcpEventProfile = (source: McpEventProfileSource): McpEventManagedProfile => {
	const profile = mcpEventProfile(source)
	if (profile === null) {
		throw new Error("This service does not declare a validated MCP Events profile.")
	}
	const setup = mcpSetup(source)
	if (setup === undefined || setup.settings.length > 0) {
		throw new Error(
			"MCP event profile requires a concrete MCP endpoint URL without unbound settings.",
		)
	}
	const address = normalizeApprovedAddress(mcpSetupUrl(source))
	const id = typeof source === "string" ? source : source.id
	const defaultTtlMs =
		profile.lease.defaultTtlSeconds === undefined
			? undefined
			: profile.lease.defaultTtlSeconds * 1000
	return {
		id,
		name: setup.name,
		address,
		profile,
		reconcileBySubscribe: canReconcileMcpEventSubscribe(profile),
		...(defaultTtlMs === undefined ? {} : { defaultTtlMs }),
	}
}

/** Parses custom YAML and validates/compiles it through the same @checkfu/integrations path as catalog profiles. */
export const compileMcpEventProfileYaml = (source: string): McpEventManagedProfile => {
	const checked = validateDefinition(parseYamlMapping(source), { issues: true })
	if (!checked.ok || !isServiceDefinition(checked.definition)) {
		const reason = checked.ok
			? "Expected a service definition, not a provider definition."
			: checked.issues.map(({ path, message }) => `${path}: ${message}`).join("; ")
		throw new Error(`Invalid MCP event profile definition: ${reason}`)
	}
	return compileMcpEventProfile(checked.definition)
}

export const validateMcpEventSubscriptionArgs = (
	entry: McpEventManagedProfile,
	eventName: string,
	args: Schema.JsonObject,
): boolean => {
	try {
		validateMcpEventArguments(entry.profile, eventName, args)
		return true
	} catch {
		return false
	}
}

export const makeMcpEventProfileLookup = (
	profiles: ReadonlyArray<McpEventManagedProfile>,
): McpEventProfileLookup => {
	const index = new Map<string, McpEventManagedProfile>()
	for (const entry of profiles) {
		if (index.has(entry.address)) {
			throw new Error(`Duplicate MCP event profile address "${entry.address}".`)
		}
		index.set(entry.address, entry)
	}
	return {
		byAddress: (address: string) => {
			const parsed = parsePublicHttpsWebhookUrl(address)
			if (parsed === null) {
				return null
			}
			return index.get(new URL(parsed).href) ?? null
		},
		list: () => [...index.values()],
	}
}

export const catalogMcpEventProfiles = (): McpEventProfileLookup => {
	const compiled: Array<McpEventManagedProfile> = []
	for (const id of Object.keys(connectors)) {
		if (mcpEventProfile(id) !== null) {
			const setup = mcpSetup(id)
			if (setup !== undefined && setup.settings.length === 0) {
				compiled.push(compileMcpEventProfile(id))
			}
		}
	}
	return makeMcpEventProfileLookup(compiled)
}

export const defaultMcpEventProfileLookup: McpEventProfileLookup = catalogMcpEventProfiles()

export const McpEventProfiles = Context.Reference<McpEventProfileLookup>(
	"@checkfu/api/Incoming/McpEventProfiles",
	{ defaultValue: () => defaultMcpEventProfileLookup },
)
