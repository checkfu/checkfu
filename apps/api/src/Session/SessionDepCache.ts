/** Canonical R2 object key for a session's private dependency-cache archive. */
export const sessionDepCacheArchiveKey = (tenantId: string, sessionId: string): string =>
	`dep-cache/${tenantId}/sessions/${sessionId}.tar.gz`

/** Canonical R2 prefix for any per-session dependency-cache sub-objects. */
export const sessionDepCachePrefix = (tenantId: string, sessionId: string): string =>
	`dep-cache/${tenantId}/sessions/${sessionId}/`
