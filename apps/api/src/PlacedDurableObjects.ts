import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { placement } from "./Placement.ts"

export const PlacedObjectHost = Layer.unwrap(
	Effect.map(placement, (where) => Cloudflare.layerObjectHost(where)),
)
