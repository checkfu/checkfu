import * as Docker from "@alchemy.run/docker"
import * as Cluster from "@alchemy.run/effect-cluster"
import * as Effect from "effect/Effect"
import { webhooksFetch } from "../Http.ts"
import WebhooksLive, { Database } from "./Webhooks.ts"

export const PORT = 8790

export default class WebhooksApi extends Docker.Service<WebhooksApi>()(
	"WebhooksApi",
	Effect.gen(function* () {
		const database = yield* Cluster.Database.Database
		return {
			main: import.meta.url,
			port: 3000,
			ports: [{ external: PORT, internal: 3000 }],
			environment: { CLUSTER_DATABASE_URL: database.url },
			networks: database.network?.kind === "docker" ? [{ name: database.network.name }] : [],
		}
	}).pipe(Effect.provide(Database)),
	Effect.gen(function* () {
		return { fetch: yield* webhooksFetch }
	}).pipe(Effect.provide(WebhooksLive)),
) {}
