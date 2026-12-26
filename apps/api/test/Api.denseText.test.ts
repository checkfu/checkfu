import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import { makeApiHandler } from "../src/Http/Router.ts"
import {
	AUTH_HEADERS,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
	TEST_API_KEY,
} from "./helpers/ApiHarness.ts"

const DENSE = { letter: "漢", tokensPerCharacter: 1.4, length: 5200 }
const LATIN = { letter: "x", tokensPerCharacter: 0.25, length: 15_000 }

interface ModelRequest {
	readonly tokens: number
	readonly summary: boolean
	readonly firstQuestion: number | undefined
}

interface Conversation {
	readonly requests: ReadonlyArray<ModelRequest>
	/** What the provider counts and accepts from now on. */
	readonly count: (tokensPerCharacter: number) => void
	readonly ask: (question: number, text: string) => Effect.Effect<string>
	readonly compact: Effect.Effect<boolean>
}

/** A session on a model with a window of 65,536 tokens, whose provider counts and refuses like a real one. */
const inConversation = async (use: (conversation: Conversation) => Effect.Effect<void>) => {
	const requests: Array<ModelRequest> = []
	let tokensPerCharacter = 0
	const world = makePiDurableTestLayer(
		async (model, context) => {
			const text = JSON.stringify(context.messages)
			const tokens = Math.ceil(text.length * tokensPerCharacter)
			const summary = text.includes("You summarize prior conversation history")
			const question = /Question (\d+)\./u.exec(text)?.[1]
			requests.push({
				tokens,
				summary,
				firstQuestion: question === undefined ? undefined : Number(question),
			})
			return tokens > model.contextWindow
				? {
						...makeAssistantReply(model, null, "", 0, 0),
						content: [],
						stopReason: "error",
						errorMessage: `400: This model's maximum context length is ${model.contextWindow} tokens. However, your messages resulted in ${tokens} tokens.`,
					}
				: makeAssistantReply(model, null, summary ? "What came before." : "Fine.", tokens, 10)
		},
		{
			metered: true,
			mcpTools: [],
			env: {
				CHECKFU_API_KEY: TEST_API_KEY,
				OPENAI_API_KEY: "sk-test",
				OPENROUTER_API_KEY: "sk-or-test",
			},
		},
	)
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch } = yield* makeApiHandler
				const post = (path: string, body: unknown) =>
					Effect.gen(function* () {
						const response = yield* sendRequest(fetch, {
							method: "POST",
							path,
							headers: AUTH_HEADERS,
							body,
						})
						return (yield* Effect.promise(() => response.json())) as {
							readonly id: string
							readonly status: string
							readonly changed: boolean
						}
					})
				const agent = yield* post("/v1/agents", {
					name: "Reader",
					model: "openrouter/z-ai/glm-4.5v",
				})
				const session = yield* post("/v1/sessions", { agent: agent.id })
				const context = yield* Effect.context<Effect.Services<ReturnType<typeof post>>>()
				yield* use({
					requests,
					count: (next) => {
						tokensPerCharacter = next
					},
					ask: (question, text) =>
						post(`/v1/sessions/${session.id}/runs`, {
							prompt: `Question ${question}. ${text}`,
							wait: true,
						}).pipe(
							Effect.map((run) => run.status),
							Effect.provideContext(context),
						),
					compact: post(`/v1/sessions/${session.id}/compact`, {}).pipe(
						Effect.map((result) => result.changed),
						Effect.provideContext(context),
					),
				})
			}).pipe(Effect.scoped, Effect.provide(world.layer)),
		)
	} finally {
		await world.closeAll()
	}
}

it("goes on in text that takes more tokens than Pi estimates", () =>
	inConversation(({ ask, count, requests }) =>
		Effect.gen(function* () {
			count(DENSE.tokensPerCharacter)
			for (let question = 1; question <= 16; question += 1) {
				expect(yield* ask(question, DENSE.letter.repeat(DENSE.length))).toBe("completed")
			}
			expect(requests.filter((request) => request.summary).length).toBeGreaterThan(1)
		}),
	))

/** Eight questions that nearly fill the window, of which only the last was counted as what it takes. */
const fill = ({ ask, count }: Conversation) =>
	Effect.gen(function* () {
		count(LATIN.tokensPerCharacter)
		for (let question = 1; question <= 7; question += 1) {
			expect(yield* ask(question, DENSE.letter.repeat(DENSE.length))).toBe("completed")
		}
		count(DENSE.tokensPerCharacter)
		expect(yield* ask(8, DENSE.letter.repeat(DENSE.length))).toBe("completed")
	})

it("goes on with the next message when the window is already full", () =>
	inConversation((conversation) =>
		Effect.gen(function* () {
			yield* fill(conversation)
			expect(yield* conversation.ask(9, DENSE.letter.repeat(DENSE.length))).toBe("completed")
			expect(conversation.requests.at(-1)?.tokens).toBeLessThan(30_000)
		}),
	))

it("shortens a full window when asked to compact", () =>
	inConversation((conversation) =>
		Effect.gen(function* () {
			yield* fill(conversation)
			expect(yield* conversation.compact).toBe(true)
			expect(yield* conversation.ask(9, "Go on.")).toBe("completed")
			expect(conversation.requests.at(-1)?.tokens).toBeLessThan(25_000)
		}),
	))

it("keeps 20,000 estimated tokens of text that takes fewer than Pi estimates", () =>
	inConversation(({ ask, count, requests }) =>
		Effect.gen(function* () {
			count(LATIN.tokensPerCharacter)
			for (let question = 1; question <= 13; question += 1) {
				expect(yield* ask(question, LATIN.letter.repeat(LATIN.length))).toBe("completed")
			}
			expect(requests.at(-2)).toMatchObject({ summary: true })
			expect(requests.at(-1)).toMatchObject({ summary: false, firstQuestion: 9 })
		}),
	))
