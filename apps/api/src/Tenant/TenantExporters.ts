import { MAX_TRACE_EXPORTERS } from "@checkfu/sdk/Limits"
import { ExporterConfig, ExportResult } from "@checkfu/sdk/Traces"
import * as Schema from "effect/Schema"
import { sqlAll, sqlOne, rowString, rowNumber, rowNullableString } from "../Sqlite/SqlStorage.ts"
import type { DoSql } from "../Sqlite/SqlStorage.ts"

const config = Schema.decodeUnknownSync(Schema.fromJsonString(ExporterConfig))
const result = Schema.decodeUnknownSync(Schema.fromJsonString(ExportResult))

/** Each immutable destination ID is its revision. Deletion invalidates pending deliveries. */
export const makeExporters = (sql: DoSql) => ({
	createExporter: (
		workspace: string,
		id: string,
		input: ExporterConfig,
		sealed: string,
		now: number,
	) =>
		sqlOne(
			sql,
			"INSERT INTO otel_exporters(workspace_id,id,config,sealed_headers,created_at) SELECT ?,?,?,?,? WHERE (SELECT COUNT(*) FROM otel_exporters WHERE workspace_id=?) < ? RETURNING id",
			workspace,
			id,
			JSON.stringify(input),
			sealed,
			now,
			workspace,
			MAX_TRACE_EXPORTERS,
		) !== undefined,
	listExporters: (workspace: string, id?: string) =>
		sqlAll(
			sql,
			"SELECT id,config,created_at,last_delivery,CASE WHEN ? IS NULL THEN '' ELSE sealed_headers END AS sealed_headers FROM otel_exporters WHERE workspace_id=? AND (? IS NULL OR id=?) ORDER BY created_at,id",
			id ?? null,
			workspace,
			id ?? null,
			id ?? null,
		).map((row) => {
			const last = rowNullableString(row, "last_delivery")
			return {
				id: rowString(row, "id"),
				config: config(rowString(row, "config")),
				sealed: rowString(row, "sealed_headers"),
				created: rowNumber(row, "created_at"),
				last_delivery: last === null ? null : result(last),
			}
		}),
	/** Stores headers sealed again, unless the exporter was deleted or its headers changed since they were read. */
	resealExporter: (workspace: string, id: string, from: string, to: string) => {
		sql.exec(
			"UPDATE otel_exporters SET sealed_headers=? WHERE workspace_id=? AND id=? AND sealed_headers=?",
			to,
			workspace,
			id,
			from,
		)
	},
	deleteExporter: (workspace: string, id: string) =>
		sqlOne(
			sql,
			"DELETE FROM otel_exporters WHERE workspace_id=? AND id=? RETURNING id",
			workspace,
			id,
		) !== undefined,
	recordExport: (workspace: string, id: string, outcome: ExportResult) => {
		sql.exec(
			"UPDATE otel_exporters SET last_delivery=? WHERE workspace_id=? AND id=? AND (last_delivery IS NULL OR json_extract(last_delivery,'$.at')<=?)",
			JSON.stringify(outcome),
			workspace,
			id,
			outcome.at,
		)
	},
})
