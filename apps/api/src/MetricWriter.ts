import * as Cloudflare from "@alchemy.run/cloudflare"
import type { DataPoint } from "@alchemy.run/cloudflare/AnalyticsEngine"
import { RuntimeContext } from "alchemy/RuntimeContext"
import { Stage } from "alchemy/Stage"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"

export const MetricWriter = Context.Reference<(point: DataPoint) => Effect.Effect<void>>(
	"@checkfu/api/MetricWriter",
	{ defaultValue: () => () => Effect.void },
)

export const MetricWriterLive = Layer.effect(
	MetricWriter,
	Effect.gen(function* () {
		const stage = Option.getOrElse(yield* Effect.serviceOption(Stage), () => "local")
		const dataset = yield* Cloudflare.AnalyticsEngine.WriteDataset(
			yield* Cloudflare.AnalyticsEngine.Dataset("Metrics", {
				dataset: `checkfu_${stage.replaceAll(/[^A-Za-z0-9_]/g, "_")}_metrics`,
			}),
		)
		const runtime = yield* Cloudflare.Worker
		return (point: DataPoint) =>
			dataset.writeDataPoint(point).pipe(
				Effect.provideService(RuntimeContext, runtime),
				Effect.catchCause((cause) => Effect.logWarning("Metric was not written", cause)),
			)
	}),
).pipe(Layer.provide(Cloudflare.AnalyticsEngine.WriteDatasetBinding))
