import * as SQL from "@alchemy.run/sql/Postgres"
import { POSTGRES_LISTING_SCHEMA } from "@checkfu/api/PostgresListingSchema"
import { makeSqlListingStore } from "@checkfu/api/SqlListingStore"
import { ListingStore } from "@checkfu/domain/Listing/ListingStore"
import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as SqlClient from "effect/sql/SqlClient"
import { onceSucceeded } from "./OnceSucceeded.ts"

export const ClusterDatabase = SQL.PostgresLayer({
	url: Effect.orDie(Config.Redacted("CLUSTER_DATABASE_URL")),
})

const migrate = Effect.gen(function* () {
	const sql = yield* SqlClient.SqlClient
	yield* sql.withTransaction(
		Effect.gen(function* () {
			yield* sql`SELECT pg_advisory_xact_lock(hashtext('checkfu_listing'))`
			for (const statement of POSTGRES_LISTING_SCHEMA) {
				yield* sql.unsafe(statement)
			}
		}),
	)
})

export const initializedListing = <E>(
	store: ListingStore["Service"],
	initialize: Effect.Effect<unknown, E>,
) =>
	Effect.gen(function* () {
		const migrated = Effect.orDie(yield* onceSucceeded(initialize))
		return ListingStore.of({
			record: (changes) => Effect.andThen(migrated, store.record(changes)),
			page: (filter, page) => Effect.andThen(migrated, store.page(filter, page)),
			get: (kind, id) => Effect.andThen(migrated, store.get(kind, id)),
		})
	})

export const PostgresListing = Layer.effect(
	ListingStore,
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient
		const store = yield* makeSqlListingStore
		return yield* initializedListing(
			store,
			Effect.provideService(migrate, SqlClient.SqlClient, sql),
		)
	}),
).pipe(Layer.provide(ClusterDatabase))
