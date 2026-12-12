import * as Cloudflare from "@alchemy.run/cloudflare"
import type { RepoLineageDO } from "./RepoLineage.do.ts"

/**
 * Lean standalone Worker hosting RepoLineageDO (<300 KiB bundle closure).
 * Imports zero harness, LLM SDK, or legacy domain modules.
 */
export class RepoWorker extends Cloudflare.Worker<
	RepoWorker,
	Record<never, never>,
	RepoLineageDO
>()("RepoWorker") {}
