import { expect, it } from "vitest"
import { missingTypeInputs } from "../src/CheckTypeInputs.ts"

const packages = new Map(
	[
		{ name: "@sample/first", directory: "apps/first" },
		{ name: "@sample/second", directory: "apps/second" },
		{ name: "@sample/third", directory: "packages/third" },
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
			task === "@sample/first#typecheck" ? ["apps/second/oauth.ts", "apps/fourth/src/**"] : [],
		always: ["package.json", "tsconfig.base.json"],
	})

it("names a file that the compiler reads outside a package, its dependencies and its inputs", () => {
	expect(
		missing(
			"@sample/first",
			["apps/first", "packages/third"],
			"apps/first/src/Api.ts",
			"packages/third/src/Api.ts",
			"apps/second/oauth.ts",
			"apps/fourth/src/deep/Tools.ts",
			"package.json",
			"apps/second/oauth-form.ts",
			"tools/fifth/Build.ts",
		),
	).toEqual(["apps/second/oauth-form.ts", "tools/fifth/Build.ts"])
})

it("takes the inputs of a dependency's type check, and not those of any other package", () => {
	expect(
		missing("@sample/second", ["apps/second", "apps/first"], "apps/fourth/src/Tools.ts"),
	).toEqual([])
	expect(missing("@sample/second", ["apps/second"], "apps/fourth/src/Tools.ts")).toEqual([
		"apps/fourth/src/Tools.ts",
	])
})
