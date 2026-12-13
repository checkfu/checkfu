import { once } from "node:events"
import { createServer } from "node:http"
import { text } from "node:stream/consumers"
import { startAlchemyDev } from "./WorkerdStack.ts"

export const startJudgmentProvider = async (respond: (body: string) => object) => {
	const calls: Array<{
		readonly method: string | undefined
		readonly endpoint: string | Array<string> | undefined
		readonly authorization: string | undefined
		readonly gateway: string | Array<string> | undefined
		readonly body: string
	}> = []
	const provider = createServer((request, response) => {
		void text(request).then(
			(body) => {
				calls.push({
					method: request.method,
					endpoint: request.headers["x-fixture-provider-url"],
					authorization: request.headers.authorization,
					gateway: request.headers["cf-aig-gateway-id"],
					body,
				})
				response
					.writeHead(200, { "content-type": "application/json" })
					.end(JSON.stringify(respond(body)))
			},
			() => response.writeHead(400).end(),
		)
	})
	provider.listen(0, "127.0.0.1")
	await once(provider, "listening")
	const address = provider.address()
	if (address === null || typeof address === "string") {
		throw new Error("The decision provider fixture did not open a port.")
	}
	const providerUrl = `http://127.0.0.1:${address.port}`
	return {
		calls,
		url: providerUrl,
		close: () =>
			new Promise<void>((resolve, reject) => {
				provider.close((error) => (error ? reject(error) : resolve()))
				provider.closeAllConnections()
			}),
	}
}

export const fixtureStack = "ProviderCredentialsFixture"
export const cloudflareGateway = {
	account: "00000000000000000000000000000001",
	gateway: "decision-fixture",
}
export const startJudgmentWorker = (
	provider: string,
	model: string,
	signal: AbortSignal,
	stage?: string,
	origin = "https://api.typesafe.ai",
	useCloudflareGateway = false,
) =>
	startAlchemyDev(model, provider, stage, {
		oauthProviderUrl: provider,
		oauthProviderOrigin: origin,
		...(useCloudflareGateway ? { cloudflareDecisionGateway: cloudflareGateway } : {}),
		signal,
		fixture: {
			config: "apps/api/test/workerd/ProviderCredentialsFixture.stack.ts",
			stack: fixtureStack,
			worker: "ApiWorker",
			harness: true,
		},
	})
