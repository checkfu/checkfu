import { readFileSync, realpathSync } from "node:fs"
import { createRequire } from "node:module"
import { join } from "node:path"
import { Schema } from "effect"
import { describe, expect, it } from "vitest"
import { workspaceRepoRoot } from "./PackWorkspace.ts"

const Paths = Schema.fromJsonString(
	Schema.Struct({
		compilerOptions: Schema.Struct({
			paths: Schema.Record(Schema.String, Schema.Array(Schema.String)),
		}),
	}),
)

const read = (path: string): string => readFileSync(join(workspaceRepoRoot, path), "utf8")

describe("downstream surface", () => {
	it("resolves the public API document directly from the workspace package", () => {
		const require = createRequire(
			join(workspaceRepoRoot, "packages/downstream-surface/package.json"),
		)
		expect(require.resolve("@checkfu/api/public/openapi.json")).toBe(
			realpathSync(join(workspaceRepoRoot, "apps/api/public/openapi.json")),
		)
	})

	it("checks downstream imports without TypeScript path overrides", () => {
		const tsconfig = Schema.decodeSync(Paths)(read("packages/downstream-surface/tsconfig.json"))
		expect(tsconfig.compilerOptions.paths).toEqual({})
	})
})
