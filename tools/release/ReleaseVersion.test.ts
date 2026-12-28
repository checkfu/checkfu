import { readFileSync } from "node:fs"
import { VERSION } from "@checkfu/sdk"
import { RELEASE_VERSION } from "@checkfu/sdk/Api"
import * as Schema from "effect/Schema"
import { expect, it } from "vitest"
import { GENERATED_API_VERSION } from "../../apps/mcp/src/generated/Tools.ts"

const versionOf = Schema.decodeUnknownSync(
	Schema.fromJsonString(Schema.Struct({ version: Schema.String })),
)
const openApiVersionOf = Schema.decodeUnknownSync(
	Schema.fromJsonString(Schema.Struct({ info: Schema.Struct({ version: Schema.String }) })),
)
const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8")

it("reports the TypeScript SDK package version", () => {
	expect(VERSION).toBe(versionOf(read("packages/sdk/package.json")).version)
})

it("reports the server version in the API documents and MCP tools", () => {
	expect(GENERATED_API_VERSION).toBe(RELEASE_VERSION)
	for (const document of [
		"openapi.json",
		"apps/api/public/openapi.json",
		"apps/docs/openapi.json",
	]) {
		expect(openApiVersionOf(read(document)).info.version, document).toBe(RELEASE_VERSION)
	}
})

it("gives the source-installed Python SDK a package version", () => {
	expect(read("packages/sdk-python/pyproject.toml")).toMatch(/^version = "\d+\.\d+\.\d+"$/mu)
})
