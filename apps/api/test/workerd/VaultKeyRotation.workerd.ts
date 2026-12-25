import { expect, it } from "vitest"
import { startFakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import { piSessionHelpers } from "./PiSessionStack.ts"
import { startAlchemyDev } from "./WorkerdStack.ts"
import { TEST_MODEL } from "./TestModel.ts"

interface Sweep {
	readonly updated: number
	readonly skipped: number
	readonly locked: number
}

it(
	"rotates the vault key: add a key, rewrap every stored secret, then remove the old key",
	{ tags: ["acceptance"], timeout: 600_000 },
	async ({ signal }) => {
		const provider = await startFakeOpenAIResponsesServer((request) => ({
			kind: "reply",
			text: `Echo: ${request.lastUserText}`,
			inputTokens: 11,
			outputTokens: 5,
		}))
		const oldKey = "vault-rotation-old-key"
		const newKey = "vault-rotation-new-key"
		const token = "rotation-provider-token"
		let worker: Awaited<ReturnType<typeof startAlchemyDev>> | undefined
		const start = async (keys: string, stage?: string) => {
			await worker?.halt()
			worker = await startAlchemyDev(provider.baseUrl, provider.baseUrl, stage, {
				canonicalOpenAI: true,
				oauthProviderUrl: provider.baseUrl + "/responses",
				vaultEncryptionKeys: keys,
				signal,
				fixture: {
					config: "apps/api/test/workerd/ProviderCredentialsFixture.stack.ts",
					stack: "ProviderCredentialsFixture",
					worker: "ApiWorker",
					harness: true,
				},
			})
			return worker.stage
		}
		const api = piSessionHelpers({
			baseUrl: () => worker?.baseUrl ?? "",
			agentId: () => "",
			environmentId: () => "",
		})
		const sweep = async (): Promise<Sweep> => {
			const total = { updated: 0, skipped: 0, locked: 0 }
			let cursor: string | null = null
			do {
				const page: {
					readonly status: number
					readonly body: Sweep & { readonly next_cursor: string | null }
				} = await api.apiJson<Sweep & { readonly next_cursor: string | null }>(
					"/v1/custody/rewrap",
					{ method: "POST", body: { direction: "rotate", ...(cursor === null ? {} : { cursor }) } },
				)
				expect(page.status, JSON.stringify(page.body)).toBe(200)
				total.updated += page.body.updated
				total.skipped += page.body.skipped
				total.locked += page.body.locked
				cursor = page.body.next_cursor
			} while (cursor !== null)
			return total
		}
		try {
			const stage = await start(oldKey)
			const environment = await api.createResource<{ readonly id: string }>("/v1/environments", {
				name: "Rotation",
			})
			const saved = await api.apiFetch("/v1/provider_credentials", {
				method: "POST",
				body: { provider: "openai", display_name: "Rotated", key: token },
			})
			const savedText = await saved.text()
			expect(saved.status, savedText).toBe(201)
			const { id: credential } = JSON.parse(savedText) as { readonly id: string }
			const agent = await api.createResource<{ readonly id: string }>("/v1/agents", {
				name: "Rotation",
				model: { id: TEST_MODEL, provider_credential_id: credential },
			})
			const turn = async (text: string) => {
				const session = await api.createResource<{ readonly id: string }>("/v1/sessions", {
					agent: agent.id,
					environment_id: environment.id,
				})
				expect(await api.replyAfterTurn(session.id, text, 1)).toBe(`Echo: ${text}`)
			}
			await turn("before rotation")

			await start(newKey, stage)
			const unopened = await sweep()
			expect(unopened.updated).toBe(0)
			expect(unopened.locked).toBeGreaterThanOrEqual(1)

			await start(`${newKey},${oldKey}`, stage)
			const rewrapped = await sweep()
			expect(rewrapped.locked).toBe(0)
			expect(rewrapped.updated).toBe(unopened.locked)
			const again = await sweep()
			expect(again).toEqual({
				updated: 0,
				skipped: rewrapped.updated + rewrapped.skipped,
				locked: 0,
			})

			await start(newKey, stage)
			expect(await sweep()).toEqual({
				updated: 0,
				skipped: rewrapped.updated + rewrapped.skipped,
				locked: 0,
			})
			await turn("after rotation")
			expect(provider.requests.map((request) => request.authorization)).toEqual([
				`Bearer ${token}`,
				`Bearer ${token}`,
			])
		} finally {
			await worker?.stop()
			await provider.close()
		}
	},
)
