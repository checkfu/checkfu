import * as Cloudflare from "@alchemy.run/cloudflare"
import type { RepoLineageShape } from "./RepoLineage.do.ts"

/** Lean Durable Object owning content-addressed trees, commits, refs, and blob indexes per lineage. */
export class RepoLineageDO extends Cloudflare.DurableObject<RepoLineageDO, RepoLineageShape>()(
	"RepoLineageDO",
) {}

/**
 * Lean standalone Worker hosting RepoLineageDO (<300 KiB bundle closure).
 * Imports zero harness, LLM SDK, or legacy domain modules.
 */
export class RepoWorker extends Cloudflare.Worker<
	RepoWorker,
	Record<never, never>,
	RepoLineageDO
>()("RepoWorker") {}
