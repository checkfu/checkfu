import { expect, it } from "vitest"
import { covers, pathsNamed } from "../src/CheckTestInputs.ts"

it("reads the repository paths that a test names", () => {
	const source = `
		import { root } from "./helpers.ts"
		const page = new URL("../../../apps/docs/openapi.json", import.meta.url)
		const readme = join(REPO_ROOT, "README.md")
		const schema = resolve(root, "packages", "sdk", "package.json")
		const folder = "apps/docs/guides"
		const pages = new Glob("apps/docs/snippets/**/*.mdx")
		write("README.md", "text")
		send("application/json", "no/such/file.ts", "../..")
	`
	expect([...pathsNamed("tools/forge/test/Sample.test.ts", source)].toSorted()).toEqual([
		"README.md",
		"apps/docs/guides",
		"apps/docs/openapi.json",
		"apps/docs/snippets",
		"packages/sdk/package.json",
	])
})

it("takes a folder of inputs for everything in it, and a file for itself", () => {
	expect(covers("a-folder/**", "a-folder/b/c.mdx")).toBe(true)
	expect(covers("a-folder/**", "a-folder")).toBe(true)
	expect(covers("a-folder/**", "a-folder-too/a.mdx")).toBe(false)
	expect(covers("a-folder/file.json", "a-folder/file.json")).toBe(true)
	expect(covers("a-folder/file.json", "a-folder")).toBe(false)
})
