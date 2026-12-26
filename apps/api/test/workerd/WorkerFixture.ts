import type * as Cloudflare from "@alchemy.run/cloudflare"
import type { HttpEffect } from "alchemy/Http"
import type { RuntimeContext } from "alchemy/RuntimeContext"

/** The shape of a fixture Worker. It names the handler, so a service the handler needs and nobody provides is a type error. */
export type WorkerFixture = {
	readonly fetch: HttpEffect<Cloudflare.WorkerServices | RuntimeContext>
}
