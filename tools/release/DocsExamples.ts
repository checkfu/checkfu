import { readdir, readFile } from "node:fs/promises"
import { basename, join } from "node:path"

export interface DocsExample {
	/** Where the example is checked; a named file keeps its name, so its neighbours can import it. */
	readonly path: string
	readonly source: string
	/** The document and the line of the example's first line in it. */
	readonly document: string
	readonly line: number
	/** An example that imports something is a whole module. One that does not continues the text around it. */
	readonly complete: boolean
}

const fence = /^([ \t]*)```ts\b([^\n]*)\n([\s\S]*?)^\1```[ \t]*$/gmu

/** The examples of every page under `docs`, and of the `others`, whose paths start there. */
export const docsExamples = async (
	docs: string,
	others: ReadonlyArray<string>,
): Promise<ReadonlyArray<DocsExample>> => {
	const pages = (await readdir(docs, { recursive: true })).filter((file) => file.endsWith(".mdx"))
	const documents = [...pages.toSorted(), ...others]
	const examples = await Promise.all(
		documents.map(async (document) => {
			const text = await readFile(join(docs, document), "utf8")
			const taken = new Set<string>()
			return Array.from(text.matchAll(fence), (match): DocsExample => {
				const [, indent = "", label = "", body = ""] = match
				const line = text.slice(0, match.index).split("\n").length + 1
				const name = label.trim()
				const file = /^[\w-]+\.m?ts$/u.test(name) && !taken.has(name) ? name : `line-${line}.mts`
				taken.add(file)
				const source = body.replaceAll(new RegExp(`^${indent}`, "gmu"), "")
				return {
					path: join(document.replace(/\.mdx?$/u, "").replaceAll(/[\\/.]+/gu, "-"), basename(file)),
					source: /^(?:import|export) /mu.test(source) ? source : `${source}export {}\n`,
					document,
					line,
					complete: /^import /mu.test(source),
				}
			})
		}),
	)
	return examples.flat()
}

/** What an example without imports takes from the text around it. */
export const docsExampleGlobals = `import type Checkfu from "@checkfu/sdk"

type Made<Create extends (...input: Array<never>) => unknown> = Awaited<ReturnType<Create>>

declare global {
	const client: Checkfu
	const agent: Made<Checkfu["agents"]["create"]>
	const session: Made<Checkfu["sessions"]["create"]>
	const environment: Made<Checkfu["environments"]["create"]>
	const vault: Made<Checkfu["vaults"]["create"]>
	const credential: Made<Checkfu["vaults"]["credentials"]["create"]>
	const file: Made<Checkfu["files"]["upload"]>
	const agentId: string
	const sessionId: string
	const vaultId: string
	const credentialId: string
	const memoryId: string
	const storeId: string
}
`

/** "Cannot find name", with and without a suggestion, and for a shorthand property. */
const undeclaredName = new Set(["TS2304", "TS2552", "TS18004"])

/** The compiler's errors by where the example stands in the docs, without a fragment's undeclared names. */
export const docsExampleErrors = (
	examples: ReadonlyArray<DocsExample>,
	output: string,
): ReadonlyArray<string> => {
	const byPath = new Map(
		examples.map((example) => [example.path.replaceAll("\\", "/"), example] as const),
	)
	return Array.from(
		output.matchAll(/^(.+)\((\d+),\d+\): error (TS\d+): (.*)$/gmu),
		([, path = "", line, code = "", message]) => {
			const example = byPath.get(path)
			return example === undefined
				? [`${path}: ${code} ${message}`]
				: !example.complete && undeclaredName.has(code)
					? []
					: [`${example.document}:${example.line + Number(line) - 1} ${code} ${message}`]
		},
	).flat()
}
