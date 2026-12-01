import { resolveSource } from "@alchemy.run/cloudflare/Workers"
import type { SourceContext, WorkerSourceModule } from "@alchemy.run/cloudflare/Workers"
import { deepSeekWorkerdBuild } from "@checkfu/deepseek-durable-objects/workerd"
import * as Effect from "effect/Effect"

const withTransport = <Context extends SourceContext>(context: Context): Context => ({
	...context,
	extraOptions: { input: { plugins: [deepSeekWorkerdBuild] } },
})

// Alchemy's local build runs in a sidecar. Load the plugin there instead of
// sending functions through the Worker's serializable resource props.
export default {
	make: () =>
		Effect.map(
			resolveSource({ main: new URL("../AlternateHarnessWorker.ts", import.meta.url).href }),
			(source) => ({
				...source,
				build: (context) => source.build(withTransport(context)),
				hash: (context, previous) => source.hash(withTransport(context), previous),
				dev: (context) => source.dev(withTransport(context)),
			}),
		),
} satisfies WorkerSourceModule
