import { expect, it } from "vitest"
import { affectedIsEnough } from "../src/Typecheck.ts"

it("checks only the packages reached by a change inside the workspace's packages", () => {
	for (const file of [
		"apps/a-package/src/main.ts",
		"apps/another/src/a-page.tsx",
		"packages/a-package/src/Api.ts",
		"apps/docs/a-page.mdx",
		"release-notes/a-note.md",
	]) {
		expect(affectedIsEnough([file]), file).toBe(true)
	}
})

it.each([
	"bun.lock",
	"package.json",
	"turbo.json",
	"tsconfig.base.json",
	"tsconfig.stack.json",
	"oxlint.config.ts",
	"alchemy.run.ts",
	"tools/a-tool/Build.ts",
	".github/workflows/ci.yml",
	"patches/a.patch",
	"a-new-folder/file.ts",
])("checks every package for a change to %s, also beside one in a package", (file) => {
	expect(affectedIsEnough([file])).toBe(false)
	expect(affectedIsEnough(["apps/a-package/src/main.ts", file])).toBe(false)
})

it("checks every package when the change is empty or not known", () => {
	expect(affectedIsEnough([])).toBe(false)
	expect(affectedIsEnough(undefined)).toBe(false)
})
