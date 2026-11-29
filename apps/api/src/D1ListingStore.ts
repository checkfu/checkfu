import * as Cloudflare from "@alchemy.run/cloudflare"
import * as SQL from "@alchemy.run/cloudflare/D1/SQL"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { toD1Jurisdiction } from "./D1Jurisdiction.ts"
import { placement } from "./Placement.ts"
import { SqlListingStore } from "./SqlListingStore.ts"
import type { Placement } from "./Placement.ts"

export const listingDatabaseProps = ({
	jurisdiction,
}: Placement): Effect.Effect<Cloudflare.D1.DatabaseProps> =>
	jurisdiction === "fedramp-high"
		? Effect.die(
				new Error(
					"D1 has no fedramp-high jurisdiction, so the listing database cannot be placed with the Durable Objects.",
				),
			)
		: Effect.succeed({
				migrations: "apps/api/migrations",
				...(jurisdiction === undefined
					? {}
					: {
							jurisdiction: toD1Jurisdiction(jurisdiction),
						}),
			})

export const ListingDatabase = Cloudflare.D1.Database(
	"ListingDatabase",
	Effect.orDie(Effect.flatMap(placement, listingDatabaseProps)),
)

export const D1ListingStore = SqlListingStore.pipe(
	Layer.provide(
		Layer.unwrap(
			Effect.gen(function* () {
				return SQL.D1Layer(yield* Cloudflare.D1.QueryDatabase(yield* ListingDatabase))
			}),
		),
	),
)
