import { AGENT_HARNESSES } from "@checkfu/sdk/AgentInput"
import { afterAll, beforeAll, it } from "vitest"
import { startFakeGitHubServer } from "./FakeGitHubServer.ts"
import { verifyAutomationTriggers } from "./HarnessAutomationTriggerJourney.ts"
import { productModels } from "./HarnessProductJourney.ts"
import { startProductProviders } from "./HarnessProductProviders.ts"
import { piSessionHelpers } from "./PiSessionStack.ts"
import { startAlchemyDev } from "./WorkerdStack.ts"

let providers: Awaited<ReturnType<typeof startProductProviders>>
let github: Awaited<ReturnType<typeof startFakeGitHubServer>>
let worker: Awaited<ReturnType<typeof startAlchemyDev>>

beforeAll(async () => {
	providers = await startProductProviders()
	github = await startFakeGitHubServer([])
	const { openAI, provider, custom } = providers
	worker = await startAlchemyDev(openAI.baseUrl, github.baseUrl, undefined, {
		anthropicBaseUrl: provider.baseUrl,
		deepSeekBaseUrl: provider.baseUrl,
		openRouterBaseUrl: provider.baseUrl,
		customHarness: custom.registration,
		useProductionMachineIdle: true,
	})
}, 480_000)

afterAll(async () => {
	try {
		await worker?.stop()
	} finally {
		await Promise.all([
			providers?.openAI.close(),
			providers?.provider.close(),
			providers?.custom.close(),
			github?.close(),
		])
	}
}, 120_000)

it.for(AGENT_HARNESSES)(
	"starts the same Automation by real cron and signed webhook using %s",
	{ concurrent: true, tags: ["acceptance"], timeout: 720_000 },
	async (harness, context) => {
		const api = piSessionHelpers({
			baseUrl: () => worker.baseUrl,
			agentId: () => "",
			environmentId: () => "",
		})
		await verifyAutomationTriggers(
			api,
			worker.baseUrl,
			{ harness, model: productModels[harness] },
			providers.custom.calls,
			context,
		)
	},
)
