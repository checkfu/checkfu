import { describe, expect, it } from "vitest"
import { ALARM_JOBS_STATEMENTS, makeAlarmJobs } from "../src/Sqlite/AlarmJobs.ts"
import {
	applyMigrations,
	assertMonotonicMigrations,
	currentSchemaVersion,
} from "../src/Sqlite/Migrations.ts"
import type { DoMigration } from "../src/Sqlite/Migrations.ts"
import type { DoSql } from "../src/Sqlite/SqlStorage.ts"
import { TENANT_MIGRATIONS } from "../src/Tenant/TenantMigrations.ts"
import { makeTestDoSql } from "./helpers/DoSqlite.ts"

describe("a transaction within a transaction, as a Durable Object runs one", () => {
	const stored = (work: (sql: DoSql, add: (id: string) => void) => void) => {
		const { sql, close } = makeTestDoSql()
		try {
			sql.exec("CREATE TABLE items (id TEXT PRIMARY KEY)")
			work(sql, (id) => {
				sql.exec("INSERT INTO items (id) VALUES (?)", id)
			})
			return Array.from(sql.exec("SELECT id FROM items ORDER BY id"), ({ id }) => id)
		} finally {
			close()
		}
	}

	it("rolls back only the inner part when the outer one catches its failure", () => {
		expect(
			stored((sql, add) => {
				sql.transaction(() => {
					add("a-before")
					expect(() =>
						sql.transaction(() => {
							add("b-inner")
							throw new Error("inner")
						}),
					).toThrow("inner")
					sql.transaction(() => add("c-second"))
					add("d-after")
				})
			}),
		).toEqual(["a-before", "c-second", "d-after"])
	})

	it("rolls back a finished inner part when the outer one fails", () => {
		expect(
			stored((sql, add) => {
				expect(() =>
					sql.transaction(() => {
						sql.transaction(() => add("a-inner"))
						throw new Error("outer")
					}),
				).toThrow("outer")
				sql.transaction(() => add("b-later"))
			}),
		).toEqual(["b-later"])
	})
})

it("refuses the search patterns and the number of bound values that a Durable Object refuses", () => {
	const { sql, close } = makeTestDoSql()
	try {
		sql.exec("CREATE TABLE items (id TEXT PRIMARY KEY)")
		sql.exec("INSERT INTO items (id) VALUES ('a')")
		const like = (length: number) => () =>
			sql.exec("SELECT id FROM items WHERE id LIKE ?", "a".repeat(length))
		const bind = (count: number) => () => {
			const values = Array.from({ length: count }, () => "a")
			return sql.exec(
				`SELECT id FROM items WHERE id IN (${values.map(() => "?").join()})`,
				...values,
			)
		}
		expect(like(50)()).toEqual([])
		expect(like(51)).toThrow("LIKE or GLOB pattern too complex")
		expect(bind(100)()).toEqual([{ id: "a" }])
		expect(bind(101)).toThrow("too many SQL variables")
	} finally {
		close()
	}
})

