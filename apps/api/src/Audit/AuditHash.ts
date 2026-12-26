import * as Hex from "effect/encoding/Hex"
import { hash } from "fast-sha256"
import { canonicalJson } from "@checkfu/sdk/Security"

export interface AuditContent {
	readonly workspace_id: string
	readonly sequence: number
	readonly action: string
	readonly actor_id: string
	readonly resource_id: string
	readonly detail_json: string
	readonly occurred_at_ms: number
}

/** The text whose SHA-256 is an entry's content hash. */
export const auditContentText = (input: AuditContent): string =>
	canonicalJson({
		v: 2,
		workspace_id: input.workspace_id,
		sequence: input.sequence,
		action: input.action,
		actor_id: input.actor_id,
		resource_id: input.resource_id,
		detail_json: input.detail_json,
		occurred_at_ms: input.occurred_at_ms,
	})

/** The text whose SHA-256 is the chain's head after an entry. */
export const auditHeadText = (previousHeadHash: string, contentHash: string): string =>
	canonicalJson({ v: 2, previous_head_hash: previousHeadHash, content_hash: contentHash })

const utf8 = new TextEncoder()
const sha256 = (text: string) => Hex.encode(hash(utf8.encode(text)))

/** An entry's hashes after the given head, at once, so they can be made inside a SQL transaction. */
export const auditHashesAfter = (previousHeadHash: string, content: AuditContent) => {
	const content_hash = sha256(auditContentText(content))
	return {
		previous_head_hash: previousHeadHash,
		content_hash,
		head_hash: sha256(auditHeadText(previousHeadHash, content_hash)),
	}
}
