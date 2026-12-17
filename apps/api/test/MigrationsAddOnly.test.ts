import { describe, expect, it } from "vitest"
import { REPO_MIGRATIONS } from "../src/Repo/RepoMigrations.ts"
import { SESSION_MIGRATIONS } from "../src/Session/SessionMigrations.ts"
import type { DoMigration } from "../src/Sqlite/Migrations.ts"
import { TENANT_MIGRATIONS } from "../src/Tenant/TenantMigrations.ts"
import {
	AUTOMATION_MIGRATIONS,
	AUTOMATION_RUN_MIGRATIONS,
} from "../src/Workflow/AutomationMigrations.ts"

// Storage changes only add: the release before this one must still open what this one writes, so
// that going back (a rollback) finds its data. A step that drops, renames or retypes something is a
// `contract` step, shipped at least one release after the code stopped reading what it removes.

const LISTS: Record<string, ReadonlyArray<DoMigration>> = {
	REPO: REPO_MIGRATIONS,
	SESSION: SESSION_MIGRATIONS,
	TENANT: TENANT_MIGRATIONS,
	AUTOMATION: AUTOMATION_MIGRATIONS,
	AUTOMATION_RUN: AUTOMATION_RUN_MIGRATIONS,
}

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
