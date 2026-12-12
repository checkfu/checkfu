import {
	CreateAgentBody,
	CreateEnvironmentBody,
	CreateMemoryStoreBody,
	CreateVaultBody,
} from "@checkfu/sdk/Api"
import * as Schema from "effect/Schema"

export const projectSourceExtension =
	/\.(?:[yY][aA]?[mM][lL]|[jJ][sS][oO][nN]|[mM](?:[dD]|[aA][rR][kK][dD][oO][wW][nN]))$/u
const localReferencePattern = new RegExp(`(?:^\\.|/|${projectSourceExtension.source})`, "u")
export const looksLikeProjectPath = (value: string): boolean => localReferencePattern.test(value)

const metadata = (kind: string) => ({
	type: Schema.optionalKey(Schema.Literal(kind)),
	$schema: Schema.optionalKey(Schema.String),
})

export const projectSchemas = {
	agent: Schema.Struct({ ...CreateAgentBody.fields, ...metadata("agent") }),
	environment: Schema.Struct({ ...CreateEnvironmentBody.fields, ...metadata("environment") }),
	memory_store: Schema.Struct({ ...CreateMemoryStoreBody.fields, ...metadata("memory_store") }),
	vault: Schema.Struct({ ...CreateVaultBody.fields, ...metadata("vault") }),
}
