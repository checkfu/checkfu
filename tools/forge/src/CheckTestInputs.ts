import { readFileSync } from "node:fs"
import { basename, dirname, matchesGlob, resolve } from "node:path"
import * as Schema from "effect/Schema"
import { parseSync, Visitor } from "oxc-parser"
import { REPO_ROOT } from "./CheckDirectives.ts"
import { pathsFrom, trackedFiles } from "./NamedFiles.ts"

const Manifest = Schema.fromJsonString(
	Schema.Struct({
		name: Schema.String,
		scripts: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
		dependencies: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
		devDependencies: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
	}),
)
const Turbo = Schema.fromJsonString(
	Schema.Struct({
		globalDependencies: Schema.Array(Schema.String),
		tasks: Schema.Record(
			Schema.String,
			Schema.Struct({ inputs: Schema.optionalKey(Schema.Array(Schema.String)) }),
		),
	}),
)
export const FROM_ROOT = "$TURBO_ROOT$/"
/** Turbo runs every task when one of these changes. */
const EVERY_TASK = ["package.json", "turbo.json", "bun.lock"]

const read = (file: string) => readFileSync(resolve(REPO_ROOT, file), "utf8")
const directories = new Set<string>()
for (const file of trackedFiles) {
	for (let path = dirname(file); path !== "."; path = dirname(path)) {
		directories.add(path)
	}
}

export const covers = (input: string, path: string): boolean =>
	input.endsWith("/**") ? `${path}/`.startsWith(input.slice(0, -2)) : input === path

/**
 * The repository paths that a test file names: a string that holds a directory, and strings that
 * are joined onto the repository root.
 */
export const pathsNamed = (file: string, source: string): ReadonlySet<string> => {
	const values = new Set<string>()
	new Visitor({
		Literal(node) {
			if (
				typeof node.value === "string" &&
				node.value.includes("/") &&
				!node.value.endsWith("..")
			) {
				values.add(node.value)
			}
		},
		CallExpression(node) {
			const [root, ...rest] = node.arguments
			if (
				node.callee.type === "Identifier" &&
				(node.callee.name === "join" || node.callee.name === "resolve") &&
				root?.type === "Identifier" &&
				/root$/iu.test(root.name)
			) {
				const parts = rest.flatMap((part) =>
					part.type === "Literal" && typeof part.value === "string" && !part.value.endsWith("..")
						? [part.value]
						: [],
				)
				if (parts.length > 0 && parts.length === rest.length) {
					values.add(parts.join("/"))
				}
			}
		},
	}).visit(parseSync(file, source).program)
	return new Set(pathsFrom(file, values, (path) => trackedFiles.has(path) || directories.has(path)))
}

/** The task that runs a test file: the one whose script names it, or else "test". */
export const taskOf = (
	file: string,
	scripts: Readonly<Record<string, string>>,
	hasTask: (task: string) => boolean,
) =>
	Object.keys(scripts).find(
		(task) =>
			task.startsWith("test:") &&
			hasTask(task) &&
			scripts[task]?.split(" ").includes(basename(file)),
	) ?? "test"

/** The workspace's packages, and what counts as an input of their tasks in turbo.json. */
export const readTasks = () => {
	const { globalDependencies, tasks } = Schema.decodeSync(Turbo)(read("turbo.json"))
	const packages = new Map(
		[...directories].flatMap((directory) => {
			const file = `${directory}/package.json`
			if (directory.split("/").length !== 2 || !trackedFiles.has(file)) {
				return []
			}
			const manifest = Schema.decodeSync(Manifest)(read(file))
			return [[manifest.name, { ...manifest, directory }] as const]
		}),
	)
	const reached = (name: string, found = new Set<string>()): ReadonlySet<string> => {
		const at = packages.get(name)
		if (at !== undefined && !found.has(at.directory)) {
			found.add(at.directory)
			for (const dependency of Object.keys({ ...at.dependencies, ...at.devDependencies })) {
				reached(dependency, found)
			}
		}
		return found
	}
	const inputsOf = (task: string) =>
		(tasks[task]?.inputs ?? []).flatMap((input) =>
			input.startsWith(FROM_ROOT) ? [input.slice(FROM_ROOT.length)] : [],
		)

	return { packages, reached, inputsOf, tasks, always: [...EVERY_TASK, ...globalDependencies] }
}

/** A package tests its own files. Its dependencies propagate only their transit inputs. */
export const testInputsCover = (
	name: string,
	{ packages, reached, tasks }: ReturnType<typeof readTasks>,
) => {
	const included = [...reached(name)].map((path) => `${path}/**`)
	const excluded = [...packages.values()].flatMap((dependency) =>
		dependency.name === name
			? []
			: (tasks[`${dependency.name}#transit`]?.inputs ?? []).flatMap((input) =>
					input.startsWith("!") ? [`${dependency.directory}/${input.slice(1)}`] : [],
				),
	)
	return (path: string, inputs: ReadonlyArray<string> = []) =>
		inputs.some((input) => covers(input, path)) ||
		(included.some((input) => covers(input, path)) &&
			!excluded.some(
				(glob) =>
					matchesGlob(path, glob) ||
					(glob.startsWith(`${path}/`) && !inputs.some((input) => covers(input, glob))),
			))
}

/** Lists the paths that a package's tests name and that do not make a pull request run them. */
export const checkTestInputs = (): ReadonlyArray<string> => {
	const config = readTasks()
	const { packages, inputsOf, tasks, always: everyTask } = config
	return [...packages.values()].flatMap(({ name, directory, scripts }) => {
		if (scripts?.["test"] === undefined) {
			return []
		}
		const covered = testInputsCover(name, config)
		const tests = Map.groupBy(
			[...trackedFiles].filter(
				(file) =>
					file.startsWith(`${directory}/`) &&
					(/\.test\.tsx?$/u.test(file) || /\/test\/(?!workerd\/).*\.tsx?$/u.test(file)),
			),
			(file) => taskOf(file, scripts, (task) => tasks[`${name}#${task}`] !== undefined),
		)
		return [...tests].flatMap(([task, own]) => {
			const always = [...everyTask, ...inputsOf(`${name}#${task}`)]
			const files = new Set(own)
			const missing: Array<string> = []
			for (const file of files) {
				const inputs = file.startsWith(`${directory}/Docs`)
					? [...always, ...inputsOf(`${name}#test:docs`)]
					: always
				for (const path of pathsNamed(file, read(file))) {
					// A helper that lies beside the tests, not in a test folder. A task that names single
					// files of another package also needs what those files load.
					if (
						/\.tsx?$/u.test(path) &&
						(dirname(path) === directory || (task !== "test" && !covered(path)))
					) {
						files.add(path)
					}
					if (!covered(path, inputs)) {
						missing.push(
							`${file} names ${path}, which is not an input of its test task. Add "${FROM_ROOT}${path}${directories.has(path) ? "/**" : ""}" to "${name}#${task}" in turbo.json.`,
						)
					}
				}
			}
			return missing
		})
	})
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === import.meta.filename) {
	const missing = checkTestInputs()
	if (missing.length > 0) {
		process.stderr.write(missing.join("\n") + "\n")
		process.exitCode = 1
	}
}
