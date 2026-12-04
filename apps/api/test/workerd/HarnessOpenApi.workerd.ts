import { it } from "vitest"
import { removeCrashedRuntimes } from "./CrashedRuntimes.ts"
import { productModels } from "./HarnessProductJourney.ts"
import { startProductProviders } from "./HarnessProductProviders.ts"
import { ordersOrigin, verifyOpenApiApproval } from "./OpenApiApprovalJourney.ts"
import { startAlchemyDev } from "./WorkerdStack.ts"

it(
	"executes approved OpenAPI after restart and reads typed and text results in Code Mode on every harness",
	{ tags: ["acceptance", "harness-openapi-approval"], timeout: 720_000 },
	async ({ onTestFinished }) => {
		const { openAI, provider, custom } = await startProductProviders()
		const startedStages = new Set<string>()
		onTestFinished(async () => {
			await Promise.all([openAI.close(), provider.close(), custom.close()])
			await removeCrashedRuntimes(startedStages)
		})
		await verifyOpenApiApproval(productModels, async (url, stage) => {
			const started = await startAlchemyDev(openAI.baseUrl, openAI.baseUrl, stage, {
				anthropicBaseUrl: provider.baseUrl,
				deepSeekBaseUrl: provider.baseUrl,
				openRouterBaseUrl: provider.baseUrl,
				customHarness: custom.registration,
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
