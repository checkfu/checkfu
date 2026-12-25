import { readFileSync } from "node:fs"
import { glob } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { expect, it } from "vitest"

const root = fileURLToPath(new URL("../..", import.meta.url))
const snapshot = readFileSync(
	new URL("../forge/public-surface.snapshot.json", import.meta.url),
	"utf8",
)
const surface: {
	readonly cli: Readonly<
		Record<
			string,
			{
				readonly args: ReadonlyArray<unknown>
				readonly flags: ReadonlyArray<{
					readonly name: string
					readonly aliases: ReadonlyArray<string>
				}>
			}
		>
	>
} = JSON.parse(snapshot)

const flagsOf = (command: string) =>
	(surface.cli[command]?.flags ?? []).flatMap(({ name, aliases }) => [name, ...aliases])

const problemWith = (line: string): string | undefined => {
	const invocation = line.split(/\s(?:<<?|\||>|&&)/)[0] ?? ""
	const given = [...invocation.matchAll(/\s--(?:no-)?([a-z][a-z-]*)/g)].map(([, name]) => name)
	let command = "checkfu"
	for (const word of invocation.replace(/^checkfu(?:\s+--\S+\s+\S+)*\s*/, "").split(/[\s|]+/)) {
		if (`${command} ${word}` in surface.cli) {
			command += ` ${word}`
		} else {
			const isGroup = Object.keys(surface.cli).some((name) => name.startsWith(`${command} `))
			if (isGroup && /^[a-z]/.test(word)) {
				return `${command} has no command ${word}`
			}
			break
		}
	}
	const known = new Set([...flagsOf("checkfu"), ...flagsOf(command), "help", "version"])
	const unknown = given.find((flag) => flag !== undefined && !known.has(flag))
	return unknown === undefined ? undefined : `${command} has no flag --${unknown}`
}

it("shows only commands and flags the CLI has", async () => {
	const problems: Array<string> = []
	let checked = 0
	for await (const file of glob(
		[
			"apps/docs/**/*.mdx",
			"apps/cli/README.md",
			"README.md",
			"examples/**/README.md",
			"apps/api/public/SKILL.md",
		],
		{
			cwd: root,
			exclude: (name) => name.includes("node_modules"),
		},
	)) {
		const text = readFileSync(`${root}/${file}`, "utf8").replaceAll("\\\n", " ")
		for (const [, block, inline] of text.matchAll(
			/^\s*(?:\$ )?(checkfu [^\n]+)$|`(checkfu [^`\n]+)`/gm,
		)) {
			const line = block ?? inline ?? ""
			checked += 1
			const problem = problemWith(line)
			if (problem !== undefined) {
				problems.push(`${file}: ${problem} in "${line}"`)
			}
		}
	}
	expect(checked).toBeGreaterThan(200)
	expect(problems).toEqual([])
})
