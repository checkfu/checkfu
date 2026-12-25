import { parseYamlMapping } from "@checkfu/authoring/yaml"
import { validateDefinition } from "@checkfu/integrations/validate"
import type { ServiceDefinition } from "@checkfu/integrations/validate"
import { compileMcpEventProfile } from "../../src/Incoming/McpEventProfile.ts"
import type { McpEventManagedProfile } from "../../src/Incoming/McpEventProfile.ts"

const isServiceDefinition = (
	definition: ReturnType<typeof validateDefinition> extends infer R
		? R extends { readonly ok: true; readonly definition: infer D }
			? D
			: never
		: never,
): definition is ServiceDefinition => !Object.hasOwn(definition.reference, "kind")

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
