import { expect, it } from "vitest"
import { covers, pathsNamed, taskOf, readTasks, testInputsCover } from "../src/CheckTestInputs.ts"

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

it("checks a test file against the task whose script names it", () => {
	const scripts = {
		test: "vitest run --exclude Package.test.ts",
		"test:package": "vitest run Package.test.ts",
		"test:once": "vitest run Other.test.ts",
	}
	const task = (file: string) => taskOf(file, scripts, (name) => name !== "test:once")
	expect(task("packages/sample/Package.test.ts")).toBe("test:package")
	expect(task("packages/sample/Other.test.ts")).toBe("test")
})

it("requires an explicit input when a downstream test reads an API test excluded from transit", () => {
	const tasks = readTasks()
	const downstream = testInputsCover("@checkfu/release", tasks)
	expect(downstream("apps/api/test/Example.test.ts")).toBe(false)
	expect(downstream("apps/api/test/Example.test.ts", ["apps/api/test/**"])).toBe(true)
	expect(downstream("apps/api/test")).toBe(false)
	expect(downstream("apps/api", ["apps/api/test/**"])).toBe(true)
	expect(downstream("apps/api/test/helpers/Example.test.ts")).toBe(true)
	expect(downstream("apps/api/test/Example.ts")).toBe(true)
	expect(testInputsCover("@checkfu/api", tasks)("apps/api/test/Example.test.ts")).toBe(true)
})
