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
	.filter((file) => file.endsWith(".md") || file.endsWith(".mdx"))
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

// A heading's anchor: lower case, backticks and punctuation dropped, each space a hyphen.
const headingSlug = (heading: string) =>
	heading
		.trim()
		.toLowerCase()
		.replaceAll("`", "")
		.replaceAll(/[^\p{L}\p{N}\s_-]/gu, "")
		.trim()
		.replaceAll(/\s/gu, "-")

const anchorsOf = (text: string) => {
	const anchors = new Set<string>()
	let fenced = false
	for (const line of text.split("\n")) {
		if (/^\s*```/u.test(line)) {
			fenced = !fenced
			continue
		}
		const heading = fenced ? null : /^#{1,6}\s+(.+?)\s*#*$/u.exec(line)
		if (heading?.[1] !== undefined) {
			anchors.add(headingSlug(heading[1]))
		}
	}
	for (const match of text.matchAll(/\bid="([^"]+)"/gu)) {
		anchors.add(match[1] ?? "")
	}
	return anchors
}

const docsPage = (path: string) =>
	[`apps/docs${path}.mdx`, `apps/docs${path}/index.mdx`].find((candidate) =>
		existsSync(join(root, candidate)),
	)

it("points every docs link with a section anchor at a heading that exists on its page", () => {
	const anchored = /(?:\]\(|href=")((?:\/[^)\s"#]*)?#[^)\s"]+)[)"]/gu
	const broken = tracked
		.filter((file) => file.startsWith("apps/docs/"))
		.flatMap((file) =>
			[...readFileSync(join(root, file), "utf8").matchAll(anchored)].flatMap((match) => {
				const [path = "", anchor = ""] = (match[1] ?? "").split("#")
				const page = path === "" ? file : docsPage(path)
				return page !== undefined && anchorsOf(readFileSync(join(root, page), "utf8")).has(anchor)
					? []
					: [`${file}: ${match[1]}`]
			}),
		)
	expect(broken).toEqual([])
})

const servedForAgents = ["llms.txt", "SKILL.md"].map((name) => `apps/api/public/${name}`)

it("serves llms.txt and SKILL.md from the API, and every link in them leads to a page or a served file", () => {
	const broken = servedForAgents.flatMap((file) => {
		const path = join(root, file)
		if (!existsSync(path)) {
			return [`${file}: missing`]
		}
		return [...readFileSync(path, "utf8").matchAll(link)].flatMap((match) => {
			const target = match[1] ?? ""
			const docs = /^https:\/\/docs\.checkfu\.com\/([^#?]+)/u.exec(target)?.[1]
			const leads =
				docs !== undefined
					? existsSync(join(root, "apps/docs", `${docs}.mdx`))
					: target.startsWith("/") && existsSync(join(root, "apps/api/public", target))
			return leads ? [] : [`${file}: ${target}`]
		})
	})
	expect(broken).toEqual([])
	const readme = readFileSync(join(root, "README.md"), "utf8")
	const docsHome = readFileSync(join(root, "apps/docs/index.mdx"), "utf8")
	for (const file of servedForAgents) {
		expect(readme).toContain(`](${file})`)
		expect(docsHome).toContain(`](https://github.com/checkfu/checkfu/blob/main/${file})`)
	}
})
