import { expect, it } from "vitest"
import { missingTypeInputs } from "../src/CheckTypeInputs.ts"

const packages = new Map(
	[
		{ name: "@sample/api", directory: "apps/api" },
		{ name: "@sample/app", directory: "apps/app" },
		{ name: "@sample/sdk", directory: "packages/sdk" },
	].map((entry) => [entry.name, entry] as const),
)
const missing = (
	name: string,
	dependencies: ReadonlyArray<string>,
	...read: ReadonlyArray<string>
) =>
	missingTypeInputs(name, read, {
		packages,
		reached: () => new Set(dependencies),
		inputsOf: (task) =>
			task === "@sample/api#typecheck" ? ["apps/app/oauth.ts", "apps/mcp/src/**"] : [],
		always: ["package.json", "tsconfig.base.json"],
	})

it("names a file that the compiler reads outside a package, its dependencies and its inputs", () => {
	expect(
		missing(
			"@sample/api",
			["apps/api", "packages/sdk"],
			"apps/api/src/Api.ts",
			"packages/sdk/src/Api.ts",
			"apps/app/oauth.ts",
			"apps/mcp/src/deep/Tools.ts",
			"package.json",
			"apps/app/oauth-form.ts",
			"tools/release/Build.ts",
		),
	).toEqual(["apps/app/oauth-form.ts", "tools/release/Build.ts"])
})

it("takes the inputs of a dependency's type check, and not those of any other package", () => {
	expect(missing("@sample/app", ["apps/app", "apps/api"], "apps/mcp/src/Tools.ts")).toEqual([])
	expect(missing("@sample/app", ["apps/app"], "apps/mcp/src/Tools.ts")).toEqual([
		"apps/mcp/src/Tools.ts",
	])
})
