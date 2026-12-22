import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import type { DataPoint } from "@alchemy.run/cloudflare/AnalyticsEngine"
import type { DoSql } from "./SqlStorage.ts"
import { sqlOne } from "./SqlStorage.ts"

type Owner = "SessionDO" | "TenantDO"
type Level = "normal" | "warning" | "critical" | "unknown"
const PAID_LIMIT_BYTES = 10_000_000_000
const SAMPLE_INTERVAL_MS = 600_000

const sourceOf = (sql: DoSql, object: Owner) => {
	const sources =
		object === "SessionDO"
			? ([
					["events", "payload_json"],
					["steps", "payload_json"],
					["tenant_outbox", "payload_json"],
				] as const)
			: ([
					["listing", "coalesce(session_title_search, resource_name_search, id)"],
					["audit_records", "detail_json"],
				] as const)
	let peak = 0
	let source = "unknown"
	for (const [table, column] of sources) {
		const size = sqlOne(
			sql,
			`SELECT sum(length(CAST(data AS BLOB))) AS bytes FROM (SELECT ${column} AS data FROM ${table} ORDER BY rowid DESC LIMIT 8)`,
		)?.bytes
		if (typeof size === "number" && size > peak) {
			source = table
			peak = size
		}
	}
	return source
}

/** One sampler per live object. Only existing maintenance calls read the size. */
export const makeDatabaseSampler = (
	object: Owner,
	sql: DoSql,
	limit: number | null = PAID_LIMIT_BYTES,
) => {
	let previous: { bytes: number | undefined; at: number; level: Level } | undefined
	return (now: number): DataPoint | undefined => {
		let bytes: number | undefined
		try {
			bytes = sql.databaseSize
		} catch {
			bytes = undefined
		}
		const valid = bytes !== undefined && Number.isFinite(bytes) && bytes >= 0 ? bytes : undefined
		const ratio = valid === undefined || limit === null || limit <= 0 ? undefined : valid / limit
		const level: Level =
			ratio === undefined
				? "unknown"
				: ratio >= 0.9
					? "critical"
					: ratio >= 0.8
						? "warning"
						: "normal"
		if (previous?.level === level && now - previous.at < SAMPLE_INTERVAL_MS) {
			return undefined
		}
		let source = "none"
		if ((level === "warning" || level === "critical") && previous?.level !== level) {
			try {
				source = sourceOf(sql, object)
			} catch {
				source = "unknown"
			}
		}
		const growth =
			valid === undefined || previous?.bytes === undefined
				? "unknown"
				: valid === previous.bytes
					? "stable"
					: valid > previous.bytes
						? "growing"
						: "shrinking"
		previous = { bytes: valid, at: now, level }
		const band =
			valid === undefined
				? "unknown"
				: valid < 1_000_000
					? "<1MB"
					: valid < 100_000_000
						? "1-100MB"
						: valid < 1_000_000_000
							? "100MB-1GB"
							: valid < 5_000_000_000
								? "1-5GB"
								: "5GB+"
		return {
			indexes: ["database_pressure"],
			blobs: ["database_pressure", object, level, band, growth, source],
			doubles: [1],
		}
	}
}

/** Runs one instance-local sampler from the object's existing maintenance alarm. */
export const observeDatabase = (
	object: Owner,
	sql: DoSql,
	write: (point: DataPoint) => Effect.Effect<void>,
) => {
	const sample = makeDatabaseSampler(object, sql)
	return Effect.gen(function* () {
		const point = sample(yield* Clock.currentTimeMillis)
		if (point !== undefined) {
			yield* write(point)
		}
	})
}
