import { readFileSync } from "node:fs"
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

it("gives the server, the CLI and both SDKs one release number", () => {
	const release = versionOf(read("apps/cli/package.json")).version
	expect(RELEASE_VERSION).toBe(release)
	expect(GENERATED_API_VERSION).toBe(release)
	expect(versionOf(read("packages/sdk/package.json")).version).toBe(release)
	// The Python client is installed from a release's source, so it has that release's number.
	expect(read("packages/sdk-python/pyproject.toml").split("\n")).toContain(`version = "${release}"`)
	for (const document of [
		"openapi.json",
		"apps/api/public/openapi.json",
		"apps/docs/openapi.json",
	]) {
		expect(openApiVersionOf(read(document)).info.version, document).toBe(release)
	}
})
