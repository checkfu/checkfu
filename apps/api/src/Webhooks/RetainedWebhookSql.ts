export interface RetainedWebhookRows {
	readonly deliveries: Iterable<unknown>
	readonly healthOutcomes: Iterable<unknown>
}

type SqlValue = string | number | bigint | ArrayBuffer | Uint8Array | null

interface RetainedSql {
	readonly exec: (
		query: string,
		...bindings: Array<number>
	) => {
		readonly toArray: () => ReadonlyArray<Record<string, SqlValue>>
	}
}

const readPageSize = 32

function* rows(sql: RetainedSql, query: string): Iterable<unknown> {
	for (let offset = 0; ; offset += readPageSize) {
		const page = sql.exec(query, readPageSize, offset).toArray()
		yield* page
		if (page.length < readPageSize) {
			return
		}
	}
}

export const readRetainedWebhookRows = (sql: RetainedSql): RetainedWebhookRows => {
	const tables = new Set(
		sql
			.exec(
				"SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('webhook_deliveries', 'webhook_health_outcomes')",
			)
			.toArray()
			.map((row) => row.name),
	)
	return {
		deliveries: tables.has("webhook_deliveries")
			? rows(sql, "SELECT * FROM webhook_deliveries ORDER BY delivery_id LIMIT ? OFFSET ?")
			: [],
		healthOutcomes: tables.has("webhook_health_outcomes")
			? rows(sql, "SELECT * FROM webhook_health_outcomes ORDER BY outcome_id LIMIT ? OFFSET ?")
			: [],
	}
}
