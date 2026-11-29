import { WebhookSigningMasterKey, makeWebhookMasterKey } from "@checkfu/api/Webhooks/WebhookSigning"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Effect from "effect/Effect"
import * as Hex from "effect/encoding/Hex"
import * as Layer from "effect/Layer"
import * as SqlClient from "effect/sql/SqlClient"
import { onceSucceeded } from "./OnceSucceeded.ts"
import { ClusterDatabase } from "./PostgresListing.ts"

const NAME = "webhook-signing"

export const ClusterSigningKey = Layer.effect(
	WebhookSigningMasterKey,
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient
		const random = yield* SecureRandom.SecureRandom
		const secret = sql.withTransaction(
			Effect.gen(function* () {
				yield* sql`SELECT pg_advisory_xact_lock(hashtext('checkfu_cluster_keys'))`
				yield* sql`CREATE TABLE IF NOT EXISTS checkfu_cluster_keys (name TEXT PRIMARY KEY, secret TEXT NOT NULL)`
				const fresh = Hex.encode(yield* random.randomBytes(32))
				yield* sql`INSERT INTO checkfu_cluster_keys (name, secret) VALUES (${NAME}, ${fresh}) ON CONFLICT (name) DO NOTHING`
				const [row] = yield* sql<{
					secret: string
				}>`SELECT secret FROM checkfu_cluster_keys WHERE name = ${NAME}`
				return row?.secret ?? fresh
			}),
		)
		const key = yield* onceSucceeded(Effect.flatMap(secret, makeWebhookMasterKey))
		return { key: Effect.orDie(key) }
	}),
).pipe(Layer.provide([ClusterDatabase, SecureRandom.layerWebCrypto]))
