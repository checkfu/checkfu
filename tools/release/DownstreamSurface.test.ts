import { readFileSync } from "node:fs"
import { join } from "node:path"
import { Schema } from "effect"
import { describe, expect, it } from "vitest"
import { WORKSPACE_PACKAGE_SPECS, workspaceRepoRoot } from "./PackWorkspace.ts"

const PackageName = Schema.fromJsonString(Schema.Struct({ name: Schema.String }))
const Paths = Schema.fromJsonString(
	Schema.Struct({
		compilerOptions: Schema.Struct({
			paths: Schema.Record(Schema.String, Schema.Array(Schema.String)),
		}),
	}),
)

const read = (path: string): string => readFileSync(join(workspaceRepoRoot, path), "utf8")

describe("downstream surface", () => {
	it("resolves every extra TypeScript export the packer publishes", () => {
		const expected: Record<string, ReadonlyArray<string>> = {}
		for (const spec of WORKSPACE_PACKAGE_SPECS) {
			const { name } = Schema.decodeSync(PackageName)(read(join(spec.dir, "package.json")))
			for (const [subpath, target] of Object.entries(spec.extraExports ?? {})) {
				if (target.endsWith(".ts")) {
					expected[`${name}/${subpath.slice(2)}`] = [join("../..", spec.dir, target)]
				}
			}
		}
		const tsconfig = Schema.decodeSync(Paths)(read("packages/downstream-surface/tsconfig.json"))
		expect(tsconfig.compilerOptions.paths).toEqual(expected)
	})
})
