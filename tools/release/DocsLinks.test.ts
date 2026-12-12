import { execFileSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { expect, it } from "vitest"

const root = fileURLToPath(new URL("../..", import.meta.url))
const tracked = execFileSync("git", ["ls-files", "README.md", "apps/docs"], {
	cwd: root,
	encoding: "utf8",
})
	.split("\n")
	.filter((file) => (file.endsWith(".md") || file.endsWith(".mdx")) && existsSync(join(root, file)))
const link = /\]\(([^)\s]+)\)/gu
const external = /^(?:[a-z][a-z0-9+.-]*:|#|\/)/iu

const resolves = (file: string, target: string) => {
	const path = resolve(root, dirname(file), target)
	return [path, `${path}.mdx`, `${path}.md`, join(path, "index.mdx")].some((candidate) =>
		existsSync(candidate),
	)
}

it("resolves every relative link in the README and the docs", () => {
	const broken = tracked.flatMap((file) =>
		[...readFileSync(join(root, file), "utf8").matchAll(link)].flatMap((match) => {
			const target = (match[1] ?? "").split("#")[0]?.split("?")[0] ?? ""
			return target.length === 0 || external.test(target) || resolves(file, target)
				? []
				: [`${file}: ${target}`]
		}),
	)
	expect(broken).toEqual([])
})
