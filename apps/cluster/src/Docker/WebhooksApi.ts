import * as Docker from "@alchemy.run/docker"
import * as Cluster from "@alchemy.run/effect-cluster"
import { Stage } from "alchemy/Stage"
import * as Effect from "effect/Effect"
import { webhooksFetch } from "../Http.ts"
import WebhooksLive, { Database } from "./Webhooks.ts"

export const CLUSTER_HTTP_PORT = 3000
export const clusterApiServiceName = (stage: string) => `checkfu-cluster-${stage}-api`

export const webhooksServiceProps = Effect.gen(function* () {
	const database = yield* Cluster.Database.Database
	const stage = yield* Stage
	return {
		name: clusterApiServiceName(stage),
		port: CLUSTER_HTTP_PORT,
		environment: { CLUSTER_DATABASE_URL: database.url },
		networks: database.network?.kind === "docker" ? [{ name: database.network.name }] : [],
	}
}).pipe(Effect.provide(Database))

export default class WebhooksApi extends Docker.Service<WebhooksApi>()(
	"WebhooksApi",
	Effect.map(webhooksServiceProps, (props) => ({ ...props, main: import.meta.url })),
	Effect.gen(function* () {
		return { fetch: yield* webhooksFetch }
	}).pipe(Effect.provide(WebhooksLive)),
) {}
