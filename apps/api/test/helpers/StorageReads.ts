import { readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { REPO_MIGRATIONS } from "../../src/Repo/RepoMigrations.ts"
import { SESSION_MIGRATIONS } from "../../src/Session/SessionMigrations.ts"
import type { DoMigration } from "../../src/Sqlite/Migrations.ts"
import { TENANT_MIGRATIONS } from "../../src/Tenant/TenantMigrations.ts"
import {
	AUTOMATION_MIGRATIONS,
	AUTOMATION_RUN_MIGRATIONS,
} from "../../src/Workflow/AutomationMigrations.ts"

export const MIGRATION_LISTS = {
	REPO: REPO_MIGRATIONS,
	SESSION: SESSION_MIGRATIONS,
	TENANT: TENANT_MIGRATIONS,
	AUTOMATION: AUTOMATION_MIGRATIONS,
	AUTOMATION_RUN: AUTOMATION_RUN_MIGRATIONS,
}

const CONSTRAINT = /^(PRIMARY|UNIQUE|CHECK|FOREIGN|CONSTRAINT)\b/iu

const topLevelParts = (body: string): ReadonlyArray<string> => {
	const parts: Array<string> = []
	let depth = 0
	let start = 0
	for (let index = 0; index < body.length; index += 1) {
		const char = body[index]
		if (char === "(") {
			depth += 1
		} else if (char === ")") {
			depth -= 1
		} else if (char === "," && depth === 0) {
			parts.push(body.slice(start, index).trim())
			start = index + 1
		}
	}
	parts.push(body.slice(start).trim())
	return parts
}

const CREATE_TABLE =
	/^CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?<table>\w+)\s*\((?<body>[\s\S]*)\)\s*$/iu
const ADD_COLUMN = /^ALTER\s+TABLE\s+(?<table>\w+)\s+ADD\s+(?:COLUMN\s+)?(?<column>\w+)/iu

const namesOf = (statement: string): ReadonlyArray<string> => {
	const created = CREATE_TABLE.exec(statement.trim())?.groups
	if (created !== undefined) {
		const columns = topLevelParts(created.body ?? "")
			.filter((part) => !CONSTRAINT.test(part))
			.map((part) => /^\w+/u.exec(part)?.[0] ?? "")
		return [created.table ?? "", ...columns].filter((name) => name !== "")
	}
	const added = ADD_COLUMN.exec(statement.trim())?.groups
	return [added?.table ?? "", added?.column ?? ""].filter((name) => name !== "")
}

/** Every table and column name the migration lists ever create. */
const storageNames = (): ReadonlySet<string> =>
	new Set(
		Object.values(MIGRATION_LISTS).flatMap((migrations) =>
			migrations.flatMap((migration) => migration.statements.flatMap(namesOf)),
		),
	)

const MIGRATION_FILE = /Migrations\.ts$/u

const sourceFiles = (dir: string): ReadonlyArray<string> =>
	readdirSync(dir, { recursive: true, encoding: "utf8" })
		.filter((file) => file.endsWith(".ts") && !MIGRATION_FILE.test(file))
		.map((file) => join(dir, file))

/**
 * The storage names a release's server source mentions outside its migration lists: what that
 * release reads or writes at run time, so what a later step may not remove while it can run.
 */
const namesReadIn = (
	sourceDir: string,
	names: ReadonlySet<string> = storageNames(),
): ReadonlyArray<string> => {
	const words = new Set(
		sourceFiles(sourceDir).flatMap((file) => readFileSync(file, "utf8").match(/\w+/gu) ?? []),
	)
	return [...names].filter((name) => words.has(name)).sort()
}

const READS_DIR = new URL("../fixtures/storage-reads/", import.meta.url)

/** The recorded reads of each released server, by its release (such as `v0.0.7`). */
export const recordedReads = (): ReadonlyMap<string, ReadonlySet<string>> =>
	new Map(
		readdirSync(READS_DIR)
			.filter((file) => file.endsWith(".json"))
			.map((file) => {
				const reads: unknown = JSON.parse(readFileSync(new URL(file, READS_DIR), "utf8"))
				if (!Array.isArray(reads) || !reads.every((name) => typeof name === "string")) {
					throw new Error(`${file} is not a list of names.`)
				}
				return [file.replace(/\.json$/u, ""), new Set(reads)] as const
			}),
	)

const releaseAtOrAfter = (release: string, floor: string): boolean =>
	release.localeCompare(floor, "en", { numeric: true }) >= 0

/**
 * Why a contract step can't ship yet: the release it names isn't recorded (so not released), or
 * that release or a later recorded one still reads a name the step removes.
 */
export const contractProblems = (
	migration: DoMigration,
	reads: ReadonlyMap<string, ReadonlySet<string>>,
): ReadonlyArray<string> => {
	const contract = migration.contract
	if (contract === undefined) {
		return []
	}
	if (!reads.has(contract.afterRelease)) {
		return [`${contract.afterRelease} has no recorded reads: it is not released yet.`]
	}
	return [...reads].flatMap(([release, names]) =>
		releaseAtOrAfter(release, contract.afterRelease)
			? contract.removes
					.map((removed) => removed.slice(removed.lastIndexOf(".") + 1))
					.filter((name) => names.has(name))
					.map((name) => `${release} still reads ${name}.`)
			: [],
	)
}

// `bun test/helpers/StorageReads.ts <release> [server source dir]` records a release's reads.
if (import.meta.main) {
	const [release, sourceDir = new URL("../../src/", import.meta.url).pathname] =
		process.argv.slice(2)
	if (release === undefined || !/^v\d+\.\d+\.\d+$/u.test(release)) {
		throw new Error("Name the release, such as v0.0.8.")
	}
	const file = new URL(`${release}.json`, READS_DIR)
	writeFileSync(file, `${JSON.stringify(namesReadIn(sourceDir), null, "\t")}\n`)
	process.stdout.write(`Recorded the storage reads of ${release} in ${file.pathname}.\n`)
}
