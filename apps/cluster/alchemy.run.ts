import * as Docker from "@alchemy.run/docker"
import * as Cluster from "@alchemy.run/effect-cluster"
import * as Alchemy from "alchemy"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import WebhooksApi, { PORT } from "./src/Docker/WebhooksApi.ts"

export default Alchemy.Stack(
	"CheckfuCluster",
	{
		providers: Layer.mergeAll(Docker.providers(), Cluster.providers()),
		state: Alchemy.localState(),
	},
	Effect.gen(function* () {
		const api = yield* WebhooksApi
		return { url: `http://localhost:${PORT}`, service: api.name }
	}),
)
