import * as DomainCluster from "@alchemy.run/domain/EffectCluster"
import * as Cluster from "@alchemy.run/effect-cluster"
import * as ClusterDocker from "@alchemy.run/effect-cluster/Docker"
import * as Layer from "effect/Layer"
import { hostWebhooks } from "../WebhooksLive.ts"

export const Database = ClusterDocker.Database("CheckfuCluster")

export const Pool = ClusterDocker.SwarmPool("Runners", { replicas: 2 }).pipe(
	Layer.provide(Database),
)

export default hostWebhooks(
	DomainCluster.layerEntities().pipe(
		Layer.provideMerge(Cluster.layerObjectHost("Checkfu", { main: import.meta.url, pool: Pool })),
	),
)