describe("SQLite DO Migrations and AlarmJobs multiplexer", () => {
	it("applies append-only migrations monotonically, is idempotent, and opens newer data down to its compatibility floor", () => {
		const { sql, close } = makeTestDoSql()
		try {
			const v1: ReadonlyArray<DoMigration> = [
				{
					version: 1,
					name: "create_items",
					statements: ["CREATE TABLE items (id TEXT PRIMARY KEY, val TEXT NOT NULL)"],
				},
			]
			const v2: ReadonlyArray<DoMigration> = [
				...v1,
				{
					version: 2,
					name: "add_items_note",
					statements: ["ALTER TABLE items ADD COLUMN note TEXT"],
				},
			]

			expect(applyMigrations(sql, v1, 1000)).toEqual({
				previousVersion: 0,
				currentVersion: 1,
				applied: [1],
			})
			expect(applyMigrations(sql, v1, 2000)).toEqual({
				previousVersion: 1,
				currentVersion: 1,
				applied: [],
			})
			expect(applyMigrations(sql, v2, 3000)).toEqual({
				previousVersion: 1,
				currentVersion: 2,
				applied: [2],
			})
			expect(currentSchemaVersion(sql)).toBe(2)

			// Older code opens newer data an add-only step wrote, and leaves the version where it is.
			expect(applyMigrations(sql, v1, 4000)).toEqual({
				previousVersion: 2,
				currentVersion: 2,
				applied: [],
			})
			expect(currentSchemaVersion(sql)).toBe(2)
			sql.exec("INSERT INTO items (id, val) VALUES ('a', 'written by older code')")

			// A step that raises the compatibility floor refuses older code, naming the floor.
			const v3: ReadonlyArray<DoMigration> = [
				...v2,
				{
					version: 3,
					name: "rebuild_items_incompatibly",
					statements: ["CREATE TABLE items_v3 (id TEXT PRIMARY KEY, body BLOB NOT NULL)"],
					floor: 3,
				},
			]
			expect(applyMigrations(sql, v3, 5000).applied).toEqual([3])
			expect(() => applyMigrations(sql, v2, 6000)).toThrow(
				/Refusing to open Durable Object SQLite schema v3.*needs code supporting v3 or newer/,
			)
			expect(applyMigrations(sql, v3, 7000).applied).toEqual([])

			// Rejects non-monotonic migration numbers.
			expect(() =>
				assertMonotonicMigrations([
					{ version: 1, name: "ok", statements: ["SELECT 1"] },
					{ version: 3, name: "gap", statements: ["SELECT 1"] },
				]),
			).toThrow(/Non-monotonic/)

			// All production Tenant migrations pass monotonicity check.
			expect(() => assertMonotonicMigrations(TENANT_MIGRATIONS)).not.toThrow()
		} finally {
			close()
		}
	})

	it("multiplexes timed tasks behind one DO alarm with exponential backoff and dead-letter telemetry", async () => {
		const { sql, close } = makeTestDoSql()
		try {
			for (const statement of ALARM_JOBS_STATEMENTS) {
				sql.exec(statement)
			}
			const armedAt: Array<number | null> = []
			const failures: Array<{ readonly id: string; readonly dead: boolean }> = []
			const jobs = makeAlarmJobs(sql, {
				setAlarm: (at) => {
					armedAt.push(at)
				},
				deleteAlarm: () => {
					armedAt.push(null)
				},
				onFailure: (job, _error, dropped) => {
					failures.push({ id: job.jobId, dead: dropped })
				},
			})

			await jobs.schedule({
				jobId: "later",
				kind: "prune",
				dueAt: 50_000,
				policy: "best_effort",
				payload: { k: 1 },
			})
			await jobs.schedule({
				jobId: "sooner",
				kind: "flaky",
				dueAt: 10_000,
				policy: "best_effort",
				maxAttempts: 2,
				backoffMs: 1000,
			})
			expect(armedAt).toEqual([50_000, 10_000])

			const first = await jobs.runDue(10_000, {
				flaky: () => {
					throw new Error("transient boom")
				},
				prune: () => undefined,
			})
			expect(first).toEqual({
				executed: 1,
				succeeded: 0,
				retried: 1,
				deadLettered: 0,
				nextDueAt: 11_000,
			})
			expect(failures).toEqual([{ id: "sooner", dead: false }])

			// Second attempt hits maxAttempts=2 -> dead-lettered, next alarm advances to 50_000.
			const second = await jobs.runDue(11_000, {
				flaky: () => {
					throw new Error("still failing")
				},
				prune: () => undefined,
			})
			expect(second).toEqual({
				executed: 1,
				succeeded: 0,
				retried: 0,
				deadLettered: 1,
				nextDueAt: 50_000,
			})
			expect(failures).toEqual([
				{ id: "sooner", dead: false },
				{ id: "sooner", dead: true },
			])

			// Final job succeeds and clears the DO platform alarm.
			const third = await jobs.runDue(50_000, { prune: () => undefined })
			expect(third).toEqual({
				executed: 1,
				succeeded: 1,
				retried: 0,
				deadLettered: 0,
				nextDueAt: null,
			})
			expect(armedAt.at(-1)).toBeNull()
			expect(jobs.list()).toEqual([])
		} finally {
			close()
		}
	})
})
