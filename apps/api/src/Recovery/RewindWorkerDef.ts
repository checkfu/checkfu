import * as Cloudflare from "@alchemy.run/cloudflare"

/**
 * The deployer's door to taking every object back to a moment (KIR-287). It hosts nothing: it only
 * binds the objects of the other workers, and answers a call carrying the deployment's root key.
 */
export class RewindWorker extends Cloudflare.Worker<RewindWorker, Record<never, never>>()(
	"RewindWorker",
) {}
