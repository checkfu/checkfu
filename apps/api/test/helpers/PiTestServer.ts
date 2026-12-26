import { RuntimeContext } from "alchemy/RuntimeContext"
import * as Effect from "effect/Effect"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Layer from "effect/Layer"
import { makeApiHandler } from "../../src/Http/Router.ts"
import { makePiDurableTestLayer, TEST_RUNTIME } from "./ApiHarness.ts"

/** An API whose agents run in Pi with custom tools. `model` answers each model call. */
export const makePiTestServer = (
	model: Parameters<typeof makePiDurableTestLayer>[0],
	options?: Pick<NonNullable<Parameters<typeof makePiDurableTestLayer>[1]>, "builtinTools">,
) =>
	Effect.gen(function* () {
		const { layer, workspaceFiles } = makePiDurableTestLayer(model, { mcpTools: [], ...options })
		const context = yield* Layer.build(layer)
		const { fetch } = yield* makeApiHandler.pipe(Effect.provide(context))
		const run = Effect.runPromiseWith(context)
		return {
			workspaceFiles,
			apiFetch: (request: Request) =>
				run(
					fetch.pipe(
						Effect.provideService(
							HttpServerRequest.HttpServerRequest,
							HttpServerRequest.fromWeb(request),
						),
						Effect.provideService(RuntimeContext, TEST_RUNTIME),
						Effect.map((response) => HttpServerResponse.toWeb(response)),
					),
				),
		}
	})
