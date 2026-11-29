import * as DomainCluster from "@alchemy.run/domain/EffectCluster"
import * as Cluster from "@alchemy.run/effect-cluster"
import * as ClusterDocker from "@alchemy.run/effect-cluster/Docker"
import { readWebhookEgressConfig } from "@checkfu/api/Webhooks/WebhookEgressConfig"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { hostWebhooks } from "../WebhooksLive.ts"

export const Database = ClusterDocker.Database("CheckfuCluster")

// Read the proxy settings during the pool's construction so Alchemy binds them to its runners.
export const Pool = Layer.unwrap(
	Effect.as(readWebhookEgressConfig, ClusterDocker.SwarmPool("Runners", { replicas: 2 })),
).pipe(Layer.provide(Database))

export default hostWebhooks(
	DomainCluster.layerEntities().pipe(
		Layer.provideMerge(Cluster.layerObjectHost("Checkfu", { main: import.meta.url, pool: Pool })),
	),
)
