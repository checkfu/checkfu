import { readdirSync, readFileSync } from "node:fs"
import type { SQLInputValue } from "node:sqlite"
import { describe, expect, it } from "vitest"
import type { DoMigration } from "../src/Sqlite/Migrations.ts"
import { applyMigrations, currentSchemaVersion } from "../src/Sqlite/Migrations.ts"
import { makeOAuthAuthorizations } from "../src/Connection/OAuthAuthorizations.ts"
import { makeOAuthGrantStore } from "../src/Connection/OAuthGrantStore.ts"
import { makeSecretCustody } from "../src/Connection/SecretCustody.ts"
import type { DoSql } from "../src/Sqlite/SqlStorage.ts"
import { makeTestDoSql } from "./helpers/DoSqlite.ts"
import { MIGRATION_LISTS } from "./helpers/StorageReads.ts"

// Going back a release is safe only if the release before still runs on what this one wrote. Each
// released server's recorded storage (packages/domain/test/fixtures/server-v*.json) is opened by
// this code, then by the release before again: its migration runner must open it, and its own
// columns must still read and write in every table it had.

type Json =
	| null
	| string
	| number
	| boolean
	| ReadonlyArray<Json>
	| { readonly [key: string]: Json }

interface RecordedDatabase {
	readonly directory: string
	readonly schemaVersion: number | null
	readonly tables: Readonly<
		Record<string, { readonly sql: string; readonly rows: ReadonlyArray<Record<string, Json>> }>
	>
}

const FIXTURES = new URL("../../../packages/domain/test/fixtures/", import.meta.url)

const releases = readdirSync(FIXTURES)
	.filter((file) => /^server-v\d+\.\d+\.\d+\.json$/u.test(file))
	.map((file) => ({
		release: file.slice("server-".length, -".json".length),
		databases: (
			JSON.parse(readFileSync(new URL(file, FIXTURES), "utf8")) as {
				readonly databases: ReadonlyArray<RecordedDatabase>
			}
		).databases,
	}))

/** The class a recorded database belongs to: the last part of its directory's name. */
const classOf = ({ directory }: RecordedDatabase) => directory.slice(directory.lastIndexOf("-") + 1)

type RoundTrip =
	| { readonly _tag: "Migrated"; readonly migrations: ReadonlyArray<DoMigration> }
	/** Creates its tables where they are missing each time it opens, with no version recorded. */
	| { readonly _tag: "Created"; readonly open: (sql: DoSql) => void }
	/** Keeps no table of its own. */
	| { readonly _tag: "NoTables" }
	| { readonly _tag: "NotYet"; readonly issue: string }

const migrated = (migrations: ReadonlyArray<DoMigration>): RoundTrip => ({
	_tag: "Migrated",
	migrations,
})
const notYet: RoundTrip = { _tag: "NotYet", issue: "KIR-1079" }

/** Each Durable Object class's round trip, or the issue that will add it. */
const ROUND_TRIPS = new Map<string, RoundTrip>([
	["AutomationDO", migrated(MIGRATION_LISTS.AUTOMATION)],
	["AutomationRunDO", migrated(MIGRATION_LISTS.AUTOMATION_RUN)],
	["SessionDO", migrated(MIGRATION_LISTS.SESSION)],
	["RepoLineageDO", migrated(MIGRATION_LISTS.REPO)],
	["TenantDO", migrated(MIGRATION_LISTS.TENANT)],
	["FileObjects", { _tag: "NoTables" }],
	["WebhookDeliverer", { _tag: "NoTables" }],
	[
		"Connection",
		{
			_tag: "Created",
			open: (sql) => {
				const secrets = makeSecretCustody(sql)
				makeOAuthAuthorizations(sql, makeOAuthGrantStore(sql, secrets), () => 0)
			},
		},
	],
	["PiSession", notYet],
	["SessionWorkspace", { _tag: "NoTables" }],
])

const sqlValue = (value: Json): SQLInputValue => {
	if (value !== null && typeof value === "object" && !Array.isArray(value)) {
		const bytes = (value as Record<string, Json>)["bytes_base64"]
		if (typeof bytes === "string") {
			return Buffer.from(bytes, "base64")
		}
	}
	if (typeof value === "boolean") {
		return value ? 1 : 0
	}
	return typeof value === "string" || typeof value === "number" || value === null
		? value
		: JSON.stringify(value)
}

