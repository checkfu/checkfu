import { it } from "vitest"
import { removeCrashedRuntimes } from "./CrashedRuntimes.ts"
import { productModels, startProductProviders } from "./HarnessProductProviders.ts"
import { ordersOrigin, verifyOpenApiApproval } from "./OpenApiApprovalJourney.ts"
import { startAlchemyDev } from "./WorkerdStack.ts"

it(
	"executes approved OpenAPI after restart and reads typed and text results in Code Mode on every harness",
	{ tags: ["acceptance"], timeout: 720_000 },
	async ({ onTestFinished }) => {
		const { openAI } = await startProductProviders()
		const startedStages = new Set<string>()
		onTestFinished(async () => {
			await openAI.close()
			await removeCrashedRuntimes(startedStages)
		})
		await verifyOpenApiApproval(productModels, async (url, stage) => {
			const started = await startAlchemyDev(openAI.baseUrl, openAI.baseUrl, stage, {
				oauthProviderUrl: url,
				oauthProviderOrigin: ordersOrigin,
				fixture: {
					config: "apps/api/test/workerd/ProviderCredentialsFixture.stack.ts",
					stack: "ProviderCredentialsFixture",
					worker: "ApiWorker",
					harness: true,
				},
			})
			startedStages.add(started.stage)
			return started
		})
	},
)
