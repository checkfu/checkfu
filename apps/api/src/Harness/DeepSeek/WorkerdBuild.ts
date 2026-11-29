import type { WorkerProps } from "@alchemy.run/cloudflare"
import { resolveSource } from "@alchemy.run/cloudflare/Workers"
import type { SourceContext, WorkerSourceModule } from "@alchemy.run/cloudflare/Workers"
import * as Effect from "effect/Effect"
import { fileURLToPath } from "node:url"

type WorkerBuildInput = NonNullable<NonNullable<WorkerProps["build"]>["input"]>

const transport = "checkfu:deepseek-workerd-transport"
const llmEntry = "/@deepseek-ai/dsh-llm/lib/index.js"
const providerEntry = "/@deepseek-ai/dsh-llm-deepseek/lib/index.js"

/** Limit compatibility to the published DSH entry modules on this Worker. */
const deepSeekWorkerdBuild = {
	name: "checkfu-deepseek-workerd",
	resolveId: {
		order: "pre",
		handler(source, importer) {
			if (source === transport || (source === "node:module" && importer?.endsWith(llmEntry))) {
				return fileURLToPath(new URL("./WorkerdTransport.ts", import.meta.url))
			}
		},
	},
	transform(code, id) {
		if (id.endsWith(providerEntry)) {
			return `import { fetch } from ${JSON.stringify(transport)};\n${code}`
		}
	},
} satisfies WorkerBuildInput["plugins"]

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
