export const POSTGRES_LISTING_SCHEMA: ReadonlyArray<string> = [
	`CREATE TABLE IF NOT EXISTS listing (
	kind TEXT NOT NULL,
	id TEXT COLLATE "C" NOT NULL,
	created_at BIGINT NOT NULL,
	agent_id TEXT,
	status INTEGER NOT NULL,
	PRIMARY KEY (kind, id)
)`,
	"CREATE INDEX IF NOT EXISTS listing_live ON listing (kind, created_at, id) WHERE status = 0",
	"CREATE INDEX IF NOT EXISTS listing_live_by_agent ON listing (kind, agent_id, created_at, id) WHERE status = 0",
	"CREATE INDEX IF NOT EXISTS listing_kept ON listing (kind, created_at, id) WHERE status <= 1",
	"CREATE INDEX IF NOT EXISTS listing_kept_by_agent ON listing (kind, agent_id, created_at, id) WHERE status <= 1",
]