const userTables = (database: RecordedDatabase) =>
	Object.entries(database.tables).filter(
		([name]) => !name.startsWith("_cf_") && !name.startsWith("alchemy_"),
	)

/** Writes the release's own rows back through its own columns, as going back to it would. */
const readAndWriteBack = (
	db: ReturnType<typeof makeTestDoSql>["db"],
	database: RecordedDatabase,
) => {
	for (const [table, { rows }] of userTables(database)) {
		const columns = Object.keys(rows[0] ?? {})
		const read = db
			.prepare(
				`SELECT ${columns.length === 0 ? "*" : columns.map((column) => `"${column}"`).join(", ")} FROM "${table}"`,
			)
			.all()
		expect(read.length, table).toBeGreaterThanOrEqual(rows.length)
		for (const row of rows) {
			insertRow(db, table, row, "INSERT OR REPLACE")
		}
	}
}

const insertRow = (
	db: ReturnType<typeof makeTestDoSql>["db"],
	table: string,
	row: Record<string, Json>,
	verb: "INSERT" | "INSERT OR REPLACE",
) => {
	const columns = Object.keys(row)
	db.prepare(
		`${verb} INTO "${table}" (${columns.map((column) => `"${column}"`).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
	).run(...columns.map((column) => sqlValue(row[column] ?? null)))
}

const restore = (database: RecordedDatabase) => {
	const store = makeTestDoSql()
	for (const [name, table] of userTables(database)) {
		store.db.exec(table.sql)
		for (const row of table.rows) {
			insertRow(store.db, name, row, "INSERT")
		}
	}
	return store
}

/** Each table's columns, as SQLite describes them. */
const columnsOf = (db: ReturnType<typeof makeTestDoSql>["db"]) =>
	db
		.prepare(
			'SELECT t.name AS "table", c.name, c.type, c."notnull", c.dflt_value, c.pk FROM sqlite_schema t, pragma_table_info(t.name) c WHERE t.type = \'table\' ORDER BY t.name, c.cid',
		)
		.all()

const recorded = releases.flatMap(({ release, databases }) =>
	databases.map((database) => ({ release, database, name: classOf(database) })),
)

describe("a release's storage round trips through this code and back", () => {
	it("has recorded storage to replay", () => {
		expect(recorded.length).toBeGreaterThan(0)
	})

	it("names a round trip, or the issue that will add one, for every recorded class", () => {
		expect(recorded.map(({ name }) => name).filter((name) => !ROUND_TRIPS.has(name))).toEqual([])
	})

	for (const { release, database, name } of recorded) {
		const roundTrip = ROUND_TRIPS.get(name)
		if (roundTrip?._tag === "NoTables") {
			it(`${name} of server ${release} keeps no table of its own`, () => {
				expect(userTables(database)).toEqual([])
			})
		}
		if (roundTrip?._tag === "Created") {
			it(`${name} of server ${release}: this code opens it, and ${release} reads and writes it again`, () => {
				const store = restore(database)
				try {
					roundTrip.open(store.sql)
					readAndWriteBack(store.db, database)
				} finally {
					store.close()
				}
			})
		}
		if (roundTrip?._tag !== "Migrated") {
			continue
		}
		it(`${name} of server ${release}: this code migrates it, and ${release} opens, reads and writes it again`, () => {
			const list = roundTrip.migrations
			const before = database.schemaVersion ?? 0
			const store = restore(database)
			const fresh = makeTestDoSql()
			try {
				expect(currentSchemaVersion(store.sql)).toBe(before)
				expect(applyMigrations(store.sql, list).currentVersion).toBe(list.length)
				applyMigrations(fresh.sql, list)
				expect(columnsOf(store.db)).toEqual(columnsOf(fresh.db))

				expect(() => applyMigrations(store.sql, list.slice(0, before))).not.toThrow()
				readAndWriteBack(store.db, database)
			} finally {
				store.close()
				fresh.close()
			}
		})
	}
})
