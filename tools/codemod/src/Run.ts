/**
 * bun tools/codemod/src/Run.ts <codemod> [--write] [codemod options] [paths...]
 *
 * Runs a codemod over the tracked .ts and .tsx files (or those under the given paths). Prints a
 * diff by default; --write changes the files and formats them.
 */
import { execFileSync, spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { extname, join } from "node:path"
import { parseArgs } from "node:util"
import { rewriteImport } from "./codemods/RewriteImport.ts"

type Codemod = (
	path: string,
	source: string,
	options: Readonly<Record<string, string | undefined>>,
) => { readonly source: string; readonly skipped: ReadonlyArray<string> }

const required = (options: Readonly<Record<string, string | undefined>>, name: string): string => {
	const value = options[name]
	if (value === undefined || value === "") {
		throw new Error(`--${name} is required.`)
	}
	return value
}

const CODEMODS = new Map<string, Codemod>([
	[
		"RewriteImport",
		(path, source, options) =>
			rewriteImport(path, source, {
				from: required(options, "from"),
				to: required(options, "to"),
				...(options["names"] === undefined ? {} : { names: options["names"].split(",") }),
			}),
	],
])

const { values, positionals } = parseArgs({
	allowPositionals: true,
	options: {
		write: { type: "boolean", default: false },
		from: { type: "string" },
		to: { type: "string" },
		names: { type: "string" },
	},
})
const [name, ...paths] = positionals
const codemod = name === undefined ? undefined : CODEMODS.get(name)
if (codemod === undefined) {
	process.stderr.write(
		`Usage: bun run codemod <${[...CODEMODS.keys()].join("|")}> [--write] [paths...]\n`,
	)
	process.exit(2)
}

const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim()
const files = execFileSync(
	"git",
	["ls-files", "-z", "--", ...(paths.length === 0 ? ["."] : paths)],
	{
		cwd: root,
		encoding: "utf8",
	},
)
	.split("\0")
	.filter((file) => [".ts", ".tsx"].includes(extname(file)))

const options = { from: values.from, to: values.to, names: values.names }
const changed: Array<string> = []
const scratch = mkdtempSync(join(tmpdir(), "codemod-"))
try {
	for (const file of files) {
		const before = readFileSync(join(root, file), "utf8")
		const { source: after, skipped } = codemod(file, before, options)
		for (const line of skipped) {
			process.stderr.write(`skipped, not every name listed: ${line}\n`)
		}
		if (after === before) {
			continue
		}
		changed.push(file)
		if (values.write) {
			writeFileSync(join(root, file), after)
			continue
		}
		const next = join(scratch, "next")
		writeFileSync(next, after)
		const diff = spawnSync(
			"git",
			["diff", "--no-index", "--no-color", "--", join(root, file), next],
			{
				encoding: "utf8",
			},
		)
		process.stdout.write(
			diff.stdout.replaceAll(join(root, file), `/${file}`).replaceAll(next, `/${file}`),
		)
	}
} finally {
	rmSync(scratch, { recursive: true, force: true })
}
if (values.write && changed.length > 0) {
	execFileSync("bun", ["x", "oxfmt", ...changed], { cwd: root, stdio: "inherit" })
}
process.stderr.write(`${changed.length} file(s) ${values.write ? "changed" : "would change"}.\n`)
