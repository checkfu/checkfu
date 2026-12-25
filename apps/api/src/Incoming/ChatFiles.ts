import { CHANNEL_FILE_LINK_SECONDS } from "@checkfu/sdk/Limits"
import type { FileId } from "@checkfu/domain/File"
import type { WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import { makeDownloadLinks } from "../Http/DownloadLinks.ts"
import { reject } from "../Http/HttpHelpers.ts"
import { TenantClient, keepFile } from "../Tenant/TenantClient.ts"

/** Adds one line per file to a message: its name and a link that downloads it until the link expires. */
export const makeWithFileLinks = Effect.gen(function* () {
	const tenants = yield* TenantClient
	const links = yield* makeDownloadLinks
	return Effect.fnUntraced(function* (
		workspace: WorkspaceId,
		origin: string | undefined,
		text: string,
		files: ReadonlyArray<FileId>,
		sessionId?: string,
	) {
		if (files.length === 0) {
			return text
		}
		if (origin === undefined) {
			return yield* reject(503, "Download origin is unavailable.")
		}
		const tenant = tenants.forTenant(workspace)
		const lines = yield* Effect.forEach(files, (id) =>
			Effect.gen(function* () {
				const file = yield* keepFile(tenant, id)
				if (
					file === null ||
					file.status !== "ready" ||
					file.internal ||
					file.workspace_id !== workspace ||
					(sessionId !== undefined && file.origin_session_id !== sessionId) ||
					(file.expires_at !== null && file.expires_at <= (yield* Clock.currentTimeMillis))
				) {
					return yield* reject(404, `File ${id} not found.`, { resource_id: id })
				}
				const { url } = yield* links.createAt(
					origin,
					workspace,
					{ group: "files", id },
					file.sha256,
					CHANNEL_FILE_LINK_SECONDS,
				)
				return `${file.filename}: ${url}`
			}),
		)
		return `${text}\n\n${lines.join("\n")}`
	})
})
