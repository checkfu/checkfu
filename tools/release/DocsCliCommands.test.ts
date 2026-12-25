import { readFileSync } from "node:fs"
import { glob } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { expect, it } from "vitest"
import { parse } from "yaml"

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
					readonly type: string
				}>
			}
		>
	>
} = JSON.parse(snapshot)

const flagsOf = (command: string) =>
	(surface.cli[command]?.flags ?? []).flatMap(({ name, aliases }) => [name, ...aliases])

const STRUCTURED = "JSON|YAML|@FILE"
/** Structured flags whose field also takes plain text or a number. */
const TAKES_SCALAR = new Set([
	"checkfu automations run-with-input --input",
	"checkfu otel-exporters create --sample-rate",
	"checkfu runs batch --agent",
	"checkfu runs create --agent",
	"checkfu sessions select-runtime --model",
])
/** Structured flags whose field also takes null. */
const TAKES_NULL = new Set(["checkfu automations unpause --schedule"])
const shellWord = String.raw`(?:'[^']*'|"(?:\\.|[^"\\])*"|[^\s'"])+`

/** A shell word as the command receives it, with an ID for each variable. */
const unquoted = (text: string) =>
	text
		.replaceAll(/'([^']*)'|"((?:\\.|[^"\\])*)"/g, (_, single?: string, double?: string) =>
			single === undefined ? (double ?? "").replaceAll(/\\(["\\$`])/g, "$1") : single,
		)
		.replaceAll(/\$(?:\{\w+\}|\w+)/g, "vlt_1")

/** Whether the CLI reads a structured flag's value as an object or a list, not as one string. */
const isStructured = (value: string) => {
	if (value.startsWith("@")) {
		return true
	}
	try {
		const parsed: unknown = parse(value)
		return typeof parsed === "object" && parsed !== null
	} catch {
		return false
	}
}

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
	if (unknown !== undefined) {
		return `${command} has no flag --${unknown}`
	}
	const scalar = (surface.cli[command]?.flags ?? []).find(({ name, type }) => {
		const value = new RegExp(`\\s--${name}[ =](${shellWord})`).exec(line)?.[1]
		return (
			type === STRUCTURED &&
			!TAKES_SCALAR.has(`${command} --${name}`) &&
			value !== undefined &&
			!(value === "null" && TAKES_NULL.has(`${command} --${name}`)) &&
			!isStructured(unquoted(value))
		)
	})
	return scalar === undefined ? undefined : `--${scalar.name} takes JSON or YAML`
}

it("reads a structured flag's value as the CLI does", () => {
	const create = "checkfu inbound-channels:pairing-codes create --channel-id c --vault-ids"
	expect(problemWith(`${create} "$VAULT_ID"`)).toBe("--vault-ids takes JSON or YAML")
	expect(problemWith(`${create} "[\\"$VAULT_ID\\"]"`)).toBeUndefined()
	expect(problemWith(`${create} '["vlt_1"]'`)).toBeUndefined()
	expect(problemWith(`${create} @vaults.yaml`)).toBeUndefined()
	expect(problemWith(`${create} null`)).toBe("--vault-ids takes JSON or YAML")
	const unpause = "checkfu automations unpause --automation-id a --schedule"
	expect(problemWith(`${unpause} null`)).toBeUndefined()
	expect(problemWith(`${unpause} "0 9 * * *"`)).toBe("--schedule takes JSON or YAML")
})

it("shows only commands, flags and structured values the CLI takes", async () => {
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
