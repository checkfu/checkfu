import { expect, it } from "@effect/vitest"
import { AlchemyContext } from "alchemy/AlchemyContext"
import { Stage } from "alchemy/Stage"
import * as ConfigProvider from "effect/ConfigProvider"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import { DEPLOY_ENV_FILE, apiWorkerConfiguredProvidersEnv } from "../src/Pi/PiCatalog.ts"

// A deploy's provider list never depends on who ran it: with an env file named, only that file is read.

const planned = (shell: Record<string, string>, files: Record<string, string>) =>
	apiWorkerConfiguredProvidersEnv.pipe(
		Effect.provideService(AlchemyContext, { dotAlchemy: ".alchemy", dev: false, adopt: false }),
		Effect.provideService(Stage, "live"),
		Effect.provide(
			Layer.mergeAll(
				ConfigProvider.layer(ConfigProvider.fromUnknown(shell)),
				FileSystem.layerNoop({
					readFileString: (path) =>
						path in files ? Effect.succeed(files[path] ?? "") : Effect.die(`no file ${path}`),
				}),
			),
		),
	)

it.effect("lists the providers the env file holds keys for, not the ones the shell adds", () =>
	Effect.gen(function* () {
		const env = yield* planned(
			{
				[DEPLOY_ENV_FILE]: "stage.env",
				ANTHROPIC_API_KEY: "sk-anthropic-file",
				OPENROUTER_API_KEY: "sk-or-shell-only",
			},
			{ "stage.env": "ANTHROPIC_API_KEY=sk-anthropic-file\n" },
		)
		expect(env).toEqual({ CHECKFU_CONFIGURED_PROVIDERS: JSON.stringify(["anthropic"]) })
	}),
)

it.effect("reads the shell as before when no env file is named", () =>
	Effect.gen(function* () {
		const env = yield* planned(
			{ ANTHROPIC_API_KEY: "sk-anthropic", OPENROUTER_API_KEY: "sk-or-shell" },
			{},
		)
		expect(env).toEqual({
			CHECKFU_CONFIGURED_PROVIDERS: JSON.stringify(["anthropic", "openrouter"]),
		})
	}),
)
