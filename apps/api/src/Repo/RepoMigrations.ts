import { ALARM_JOBS_STATEMENTS } from "../Sqlite/AlarmJobs.ts"
import type { DoMigration } from "../Sqlite/Migrations.ts"

/** Append-only SQLite schema migrations for `RepoLineageDO`. */
export const REPO_MIGRATIONS: ReadonlyArray<DoMigration> = [
	{
		version: 1,
		name: "initial_repo_lineage_schema",
		statements: [
			"CREATE TABLE IF NOT EXISTS lineage_meta (id INTEGER PRIMARY KEY CHECK (id = 1), tenant_id TEXT NOT NULL, lineage_id TEXT NOT NULL, created_at INTEGER NOT NULL)",
			"CREATE TABLE IF NOT EXISTS blobs_index (sha256 TEXT PRIMARY KEY, size INTEGER NOT NULL, r2_synced INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL)",
			"CREATE TABLE IF NOT EXISTS blobs_cache (sha256 TEXT PRIMARY KEY, bytes BLOB NOT NULL, size INTEGER NOT NULL, last_accessed_at INTEGER NOT NULL)",
			"CREATE INDEX IF NOT EXISTS blobs_cache_lru_idx ON blobs_cache (last_accessed_at ASC, sha256 ASC)",
			"CREATE TABLE IF NOT EXISTS trees (tree_id TEXT PRIMARY KEY, entries_json TEXT NOT NULL, file_count INTEGER NOT NULL, total_bytes INTEGER NOT NULL, created_at INTEGER NOT NULL)",
			"CREATE TABLE IF NOT EXISTS commits (commit_id TEXT PRIMARY KEY, parent_id TEXT, tree_id TEXT NOT NULL, author TEXT NOT NULL, message TEXT NOT NULL, metadata_json TEXT NOT NULL, created_at INTEGER NOT NULL)",
			"CREATE TABLE IF NOT EXISTS refs (ref_name TEXT PRIMARY KEY, commit_id TEXT NOT NULL, lease_holder TEXT, lease_epoch INTEGER NOT NULL DEFAULT 0, lease_expires_at INTEGER, updated_at INTEGER NOT NULL)",
			"CREATE TABLE IF NOT EXISTS r2_outbox (sha256 TEXT PRIMARY KEY, queued_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER NOT NULL, last_error TEXT)",
			"CREATE INDEX IF NOT EXISTS r2_outbox_due_idx ON r2_outbox (next_attempt_at ASC, sha256 ASC)",
			...ALARM_JOBS_STATEMENTS,
		],
	},
	{
		version: 2,
		name: "store_trees_in_chunks",
		statements: [
			"CREATE TABLE IF NOT EXISTS tree_chunks (chunk_id TEXT PRIMARY KEY, entries_json TEXT NOT NULL, entry_count INTEGER NOT NULL, created_at INTEGER NOT NULL)",
			"INSERT INTO tree_chunks (chunk_id, entries_json, entry_count, created_at) SELECT tree_id, entries_json, file_count, created_at FROM trees WHERE file_count > 0",
			"ALTER TABLE trees ADD COLUMN chunks_json TEXT NOT NULL DEFAULT '[]'",
			"UPDATE trees SET chunks_json = json_array(json_object('id', tree_id, 'first', json_extract(entries_json, '$[0].path'), 'count', file_count)) WHERE file_count > 0",
			"ALTER TABLE trees DROP COLUMN entries_json",
			"ALTER TABLE trees DROP COLUMN total_bytes",
		],
	},
	{
		version: 3,
		name: "grant_sent_blobs_to_refs",
		statements: [
			"CREATE TABLE IF NOT EXISTS blob_grants (grant_id INTEGER PRIMARY KEY AUTOINCREMENT, ref_name TEXT NOT NULL, sha256 TEXT NOT NULL, UNIQUE (ref_name, sha256))",
		],
	},
	{
		version: 4,
		name: "outbox_claim_identity",
		statements: ["ALTER TABLE r2_outbox ADD COLUMN claim_id TEXT"],
	},
]
