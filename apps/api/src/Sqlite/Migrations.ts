import { rowNumber, sqlOne } from "./SqlStorage.ts"
import type { DoSql } from "./SqlStorage.ts"

/**
 * Append-only SQLite schema migration applied once per Durable Object.
 *
 * A step only adds (tables, columns with defaults, indexes), so the release before it still opens
 * the data it wrote. Removing or renaming something is a separate `contract` step, shipped a
 * release after the code stopped reading it; `MigrationsAddOnly.test.ts` holds the rule.
 */
export interface DoMigration {
	readonly version: number
	readonly name: string
	readonly statements: ReadonlyArray<string>
	/**
	 * The oldest schema version (the length of a code version's migration list) that can still open
	 * the database once this step has run. Left out, it stays where the step before left it, which is
	 * what an add-only step wants: older code keeps opening newer data.
	 */
	readonly floor?: number
	/** Marks a step that removes or renames something, and the release it may first ship in. */
	readonly contract?: {
		/** Each table or `table.column` the step removes or renames. */
		readonly removes: ReadonlyArray<string>
		readonly afterRelease: string
	}
}

/** Result of running pending migrations against a Durable Object SQLite database. */
export interface MigrationReport {
	readonly previousVersion: number
	readonly currentVersion: number
	readonly applied: ReadonlyArray<number>
}

const SCHEMA_META_TABLE =
	"CREATE TABLE IF NOT EXISTS schema_meta (id INTEGER PRIMARY KEY CHECK (id = 1), schema_version INTEGER NOT NULL, updated_at INTEGER NOT NULL)"

/** Where the compatibility floor lives: a table of its own, so code without it never meets it. */
const SCHEMA_COMPAT_TABLE =
	"CREATE TABLE IF NOT EXISTS schema_compat (id INTEGER PRIMARY KEY CHECK (id = 1), floor INTEGER NOT NULL)"

/** The oldest schema version that can open this database; 0 when no step ever raised it. */
export const compatibilityFloor = (sql: DoSql): number => {
	sql.exec(SCHEMA_COMPAT_TABLE)
	const row = sqlOne(sql, "SELECT floor FROM schema_compat WHERE id = 1")
	return row === undefined ? 0 : rowNumber(row, "floor")
}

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

/**
 * Applies all unapplied append-only migrations transactionally. A database newer than this code
 * opens as it is when this code is at or above the database's compatibility floor, and is refused,
 * naming the floor, when it is below it.
 */
export const applyMigrations = (
	sql: DoSql,
	migrations: ReadonlyArray<DoMigration>,
	nowMs: number = Date.now(),
	initialSchema?: Pick<DoMigration, "version" | "statements">,
): MigrationReport => {
	assertMonotonicMigrations(migrations)
	const latest = migrations.length
	const previousVersion = currentSchemaVersion(sql)
	if (previousVersion > latest) {
		const floor = compatibilityFloor(sql)
		if (floor > latest) {
			throw new Error(
				`Refusing to open Durable Object SQLite schema v${previousVersion} with older code supporting up to v${latest}: it needs code supporting v${floor} or newer`,
			)
		}
		return { previousVersion, currentVersion: previousVersion, applied: [] }
	}
	if (previousVersion === latest) {
		return { previousVersion, currentVersion: latest, applied: [] }
	}
	// An empty database can install a known schema in one transaction. Later upgrades
	// and any database already part way through the sequence still run step by step.
	const initial =
		previousVersion === 0 &&
		initialSchema !== undefined &&
		migrations[initialSchema.version - 1] !== undefined &&
		!migrations.some((step) => step.version <= initialSchema.version && step.floor !== undefined)
			? initialSchema
			: undefined
	const applied: Array<number> = []
	for (const migration of migrations) {
		if (migration.version <= previousVersion) {
			continue
		}
		applied.push(migration.version)
		if (initial && migration.version < initial.version) {
			continue
		}
		const statements =
			initial?.version === migration.version ? initial.statements : migration.statements
		sql.transaction(() => {
			for (const statement of statements) {
				sql.exec(statement)
			}
			sql.exec(
				"INSERT INTO schema_meta (id, schema_version, updated_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET schema_version = excluded.schema_version, updated_at = excluded.updated_at",
				migration.version,
				nowMs,
			)
			if (migration.floor !== undefined) {
				sql.exec(SCHEMA_COMPAT_TABLE)
				sql.exec(
					"INSERT INTO schema_compat (id, floor) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET floor = excluded.floor",
					migration.floor,
				)
			}
		})
	}
	return { previousVersion, currentVersion: latest, applied }
}
