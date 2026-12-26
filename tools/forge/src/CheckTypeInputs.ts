import { execFile } from "node:child_process"
import { relative, resolve } from "node:path"
import { promisify } from "node:util"
import * as Effect from "effect/Effect"
import { REPO_ROOT } from "./CheckDirectives.ts"
import { covers, FROM_ROOT, readTasks } from "./CheckTestInputs.ts"
import { trackedFiles } from "./NamedFiles.ts"

/** The repository's files that the compiler reads for a package's type check. */
const filesRead = async (directory: string): Promise<ReadonlyArray<string>> => {
	const { stdout } = await promisify(execFile)(
		"effect-tsgo",
		["tsc", "--noEmit", "--listFilesOnly", "-p", directory],
		{ cwd: REPO_ROOT, env: { ...process.env, PWD: REPO_ROOT }, maxBuffer: 64 * 1024 * 1024 },
	)
	const files = stdout
		.split("\n")
		.map((file) => relative(REPO_ROOT, file))
		.filter((file) => trackedFiles.has(file))
	if (files.length === 0) {
		throw new Error(`The compiler listed no file of the repository for ${directory}.`)
	}
	return files
}

/**
 * The files among `read` that can change without a new type check: Turbo answers from its cache. A
 * type check runs again after those of the package's dependencies, so their inputs count too.
 */
export const missingTypeInputs = (
	name: string,
	read: ReadonlyArray<string>,
	{ packages, reached, inputsOf, always }: Omit<ReturnType<typeof readTasks>, "tasks">,
): ReadonlyArray<string> => {
	const directories = reached(name)
	const inputs = [
		...always,
		...[...packages.values()]
			.filter(({ directory }) => directories.has(directory))
			.flatMap((at) => [`${at.directory}/**`, ...inputsOf(`${at.name}#typecheck`)]),
	]
	// The package.json of another package decides where an import from it leads.
	const manifests = [...packages.values()].flatMap(({ directory }) =>
		read.some((file) => file.startsWith(`${directory}/`)) ? [`${directory}/package.json`] : [],
	)
	return [...new Set([...read, ...manifests])].filter(
		(file) => !inputs.some((input) => covers(input, file)),
	)
}

const checkTypeInputs = Effect.gen(function* () {
	const tasks = readTasks()
	const checked = [...tasks.packages.values()].filter(
		({ scripts }) => scripts?.["typecheck"] !== undefined,
	)
	const missing = yield* Effect.forEach(
		checked,
		({ name, directory }) =>
			Effect.promise(() => filesRead(directory)).pipe(
				Effect.map((read) =>
					missingTypeInputs(name, read, tasks).map(
						(file) =>
							`The type check of ${directory} reads ${file}, which is not an input of it. Add "${FROM_ROOT}${file}" to "${name}#typecheck" in turbo.json.`,
					),
				),
			),
		{ concurrency: 4 },
	)
	return missing.flat()
})

if (process.argv[1] !== undefined && resolve(process.argv[1]) === import.meta.filename) {
	const missing = await Effect.runPromise(checkTypeInputs)
	if (missing.length > 0) {
		process.stderr.write(missing.join("\n") + "\n")
		process.exitCode = 1
	}
}
