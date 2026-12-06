import { hostname } from "node:os"
import * as Command from "effect/cli/Command"
import * as Flag from "effect/cli/Flag"
import * as Config from "effect/Config"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import * as Stdio from "effect/Stdio"
import { EnvironmentId } from "@checkfu/sdk/Schemas"
import { isSendableApiKey, resolveBaseUrl } from "../Client.ts"
import { configError } from "../Errors.ts"
import { COMMAND } from "../Invocation.ts"
import { RootCommand } from "../RootCommand.ts"
import { readSavedConnection } from "../SavedConnection.ts"
import { dockerMachines } from "../SelfHosted/Docker.ts"
import { workspaceImageTag } from "../SelfHosted/SandboxImage.ts"
import { serve } from "../SelfHosted/Serve.ts"
import { makeWorkClient } from "../SelfHosted/Work.ts"
import { withSigintHandler } from "../Signals.ts"
import { escapeTerminalControlCharacters, writeStderrLine } from "../TerminalOutput.ts"

export const RUNNER_KEY_ENV = "CHECKFU_RUNNER_KEY"
export const SANDBOX_IMAGE_REPOSITORY = "ghcr.io/checkfu/sandbox"

declare const CHECKFU_RUNNER_IMAGE_TAG: string | undefined

const runnerKey = Effect.gen(function* () {
	const key = yield* Config.option(Config.Redacted(RUNNER_KEY_ENV)).pipe(
		Effect.mapError((error) => configError(`Failed to read ${RUNNER_KEY_ENV}: ${error.message}`)),
	)
	const value = Option.getOrUndefined(Option.map(key, (secret) => Redacted.value(secret).trim()))
	if (value === undefined || value === "") {
		return yield* configError(
			`Missing ${RUNNER_KEY_ENV}. Create one with \`${COMMAND} environments create-runner-key --environment-id <id>\` and export it.`,
		)
	}
	if (!isSendableApiKey(value)) {
		return yield* configError(`${RUNNER_KEY_ENV} must be printable ASCII with no spaces.`)
	}
	return Redacted.make(value)
})

const defaultImage = Effect.tryPromise({
	try: async () =>
		typeof CHECKFU_RUNNER_IMAGE_TAG === "string"
			? CHECKFU_RUNNER_IMAGE_TAG
			: workspaceImageTag(),
	catch: () => configError("This build of the CLI cannot name the sandbox image; pass --image."),
}).pipe(Effect.map((tag) => `${SANDBOX_IMAGE_REPOSITORY}:${tag}`))

export const runnerCommand = Command.make(
	"runner",
	{
		environment: Flag.String("environment").pipe(
			Flag.withMetavar("ID"),
			Flag.withDescription("ID of the self_hosted environment to run machines for"),
		),
		image: Flag.String("image").pipe(
			Flag.withMetavar("IMAGE"),
			Flag.withDescription(
				"Docker image for session machines (defaults to the Checkfu sandbox image)",
			),
			Flag.optional,
		),
		capacity: Flag.Int("capacity").pipe(
			Flag.withDefault(16),
			Flag.withDescription("Most work items to run at once (1-16)"),
		),
		runnerId: Flag.String("runner-id").pipe(
			Flag.withMetavar("ID"),
			Flag.withDescription("Name this runner reports (defaults to the host name)"),
			Flag.optional,
		),
	},
	(flags) =>
		Effect.gen(function* () {
			if (flags.capacity < 1 || flags.capacity > 16) {
				return yield* configError("--capacity must be between 1 and 16.")
			}
			const environmentId = yield* Schema.decodeEffect(EnvironmentId)(flags.environment).pipe(
				Effect.mapError(() => configError("--environment must be an environment ID.")),
			)
			const root = yield* RootCommand
			const key = yield* runnerKey
			const baseUrl = yield* resolveBaseUrl(root.baseUrl, readSavedConnection)
			const image = Option.isSome(flags.image) ? flags.image.value : yield* defaultImage
			const runnerId = Option.getOrElse(flags.runnerId, () => hostname()).slice(0, 128)
			const work = yield* makeWorkClient({
				baseUrl,
				environmentId,
				runnerId,
				key,
			})
			const machines = yield* dockerMachines({
				image,
				environmentId,
				runnerId,
			})
			const stop = yield* Deferred.make<void>()
			const stdio = yield* Stdio.Stdio
			const log = (line: string) =>
				Effect.ignore(
					Effect.provideService(
						writeStderrLine(escapeTerminalControlCharacters(line)),
						Stdio.Stdio,
						stdio,
					),
				)
			yield* log(
				`Runner ${runnerId} is serving environment ${flags.environment} at ${baseUrl} with ${image}. Press Ctrl-C to stop.`,
			)
			yield* withSigintHandler(
				() => {
					Deferred.doneUnsafe(stop, Effect.void)
					return true
				},
				serve({
					work,
					machines,
					capacity: flags.capacity,
					heartbeatEvery: "10 seconds",
					retryAfter: "2 seconds",
					stop: Deferred.await(stop),
					log,
				}),
			)
			yield* log("Runner stopped; its machines were removed.")
		}),
).pipe(
	Command.withDescription(
		`Run the machines of a self_hosted environment's sessions in Docker on this host. Reads the runner key from ${RUNNER_KEY_ENV}.`,
	),
	Command.withExamples([
		{
			command: `${RUNNER_KEY_ENV}=ckr_... checkfu runner --environment env_...`,
			description: "Serve a self_hosted environment until Ctrl-C",
		},
	]),
)
