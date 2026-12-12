import { AGENT_HARNESSES } from "@checkfu/sdk/AgentInput"
import { afterAll, beforeAll, it } from "vitest"
import { startFakeGitHubServer } from "./FakeGitHubServer.ts"
import {
	productModels,
	startProductProviders,
	verifyAutomationTriggers,
} from "./HarnessProductProviders.ts"
import { piSessionHelpers } from "./PiSessionStack.ts"
import { startAlchemyDev } from "./WorkerdStack.ts"

let providers: Awaited<ReturnType<typeof startProductProviders>>
let github: Awaited<ReturnType<typeof startFakeGitHubServer>>
let worker: Awaited<ReturnType<typeof startAlchemyDev>>

beforeAll(async () => {
	providers = await startProductProviders()
	github = await startFakeGitHubServer([])
	worker = await startAlchemyDev(providers.openAI.baseUrl, github.baseUrl, undefined, {
		useProductionMachineIdle: true,
	})
}, 480_000)

afterAll(async () => {
	try {
		await worker?.stop()
	} finally {
		await Promise.all([providers?.openAI.close(), github?.close()])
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
			context,
		)
	},
)
