import { rowNumber, sqlOne } from "./SqlStorage.ts"
import type { DoSql } from "./SqlStorage.ts"

/** Append-only SQLite schema migration applied once per Durable Object. */
export interface DoMigration {
	readonly version: number
	readonly name: string
	readonly statements: ReadonlyArray<string>
}

/** Result of running pending migrations against a Durable Object SQLite database. */
export interface MigrationReport {
	readonly previousVersion: number
	readonly currentVersion: number
	readonly applied: ReadonlyArray<number>
}

const SCHEMA_META_TABLE =
	"CREATE TABLE IF NOT EXISTS schema_meta (id INTEGER PRIMARY KEY CHECK (id = 1), schema_version INTEGER NOT NULL, updated_at INTEGER NOT NULL)"

/** Verifies that a migration list is strictly sequential (1..N) with non-empty names and SQL. */
export const assertMonotonicMigrations = (migrations: ReadonlyArray<DoMigration>): void => {
	for (let index = 0; index < migrations.length; index += 1) {
		const migration = migrations[index]
		const expected = index + 1
		if (migration === undefined || migration.version !== expected) {
			throw new Error(
				`Non-monotonic migration sequence at index ${index}: expected version ${expected}, got ${migration?.version}`,
			)
		}
		if (migration.name.trim().length === 0) {
			throw new Error(`Migration v${migration.version} must have a non-empty name`)
		}
		if (migration.statements.length === 0) {
			throw new Error(`Migration v${migration.version} (${migration.name}) has no SQL statements`)
		}
	}
}

/** Reads the currently applied schema version from `schema_meta`, initializing it if absent. */
export const currentSchemaVersion = (sql: DoSql): number => {
	sql.exec(SCHEMA_META_TABLE)
	const row = sqlOne(sql, "SELECT schema_version FROM schema_meta WHERE id = 1")
	return row === undefined ? 0 : rowNumber(row, "schema_version")
}

/** Applies all unapplied append-only migrations transactionally and refuses schema downgrades. */
export const applyMigrations = (
	sql: DoSql,
	migrations: ReadonlyArray<DoMigration>,
	nowMs: number = Date.now(),
): MigrationReport => {
	assertMonotonicMigrations(migrations)
	const latest = migrations.length
	const previousVersion = currentSchemaVersion(sql)
	if (previousVersion > latest) {
		throw new Error(
			`Refusing to open Durable Object SQLite schema v${previousVersion} with older code supporting up to v${latest}`,
		)
	}
	if (previousVersion === latest) {
		return { previousVersion, currentVersion: latest, applied: [] }
	}
	const applied: Array<number> = []
	for (const migration of migrations) {
		if (migration.version <= previousVersion) {
			continue
		}
		sql.transaction(() => {
			for (const statement of migration.statements) {
				sql.exec(statement)
			}
			sql.exec(
				"INSERT INTO schema_meta (id, schema_version, updated_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET schema_version = excluded.schema_version, updated_at = excluded.updated_at",
				migration.version,
				nowMs,
			)
		})
		applied.push(migration.version)
	}
	return { previousVersion, currentVersion: latest, applied }
}
