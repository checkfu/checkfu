import { describe, expect, it } from "vitest"
import type { DoMigration } from "../src/Sqlite/Migrations.ts"
import {
	contractProblems,
	MIGRATION_LISTS as LISTS,
	recordedReads,
} from "./helpers/StorageReads.ts"

// Storage changes only add: the release before this one must still open what this one writes, so
// that going back (a rollback) finds its data. A step that drops, renames or retypes something is a
// `contract` step, shipped at least one release after the code stopped reading what it removes.

/** What takes something away or changes its type or name. */
const DESTRUCTIVE =
	/\b(DROP\s+(TABLE|COLUMN|INDEX|VIEW|TRIGGER)|RENAME\s+(TO|COLUMN)|ALTER\s+COLUMN|MODIFY\s+COLUMN)\b/iu

/**
 * Steps shipped before this rule existed: they are in released data and can't be edited (versions
 * are positional). This list is frozen; a new destructive step is a `contract` step, not an entry here.
 */
const SHIPPED_BEFORE_THE_RULE = new Set([
	"REPO:2",
	"SESSION:5",
	"SESSION:9",
	"TENANT:8",
	"TENANT:9",
	"TENANT:10",
	"TENANT:11",
	"TENANT:15",
	"TENANT:23",
	"AUTOMATION:3",
	"AUTOMATION:6",
	"AUTOMATION_RUN:3",
])

/** A column added NOT NULL with no DEFAULT: the release before, which doesn't know it, can't INSERT. */
const requiredColumnWithoutDefault = (statement: string) =>
	/\bADD\s+(COLUMN\s+)?\w+[^,]*\bNOT\s+NULL\b/iu.test(statement) && !/\bDEFAULT\b/iu.test(statement)

const destructiveSteps = () =>
	Object.entries(LISTS).flatMap(([list, migrations]) =>
		migrations
			.filter((migration) => migration.statements.some((statement) => DESTRUCTIVE.test(statement)))
			.map((migration) => ({ key: `${list}:${migration.version}`, migration })),
	)

describe("storage migrations only add", () => {
	it("holds no step that drops or renames something, except a marked contract step", () => {
		const unmarked = destructiveSteps()
			.filter(
				({ key, migration }) =>
					migration.contract === undefined && !SHIPPED_BEFORE_THE_RULE.has(key),
			)
			.map(({ key, migration }) => `${key} (${migration.name})`)
		expect(
			unmarked,
			"A step must only add. To remove or rename something, make it a contract step: " +
				"`contract: { removes, afterRelease }`, shipped a release after the code stopped reading it.",
		).toEqual([])
	})

	it("keeps the list of steps shipped before the rule exact: no step in it is gone or safe", () => {
		const present = new Set(destructiveSteps().map(({ key }) => key))
		expect([...SHIPPED_BEFORE_THE_RULE].filter((key) => !present.has(key))).toEqual([])
	})

	it("names the release a contract step may first ship in", () => {
		for (const { key, migration } of destructiveSteps()) {
			if (migration.contract !== undefined) {
				expect(migration.contract.removes.length, key).toBeGreaterThan(0)
				expect(migration.contract.afterRelease, key).toMatch(/^v\d+\.\d+\.\d+$/u)
			}
		}
	})

	it("ships a contract step only once no released server still reads what it removes", () => {
		const reads = recordedReads()
		const problems = Object.entries(LISTS).flatMap(([list, migrations]) =>
			migrations.flatMap((migration) =>
				contractProblems(migration, reads).map(
					(problem) => `${list}:${migration.version} (${migration.name}): ${problem}`,
				),
			),
		)
		expect(
			problems,
			"Ship the step a release later, after a released server stopped reading what it removes.",
		).toEqual([])
	})

	it("refuses a contract step that removes a column the release before still reads", () => {
		const releases = recordedReads()
		const reads = new Map(["v0.0.7", "v0.0.8"].map((tag) => [tag, releases.get(tag)!]))
		const dropChunks = (afterRelease: string): DoMigration => ({
			version: 99,
			name: "drop_tree_chunks",
			statements: ["ALTER TABLE trees DROP COLUMN chunks_json"],
			contract: { removes: ["trees.chunks_json"], afterRelease },
		})
		expect(contractProblems(dropChunks("v0.0.7"), reads)).toEqual([
			"v0.0.7 still reads chunks_json.",
			"v0.0.8 still reads chunks_json.",
		])
		expect(contractProblems(dropChunks("v0.0.8"), reads)).toEqual([
			"v0.0.8 still reads chunks_json.",
		])
		expect(contractProblems(dropChunks("v9.0.0"), reads)).toEqual([
			"v9.0.0 has no recorded reads: it is not released yet.",
		])
		const dropUnread: DoMigration = {
			version: 99,
			name: "drop_agent_versions",
			statements: ["DROP TABLE agent_versions"],
			contract: { removes: ["agent_versions"], afterRelease: "v0.0.7" },
		}
		expect(contractProblems(dropUnread, reads)).toEqual([])
	})

	it("adds a NOT NULL column only with a DEFAULT, so the release before can still write the table", () => {
		const offending = Object.entries(LISTS).flatMap(([list, migrations]) =>
			migrations.flatMap((migration) =>
				migration.statements
					.filter(requiredColumnWithoutDefault)
					.map((statement) => `${list}:${migration.version} ${statement}`),
			),
		)
		expect(offending, "Give the added column a DEFAULT, or leave it nullable.").toEqual([])
	})

	it("tells a required column without a default from the ones the release before can write", () => {
		expect(requiredColumnWithoutDefault("ALTER TABLE items ADD COLUMN note TEXT NOT NULL")).toBe(
			true,
		)
		expect(requiredColumnWithoutDefault("alter table items add note text not null")).toBe(true)
		expect(
			requiredColumnWithoutDefault("ALTER TABLE items ADD COLUMN note TEXT NOT NULL DEFAULT ''"),
		).toBe(false)
		expect(requiredColumnWithoutDefault("ALTER TABLE items ADD COLUMN note TEXT")).toBe(false)
		expect(
			requiredColumnWithoutDefault("CREATE TABLE items (id TEXT PRIMARY KEY, note TEXT NOT NULL)"),
		).toBe(false)
	})

	it("refuses a destructive step the rule does not know", () => {
		const unknown: DoMigration = {
			version: 1,
			name: "drop_it",
			statements: ["ALTER TABLE items DROP COLUMN note"],
		}
		expect(unknown.statements.some((statement) => DESTRUCTIVE.test(statement))).toBe(true)
		expect(DESTRUCTIVE.test("ALTER TABLE items ADD COLUMN note TEXT DEFAULT ''")).toBe(false)
		expect(DESTRUCTIVE.test("CREATE INDEX items_note ON items (note)")).toBe(false)
	})
})
