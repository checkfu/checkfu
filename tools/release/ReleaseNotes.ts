import * as Schema from "effect/Schema"
import { execFileSync } from "node:child_process"
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { basename, join, resolve } from "node:path"
import { apiBreaks } from "./ApiBreaks.ts"

export const NOTES_DIRECTORY = "release-notes"
export const SURFACE_SNAPSHOT = "tools/forge/public-surface.snapshot.json"
export const RELEASE_NOTES = "release-notes.md"
export const OPENAPI = "openapi.json"
export const BREAKING = "Breaking:"
const CONFIG = "Config changes:"

export const TEMPLATE = `# One line that says what changed for a user

What is different, and what a user should do about it, in a sentence or two.

${CONFIG} none
`

export interface Note {
	readonly title: string
	readonly body: string
	// Settings a deployment has to add, change or remove; undefined when there are none.
	readonly config: string | undefined
	/** Read before everything else, such as the order of an upgrade: the file's name starts with "0-". */
	readonly leads?: true
}

export const parseNote = (name: string, text: string): Note => {
	const fail = (problem: string): never => {
		throw new Error(`${NOTES_DIRECTORY}/${name}: ${problem} Write it like this:\n\n${TEMPLATE}`)
	}
	const lines = text.trim().split("\n")
	const first = lines[0] ?? ""
	const last = lines.at(-1) ?? ""
	if (!name.endsWith(".md")) {
		fail("a note is a .md file.")
	}
	if (!first.startsWith("# ") || first.slice(2).trim() === "") {
		fail("the first line must be a title.")
	}
	if (!last.startsWith(CONFIG) || last.slice(CONFIG.length).trim() === "") {
		fail(`the last line must start with "${CONFIG}" and say "none" or what to set.`)
	}
	const body = lines.slice(1, -1).join("\n").trim()
	if (body === "") {
		fail("say what changed between the title and the last line.")
	}
	const config = last.slice(CONFIG.length).trim()
	return {
		title: first.slice(2).trim(),
		body,
		config: /^none\.?$/iu.test(config) ? undefined : config,
		...(name.startsWith("0-") ? { leads: true } : {}),
	}
}

const breakingLines = (note: Note): ReadonlyArray<string> =>
	note.body.split("\n").filter((line) => line.startsWith(BREAKING))

export const gather = (notes: ReadonlyArray<Note>): string => {
	if (notes.length === 0) {
		return "No user-visible changes were noted for this release.\n"
	}
	const config = notes.flatMap((note) =>
		note.config === undefined ? [] : [`- **${note.title}**: ${note.config}`],
	)
	const breaking = notes.flatMap((note) =>
		breakingLines(note).map((line) => `- **${note.title}**: ${line.slice(BREAKING.length).trim()}`),
	)
	const section = (note: Note) => `### ${note.title}\n\n${note.body}`
	const leading = notes.filter((note) => note.leads === true)
	return [
		...(leading.length === 0 ? [] : ["## Read first", ...leading.map(section)]),
		...(breaking.length === 0 ? [] : ["## Breaking changes", breaking.join("\n")]),
		"## Changes",
		...notes.flatMap((note) => (note.leads === true ? [] : [section(note)])),
		"## Config changes",
		config.length === 0 ? "None." : config.join("\n"),
	]
		.join("\n\n")
		.concat("\n")
}

export interface Change {
	readonly status: string
	readonly path: string
}

export const parseNameStatus = (output: string): ReadonlyArray<Change> =>
	output.split("\n").flatMap((line) => {
		const parts = line.split("\t")
		const status = parts[0]
		const path = parts.at(-1)
		return status === undefined || path === undefined || parts.length < 2
			? []
			: [{ status: status.slice(0, 1), path }]
	})

const isNote = (path: string) => path.startsWith(`${NOTES_DIRECTORY}/`)

const addedNotes = (changes: ReadonlyArray<Change>): ReadonlyArray<string> =>
	changes.flatMap((change) =>
		isNote(change.path) && (change.status === "A" || change.status === "R") ? [change.path] : [],
	)

// A pull request that changes the public API, SDK, CLI, YAML or MCP surface says so in a note.
export const needsNote = (changes: ReadonlyArray<Change>): boolean =>
	changes.some((change) => change.path === SURFACE_SNAPSHOT) && addedNotes(changes).length === 0

const readDocument = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject))

/** Whether one of the notes tells a caller what to change. */
export const saysBreaking = (notes: ReadonlyArray<Note>): boolean =>
	notes.some((note) => breakingLines(note).length > 0)

const git = (root: string, args: ReadonlyArray<string>): string =>
	execFileSync("git", args, {
		cwd: root,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
		maxBuffer: 64 * 1024 * 1024,
	})

const readNote = (root: string, path: string): Note =>
	parseNote(basename(path), readFileSync(join(root, path), "utf8"))

// The notes added after the previous release's commit, up to this one.
export const notesSince = (root: string, since: string, commit: string): ReadonlyArray<Note> => {
	try {
		git(root, ["cat-file", "-e", `${since}^{commit}`])
	} catch {
		throw new Error(
			`The previous release's commit ${since} is not in this checkout. Fetch the full history to gather the release notes.`,
		)
	}
	const changes = parseNameStatus(
		git(root, ["diff", "--name-status", since, commit, "--", NOTES_DIRECTORY]),
	)
	return addedNotes(changes)
		.toSorted()
		.map((path) => parseNote(basename(path), git(root, ["show", `${commit}:${path}`])))
}

export const writeReleaseNotes = (input: {
	readonly root: string
	readonly directory: string
	readonly since: string
	readonly commit: string
}): void =>
	writeFileSync(
		join(input.directory, RELEASE_NOTES),
		gather(notesSince(input.root, input.since, input.commit)),
		{ flag: "wx" },
	)

if (import.meta.main) {
	const root = resolve(import.meta.dirname, "../..")
	const directory = join(root, NOTES_DIRECTORY)
	const names = existsSync(directory) ? readdirSync(directory).toSorted() : []
	for (const name of names) {
		readNote(root, join(NOTES_DIRECTORY, name))
	}
	const base = process.env["PR_BASE_REF"]
	const head = process.env["PR_HEAD_REF"]
	if (base !== undefined && base !== "" && head !== undefined && head !== "") {
		const changes = parseNameStatus(git(root, ["diff", "--name-status", `${base}...${head}`]))
		if (needsNote(changes)) {
			process.stderr.write(
				`This pull request changes the public surface (${SURFACE_SNAPSHOT}) and adds no release note.\nAdd ${NOTES_DIRECTORY}/<short-name>.md:\n\n${TEMPLATE}`,
			)
			process.exit(1)
		}
		if (changes.some((change) => change.path === OPENAPI)) {
			const fork = git(root, ["merge-base", base, head]).trim()
			const documentAt = (commit: string) =>
				readDocument(git(root, ["show", `${commit}:${OPENAPI}`]))
			const breaks = apiBreaks(documentAt(fork), documentAt(head))
			if (breaks.length > 0 && !saysBreaking(addedNotes(changes).map((p) => readNote(root, p)))) {
				process.stderr.write(
					`This pull request breaks callers of the API:\n${breaks.map((line) => `  ${line}\n`).join("")}Add a line to its release note that starts with "${BREAKING}" and says what a caller must change.\n`,
				)
				process.exit(1)
			}
		}
	}
	process.stdout.write(`release notes: ok (${names.length})\n`)
}
