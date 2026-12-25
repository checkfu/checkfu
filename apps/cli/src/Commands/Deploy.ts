import { API_KEY_SECRET_NAME } from "@checkfu/pi/config-manifest"
import {
	CLOUDFLARE_ACCOUNT_ID_ENV,
	CLOUDFLARE_AI_API_KEY_ENV,
	CLOUDFLARE_GATEWAY_ID_ENV,
	CUSTOM_PROVIDERS_ENV,
	CUSTOM_PROVIDER_CATALOG_ENV,
	assertCloudflareWorkerEnvByteLimit,
	checkProviderCredentials,
	findProvider,
	parseCustomProvidersManifest,
	providerRequiredSecretEnvs,
	serializeCustomProviderCatalog,
	shouldBindCloudflareAiGateway,
	validateCustomProviderCredentials,
} from "@checkfu/pi/providers"
import type { ProviderSpec } from "@checkfu/pi/providers"
import { packEnvValue } from "alchemy/RuntimeContext"
import { createHash } from "node:crypto"
import * as Command from "effect/cli/Command"
import * as Hex from "effect/encoding/Hex"
import * as Flag from "effect/cli/Flag"
import * as Config from "effect/Config"
import * as ConfigProvider from "effect/ConfigProvider"
import * as Context from "effect/Context"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Option from "effect/Option"
import * as Path from "effect/Path"
import * as ChildProcess from "effect/process/ChildProcess"
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import * as Redacted from "effect/Redacted"
import * as Ref from "effect/Ref"
import * as Result from "effect/Result"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import type * as Scope from "effect/Scope"
import * as Stdio from "effect/Stdio"
import * as Stream from "effect/Stream"
import {
	explicitBaseUrl,
	isMissingWorkerFailure,
	isSendableApiKey,
	normalizeApiUrl,
	verifyApiKey,
} from "../Client.ts"
import {
	DEPLOY_ENV_FILE,
	DEPLOY_SANDBOX_IMAGE,
	DEPLOY_SOURCE_REVISION,
	SandboxImage,
	clearRevisions,
	prepareDestroy,
	readRevisions,
} from "../Deployment/Revision.ts"
import type { Destroy } from "../Deployment/Revision.ts"
import { RELEASE_TAG, REVISION, matchesReleaseImages } from "../Deployment/Release.ts"
import type { DeploymentRelease } from "../Deployment/Release.ts"
import {
	SANDBOX_IMAGE_PROGRESS_PREFIX,
	decodeSandboxImageProgress,
	formatSandboxImageProgress,
} from "../Deployment/SandboxImageProgress.ts"
import { STAGE_PATTERN, stagePathComponent } from "../Deployment/Stage.ts"
import {
	CliFailure,
	INTERRUPTED_EXIT_CODE,
	FAILURE_EXIT_CODE,
	USAGE_EXIT_CODE,
	configError,
	failure,
	httpFailure,
	interrupted,
	networkFailure,
	usageError,
} from "../Errors.ts"
import {
	readSavedConnection,
	removeSavedConnectionIf,
	writeSavedConnection,
} from "../SavedConnection.ts"
import type { SavedConnection } from "../SavedConnection.ts"
import { readIfPresent, removeIfPresent, restrictToOwner, writePrivate } from "../PrivateFile.ts"
import { COMMAND } from "../Invocation.ts"
import { checkoutRoot, isStandalone } from "../Standalone.ts"
import { writeStderrLine } from "../TerminalOutput.ts"

const STACK_NAME = "Checkfu"
export const DEFAULT_STAGE = "live"
const API_KEY_ENV = API_KEY_SECRET_NAME
const MIN_API_KEY_LENGTH = 16

interface ModelProvider {
	readonly id?: string
	readonly name: string
	readonly env: string
	readonly model?: string
}

const singleKeyProvider = (id: "anthropic" | "openai" | "openrouter"): ModelProvider => {
	const spec = findProvider(id)
	if (
		spec === undefined ||
		spec.defaultModel === undefined ||
		(spec.auth.kind !== "bearer" && spec.auth.kind !== "api_key_header")
	) {
		throw new Error(`Missing built-in provider specification for "${id}".`)
	}
	return { name: spec.name, env: spec.auth.env, model: spec.defaultModel }
}

const CLOUDFLARE_AI_GATEWAY_PROVIDER: ModelProvider = {
	name: "Cloudflare AI Gateway",
	env: CLOUDFLARE_GATEWAY_ID_ENV,
	model:
		findProvider("cloudflare-ai-gateway")?.defaultModel ??
		"cloudflare-ai-gateway/claude-sonnet-5-5",
}

const CLOUDFLARE_WORKERS_AI_PROVIDER: ModelProvider = {
	name: "Cloudflare Workers AI",
	env: CLOUDFLARE_AI_API_KEY_ENV,
	model:
		findProvider("cloudflare-workers-ai")?.defaultModel ??
		"cloudflare-workers-ai/@cf/deepseek-ai/deepseek-v4.1-flash-1017",
}

const MODEL_PROVIDERS: ReadonlyArray<ModelProvider> = [
	singleKeyProvider("anthropic"),
	singleKeyProvider("openai"),
	singleKeyProvider("openrouter"),
]

export interface Checkout {
	readonly root: string
	readonly dataRoot?: string
	readonly runtime: string
	readonly runtimeEnv: Readonly<Record<string, string>>
	readonly readyWithin: Duration.Input
	readonly managed?: boolean
	readonly sandboxImage?: string
	readonly stage?: string
	readonly environment?: Readonly<Record<string, string | undefined>>
	readonly selectStage?: () => Effect.Effect<void, CliFailure>
	readonly verifyOnly?: boolean
	readonly confirmReady?: () => Effect.Effect<void, CliFailure>
	readonly release?: DeploymentRelease
	readonly rollbackTo?: AutomaticRollback
	readonly sourceRevision?: Effect.Effect<
		string | undefined,
		never,
		ChildProcessSpawner.ChildProcessSpawner
	>
}

const cleanSourceRevision = (root: string) =>
	ChildProcessSpawner.ChildProcessSpawner.use((spawner) =>
		spawner.lines(
			ChildProcess.make("git", ["-C", root, "status", "--porcelain=v2", "--branch"], {
				stdin: "ignore",
				stderr: "ignore",
			}),
		),
	).pipe(
		Effect.map((lines) => {
			const head = lines
				.find((line) => line.startsWith("# branch.oid "))
				?.slice("# branch.oid ".length)
			return head !== undefined &&
				REVISION.test(head) &&
				lines.every((line) => line.startsWith("# "))
				? head
				: undefined
		}),
		Effect.orElseSucceed(() => undefined),
	)

export const Checkout = Context.Reference<Checkout>("@checkfu/cli/Checkout", {
	defaultValue: () => ({
		root: checkoutRoot,
		runtime: process.execPath,
		runtimeEnv: isStandalone ? { BUN_BE_BUN: "1" } : {},
		readyWithin: "90 seconds",
		sourceRevision: cleanSourceRevision(checkoutRoot),
	}),
})

export type AutomaticRollback = { readonly tag: string } | { readonly unavailable: string }

export interface CheckoutRequest {
	readonly operation: "deploy" | "destroy"
	readonly stage?: string
	readonly release?: string
	readonly edge?: boolean
	readonly rollback?: boolean
	/** A checkout to deploy into the managed stage instead of a release. */
	readonly fromCheckout?: string
}

interface CompletedDestroy {
	readonly dataRoot: string
	readonly finishedDestroy: Destroy
}

export type ResolveCheckout = (
	request: CheckoutRequest,
) => Effect.Effect<Checkout | CompletedDestroy, CliFailure, Scope.Scope | Path.Path>

export const CheckoutResolver = Context.Reference<ResolveCheckout>(
	"@checkfu/cli/CheckoutResolver",
	{
		defaultValue: () => () => Checkout,
	},
)

export const readDotEnvValue = (contents: string, name: string): Effect.Effect<string> =>
	Config.String(name)
		.parse(ConfigProvider.fromDotEnvContents(contents))
		.pipe(Effect.orElseSucceed(() => ""))

const readDotEnvSecret = (contents: string, name: string) =>
	Effect.filterOrFail(
		readDotEnvValue(contents, name),
		(value) => value === value.trim(),
		() =>
			configError(`${name} in .env has leading or trailing whitespace. Remove it and run again.`),
	)

const quoteDotEnvValue = (value: string): string | undefined => {
	if (/^[\w.\-/:+=@%,]+$/.test(value)) {
		return value
	}
	if (/[\r\n]/.test(value)) {
		return undefined
	}
	const quote = ["'", "`", '"'].find((candidate) => !value.includes(candidate))
	return quote === undefined || (quote === '"' && value.includes("\\"))
		? undefined
		: `${quote}${value}${quote}`
}

const trySetDotEnvValue = (
	contents: string,
	name: string,
	value: string,
): Effect.Effect<Option.Option<string>> =>
	Effect.gen(function* () {
		const quoted = quoteDotEnvValue(value)
		if (quoted === undefined) {
			return Option.none()
		}
		const line = `${name}=${quoted}`
		const existing = new RegExp(`^[ \\t]*(?:export[ \\t]+)?${name}[ \\t]*=.*$`, "m")
		const updated = existing.test(contents)
			? contents.replace(existing, () => line)
			: `${contents}${contents.length === 0 || contents.endsWith("\n") ? "" : "\n"}${line}\n`
		return (yield* readDotEnvValue(updated, name)) === value ? Option.some(updated) : Option.none()
	})

export const setDotEnvValue = (
	contents: string,
	name: string,
	value: string,
): Effect.Effect<string, CliFailure> =>
	trySetDotEnvValue(contents, name, value).pipe(
		Effect.flatMap(Effect.fromOption),
		Effect.mapError(() =>
			configError(
				`${name} contains characters that cannot be stored in .env. Use a value without quotes or line breaks.`,
			),
		),
	)

const StageName = Schema.String.check(Schema.isPattern(STAGE_PATTERN))
const isStageName = Schema.is(StageName)

const stageFlag = Flag.String("stage").pipe(
	Flag.withSchema(StageName),
	Flag.withMetavar("NAME"),
	Flag.withDescription(
		`Deployment stage. deploy remembers the last selected stage, or uses "${DEFAULT_STAGE}" the first time; destroy requires an explicit stage`,
	),
	Flag.optional,
)

const yesFlag = Flag.Boolean("yes").pipe(
	Flag.withAlias("y"),
	Flag.withDefault(false),
	Flag.withDescription("Skip the confirmation prompt"),
)

const DeploymentRecord = Schema.fromJsonString(
	Schema.Struct({
		stage: StageName,
		owner: Schema.optionalKey(Schema.String),
		profile: Schema.String,
		account_id: Schema.String,
		url: Schema.optional(Schema.String),
	}),
	{ space: "\t" },
)
type DeploymentRecord = typeof DeploymentRecord.Type

type DeploymentLocation = Pick<Checkout, "root" | "dataRoot"> | { readonly dataRoot: string }

const deploymentRecordPath = (checkout: DeploymentLocation, stage: string) =>
	Effect.map(Path.Path, (path) => {
		if ("root" in checkout) {
			return checkout.dataRoot === undefined
				? path.join(
						checkout.root,
						".checkfu",
						"deployments",
						`stage-${stagePathComponent(stage)}.json`,
					)
				: path.join(checkout.dataRoot, ".checkfu", "deployment.json")
		}
		return path.join(checkout.dataRoot, ".checkfu", "deployment.json")
	})

const selectedStagePath = (checkout: Checkout) =>
	Effect.map(Path.Path, (path) => path.join(checkout.root, ".checkfu", "stage"))

const readDeploymentRecord = (checkout: DeploymentLocation, stage: string) =>
	Effect.gen(function* () {
		const file = yield* deploymentRecordPath(checkout, stage)
		const contents = yield* readIfPresent(file)
		if (Option.isNone(contents)) {
			return Option.none()
		}
		const record = yield* Schema.decodeEffect(DeploymentRecord)(contents.value).pipe(
			Effect.mapError(() => configError(`${file} is not a valid deployment record.`)),
		)
		if (record.stage !== stage) {
			return yield* configError(`${file} records "${record.stage}", but "${stage}" was requested.`)
		}
		return Option.some(record)
	})

const lastSelectedStage = (checkout: Checkout) =>
	Effect.gen(function* () {
		if (checkout.dataRoot !== undefined) {
			return Option.fromUndefinedOr(checkout.stage)
		}
		const contents = yield* readIfPresent(yield* selectedStagePath(checkout))
		const stage = Option.match(contents, { onNone: () => "", onSome: (value) => value.trim() })
		if (!isStageName(stage)) {
			return Option.none()
		}
		const file = yield* deploymentRecordPath(checkout, stage)
		const fs = yield* FileSystem.FileSystem
		const exists = yield* fs
			.exists(file)
			.pipe(Effect.mapError((error) => configError(`Could not look for ${file}: ${error.message}`)))
		return exists ? Option.some(stage) : Option.none()
	})

const requireCheckout = (request: CheckoutRequest) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem
		const path = yield* Path.Path
		const checkout = yield* (yield* CheckoutResolver)(request)
		if ("finishedDestroy" in checkout) {
			return checkout
		}
		const hasStack = yield* fs
			.exists(path.join(checkout.root, "alchemy.run.ts"))
			.pipe(
				Effect.mapError((error) =>
					configError(`Could not look for the checkout at ${checkout.root}: ${error.message}`),
				),
			)
		if (!hasStack) {
			return yield* usageError(
				"This command deploys from a Checkfu source checkout. Clone https://github.com/checkfu/checkfu, run `bun install`, then `bun checkfu deploy`.",
			)
		}
		return checkout
	})

interface Target {
	readonly checkout: Checkout
	readonly profile: string
	readonly envFile: Option.Option<string>
	readonly image?: string
	readonly revision?: string
}

const inCheckout = (target: Target) => ({
	cwd: target.checkout.root,
	env: {
		...target.checkout.environment,
		...(target.revision === undefined ? {} : { [DEPLOY_SOURCE_REVISION]: target.revision }),
		...target.checkout.runtimeEnv,
		...(target.image === undefined ? {} : { [DEPLOY_SANDBOX_IMAGE]: target.image }),
		// The plan reads provider keys from this file alone, never from the deploying shell.
		...Option.match(target.envFile, {
			onNone: () => ({}),
			onSome: (envFile) => ({ [DEPLOY_ENV_FILE]: envFile }),
		}),
	},
	extendEnv: target.checkout.environment === undefined,
})

const runtimeFlags = (checkout: Checkout) =>
	checkout.managed ? ["--no-env-file", `--config=${checkout.root}/apps/cli/bunfig.toml`] : []

const run = (target: Target, args: ReadonlyArray<string>) =>
	Effect.gen(function* () {
		const path = yield* Path.Path
		const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
		const managedOperation =
			target.checkout.managed && (args[0] === "deploy" || args[0] === "destroy")
		const code = yield* spawner
			.exitCode(
				ChildProcess.make(
					target.checkout.runtime,
					[
						...runtimeFlags(target.checkout),
						managedOperation
							? path.join(target.checkout.root, "apps", "cli", "scripts", "Deployment.ts")
							: path.join(target.checkout.root, "node_modules", "alchemy", "bin", "cli.js"),
						...args,
						...Option.match(target.envFile, {
							onNone: () => [],
							onSome: (envFile) => ["--env-file", envFile],
						}),
						"--profile",
						target.profile,
						...(managedOperation ? ["--log-level", "warn"] : []),
					],
					{ ...inCheckout(target), stdin: "inherit", stdout: "inherit", stderr: "inherit" },
				),
			)
			.pipe(
				Effect.mapError(({ reason }) => {
					if (reason.module === "ChildProcess" && reason.method === "exitCode") {
						const cause = reason.cause
						return cause instanceof Error &&
							cause.message === "Process interrupted due to receipt of signal: 'SIGINT'"
							? interrupted("Deployment interrupted.")
							: failure(`Could not read the Alchemy process exit status: ${reason.message}`)
					}
					return configError(`Could not start Alchemy: ${reason.message}`)
				}),
			)
		return code === 0 ||
			code === INTERRUPTED_EXIT_CODE ||
			(managedOperation && code === USAGE_EXIT_CODE)
			? code
			: FAILURE_EXIT_CODE
	})

const deploymentFailure = (exitCode: number, message: string): CliFailure =>
	exitCode === INTERRUPTED_EXIT_CODE
		? interrupted(message)
		: exitCode === USAGE_EXIT_CODE
			? configError(message)
			: failure(message)

const ANSWER_PREFIX = "@checkfu "

const ask = <A>(
	target: Target,
	answers: Schema.Codec<A, unknown>,
	question: ReadonlyArray<string>,
): Effect.Effect<
	A | { readonly status: "error"; readonly message: string },
	never,
	ChildProcessSpawner.ChildProcessSpawner | Path.Path | Stdio.Stdio
> =>
	Effect.gen(function* () {
		const path = yield* Path.Path
		const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
		const [name = "", ...rest] = question
		const answer = yield* spawner
			.streamLines(
				ChildProcess.make(
					target.checkout.runtime,
					[
						...runtimeFlags(target.checkout),
						path.join(target.checkout.root, "apps", "cli", "scripts", "alchemy-query.ts"),
						name,
						target.profile,
						Option.getOrElse(target.envFile, () => ""),
						...rest,
					],
					{ ...inCheckout(target), stdin: "ignore", stderr: "ignore" },
				),
			)
			.pipe(
				Stream.tap((line) =>
					name !== "image" || !line.startsWith(SANDBOX_IMAGE_PROGRESS_PREFIX)
						? Effect.void
						: Option.match(
								decodeSandboxImageProgress(line.slice(SANDBOX_IMAGE_PROGRESS_PREFIX.length)),
								{
									onNone: () => Effect.void,
									onSome: (progress) => writeStderrLine(formatSandboxImageProgress(progress)),
								},
							),
				),
				Stream.filter((line) => line.startsWith(ANSWER_PREFIX)),
				Stream.runLast,
				Effect.mapError((error) => `the query could not be run (${error.message})`),
			)
		return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(answers))(
			Option.getOrUndefined(answer)?.slice(ANSWER_PREFIX.length),
		).pipe(
			Effect.mapError(() =>
				target.checkout.managed
					? "The deployment helper gave no usable answer; run checkfu deploy again to retry"
					: "Alchemy gave no usable answer; run `bun install` if this checkout is new",
			),
		)
	}).pipe(Effect.catch((error) => Effect.succeed({ status: "error" as const, message: error })))

const rawEnvValue = (name: string): Effect.Effect<string> =>
	Config.option(Config.String(name)).pipe(
		Effect.map(Option.getOrElse(() => "")),
		Effect.orElseSucceed(() => ""),
	)

const envValue = (name: string): Effect.Effect<string> =>
	Effect.map(rawEnvValue(name), (value) => value.trim())

const resolveTarget = (
	checkout: Checkout,
	envFile: string,
	record: Option.Option<DeploymentRecord>,
) =>
	Effect.gen(function* () {
		const dotenv = Option.getOrElse(yield* readIfPresent(envFile), () => "")
		const fromFile = yield* readDotEnvValue(dotenv, "ALCHEMY_PROFILE")
		const fromShell = yield* envValue("ALCHEMY_PROFILE")
		return {
			checkout,
			profile: fromFile || fromShell || Option.getOrUndefined(record)?.profile || "default",
			envFile: dotenv.length > 0 ? Option.some(envFile) : Option.none(),
			...(checkout.sandboxImage === undefined ? {} : { image: checkout.sandboxImage }),
		} satisfies Target
	})

const generateApiKey = Effect.map(
	Effect.flatMap(SecureRandom.SecureRandom, (random) => random.randomBytes(32)),
	(bytes) => `ck_${Hex.encode(bytes)}`,
)

const syncEnvEntry = (
	contents: string,
	name: string,
	options?: { readonly secret?: boolean; readonly preferEnvironment?: boolean },
): Effect.Effect<{ readonly contents: string; readonly value: string }, CliFailure, Stdio.Stdio> =>
	Effect.gen(function* () {
		let value = options?.secret
			? yield* readDotEnvSecret(contents, name)
			: (yield* readDotEnvValue(contents, name)).trim()
		if (options?.preferEnvironment) {
			const exported = yield* envValue(name)
			if (exported.length > 0 && exported !== value) {
				const next = yield* setDotEnvValue(contents, name, exported)
				yield* writeStderrLine(`Using ${name} from your environment.`)
				return { contents: next, value: exported }
			}
		}
		if (value.length === 0) {
			value = yield* envValue(name)
			if (value.length > 0) {
				const next = yield* setDotEnvValue(contents, name, value)
				yield* writeStderrLine(`Using ${name} from your environment.`)
				return { contents: next, value }
			}
		}
		return { contents, value }
	})

const encodeWorkerSecret = (value: string) => packEnvValue(Redacted.make(value))

const prepareEnvFile = (envFile: string, retry: string, managed = false) =>
	Effect.gen(function* () {
		const original = Option.getOrElse(yield* readIfPresent(envFile), () => "")
		let contents = original

		let apiKey = yield* readDotEnvSecret(contents, API_KEY_ENV)
		const exportedKey = yield* envValue(API_KEY_ENV)
		if (apiKey.length > 0 && exportedKey.length > 0 && apiKey !== exportedKey) {
			return yield* configError(
				`${API_KEY_ENV} in your shell differs from the one in .env. The .env value is what gets deployed, but later commands would send the shell value and be rejected. Unset ${API_KEY_ENV} or make the two match, then run again.`,
			)
		}
		if (apiKey.length === 0) {
			apiKey = exportedKey
			if (apiKey.length > 0) {
				yield* writeStderrLine(`Using ${API_KEY_ENV} from your environment.`)
			} else if (managed || (yield* (yield* Stdio.Stdio).stdinIsTerminal)) {
				apiKey = yield* generateApiKey
				yield* writeStderrLine("Generated an API key for your deployment.")
			} else {
				return yield* configError(
					`No ${API_KEY_ENV} found. Without a terminal a generated key would be lost and replaced on every run; export a persistent ${API_KEY_ENV} (for example from \`openssl rand -hex 32\`).`,
				)
			}
			contents = yield* setDotEnvValue(contents, API_KEY_ENV, apiKey)
		}

		let provider: ModelProvider | undefined
		for (const candidate of MODEL_PROVIDERS) {
			const synced = yield* syncEnvEntry(contents, candidate.env, {
				secret: true,
				preferEnvironment: managed,
			})
			contents = synced.contents
			if (synced.value.length > 0) {
				provider ??= candidate
			}
		}

		const gatewaySynced = yield* syncEnvEntry(contents, CLOUDFLARE_GATEWAY_ID_ENV, {
			preferEnvironment: managed,
		})
		contents = gatewaySynced.contents
		const cloudflareAiKeySynced = yield* syncEnvEntry(contents, CLOUDFLARE_AI_API_KEY_ENV, {
			secret: true,
			preferEnvironment: managed,
		})
		contents = cloudflareAiKeySynced.contents
		let accountIdValue = ""
		if (cloudflareAiKeySynced.value.length > 0) {
			const accountSynced = yield* syncEnvEntry(contents, CLOUDFLARE_ACCOUNT_ID_ENV, {
				preferEnvironment: managed,
			})
			contents = accountSynced.contents
			accountIdValue = accountSynced.value
		}
		const cloudflareEnv: Readonly<Record<string, string | undefined>> = Object.fromEntries([
			[CLOUDFLARE_GATEWAY_ID_ENV, gatewaySynced.value.length > 0 ? gatewaySynced.value : undefined],
			[
				CLOUDFLARE_AI_API_KEY_ENV,
				cloudflareAiKeySynced.value.length > 0 ? cloudflareAiKeySynced.value : undefined,
			],
			[CLOUDFLARE_ACCOUNT_ID_ENV, accountIdValue.length > 0 ? accountIdValue : undefined],
		])
		const gatewaySpec = findProvider("cloudflare-ai-gateway")
		const workersAiSpec = findProvider("cloudflare-workers-ai")
		const gatewayCheck =
			gatewaySpec === undefined
				? { ok: false as const, missing: [] as ReadonlyArray<string>, message: "" }
				: checkProviderCredentials(gatewaySpec, {
						env: cloudflareEnv,
						aiBinding: shouldBindCloudflareAiGateway(cloudflareEnv)
							? { fetch: globalThis.fetch }
							: null,
					})
		const workersAiCheck =
			workersAiSpec === undefined
				? { ok: false as const, missing: [] as ReadonlyArray<string>, message: "" }
				: checkProviderCredentials(workersAiSpec, { env: cloudflareEnv })
		if (gatewayCheck.ok) {
			provider ??= CLOUDFLARE_AI_GATEWAY_PROVIDER
		} else if (workersAiCheck.ok) {
			provider ??= CLOUDFLARE_WORKERS_AI_PROVIDER
		}

		const customManifestFromFile = yield* readDotEnvValue(original, CUSTOM_PROVIDERS_ENV)
		let customManifestRaw = customManifestFromFile.trim()
		let customManifestFromShell = false
		if (customManifestRaw.length === 0 || managed) {
			const exportedManifest = (yield* envValue(CUSTOM_PROVIDERS_ENV)).trim()
			if (exportedManifest.length > 0) {
				customManifestRaw = exportedManifest
				customManifestFromShell = true
			}
		}
		const customCredentialFailures: Array<string> = []
		if (customManifestRaw.length > 0) {
			const customProviders: ReadonlyArray<ProviderSpec> = yield* Effect.try({
				try: () =>
					parseCustomProvidersManifest(customManifestRaw, {
						allowLoopbackHttp: false,
					}),
				catch: (error) =>
					configError(
						error instanceof Error
							? error.message
							: `Invalid ${CUSTOM_PROVIDERS_ENV} configuration.`,
					),
			})
			let deployedManifest = customManifestFromFile
			if (customManifestFromShell) {
				deployedManifest = yield* Effect.try({
					try: () =>
						// Escape `'` (and Unicode line separators) as standard JSON `\uXXXX`
						// escapes so single-quoted `.env` storage always succeeds even when
						// manifest strings contain both apostrophes and backticks.
						JSON.stringify(JSON.parse(customManifestRaw))
							.replaceAll("'", String.raw`\u0027`)
							.replaceAll("\u2028", String.raw`\u2028`)
							.replaceAll("\u2029", String.raw`\u2029`),
					catch: (error) =>
						configError(
							error instanceof Error
								? error.message
								: `Invalid ${CUSTOM_PROVIDERS_ENV} configuration.`,
						),
				})
			}
			yield* Effect.try({
				try: () => {
					assertCloudflareWorkerEnvByteLimit(
						CUSTOM_PROVIDERS_ENV,
						encodeWorkerSecret(deployedManifest),
						{ alreadyEncoded: true },
					)
					if (customProviders.length > 0) {
						assertCloudflareWorkerEnvByteLimit(
							CUSTOM_PROVIDER_CATALOG_ENV,
							serializeCustomProviderCatalog(customProviders),
						)
					}
				},
				catch: (error) =>
					configError(
						error instanceof Error
							? error.message
							: `${CUSTOM_PROVIDERS_ENV} exceeds Cloudflare Workers' environment variable size limit.`,
					),
			})
			if (customManifestFromShell) {
				contents = yield* setDotEnvValue(contents, CUSTOM_PROVIDERS_ENV, deployedManifest)
				yield* writeStderrLine(`Using ${CUSTOM_PROVIDERS_ENV} from your environment.`)
			}
			const customSecretEntries: Array<readonly [string, string | undefined]> = []
			const customSecretsFromShell: Array<readonly [string, string]> = []
			for (const secretEnv of providerRequiredSecretEnvs(customProviders)) {
				let value = yield* readDotEnvSecret(original, secretEnv)
				let fromShell = false
				if (value.length === 0 || managed) {
					const exported = yield* rawEnvValue(secretEnv)
					if (exported.length > 0) {
						value = exported
						fromShell = true
					}
				}
				customSecretEntries.push([secretEnv, value.length > 0 ? value : undefined])
				if (fromShell) {
					customSecretsFromShell.push([secretEnv, value])
				}
			}
			const customEnv = Object.fromEntries(customSecretEntries)
			const credentialCheck = validateCustomProviderCredentials(
				customProviders,
				customEnv,
				encodeWorkerSecret,
			)
			if (credentialCheck.invalidCredentialErrors.length > 0) {
				return yield* configError(
					`${credentialCheck.invalidCredentialErrors.join(" ")} Nothing was deployed.`,
				)
			}
			if (credentialCheck.missingCredentialErrors.length > 0) {
				customCredentialFailures.push(...credentialCheck.missingCredentialErrors)
			} else {
				for (const [secretEnv, secretValue] of customSecretsFromShell) {
					const updated = yield* trySetDotEnvValue(contents, secretEnv, secretValue)
					if (Option.isSome(updated)) {
						contents = updated.value
						yield* writeStderrLine(`Using ${secretEnv} from your environment.`)
					} else {
						yield* writeStderrLine(
							`Using ${secretEnv} from your environment (not saved to .env because .env quoting cannot represent it losslessly; keep it exported on future deploys).`,
						)
					}
				}
				for (const custom of customProviders) {
					provider ??= {
						id: custom.id,
						name: custom.name,
						env:
							custom.auth.kind === "bearer" || custom.auth.kind === "api_key_header"
								? custom.auth.env
								: CUSTOM_PROVIDERS_ENV,
						...(custom.defaultModel === undefined ? {} : { model: custom.defaultModel }),
					}
				}
			}
		}

		if (customCredentialFailures.length > 0) {
			return yield* configError(
				`${customCredentialFailures.join(" ")} Export the missing variable(s) or add them to .env and run \`${retry}\` again.`,
			)
		}

		if (provider === undefined) {
			if (gatewaySynced.value.length > 0 && cloudflareAiKeySynced.value.length > 0) {
				return yield* configError(
					`${CLOUDFLARE_GATEWAY_ID_ENV} and ${CLOUDFLARE_AI_API_KEY_ENV} are set without ${CLOUDFLARE_ACCOUNT_ID_ENV}, so neither HTTPS AI Gateway auth nor the native Worker AI binding can be used. Set ${CLOUDFLARE_ACCOUNT_ID_ENV} for HTTPS auth, or unset ${CLOUDFLARE_AI_API_KEY_ENV} to use the native Worker AI binding on deploy.`,
				)
			}
			if (cloudflareAiKeySynced.value.length > 0) {
				return yield* configError(
					`${CLOUDFLARE_AI_API_KEY_ENV} is set without ${CLOUDFLARE_ACCOUNT_ID_ENV}. Set ${CLOUDFLARE_ACCOUNT_ID_ENV} to use Cloudflare Workers AI (or also set ${CLOUDFLARE_GATEWAY_ID_ENV} for AI Gateway).`,
				)
			}
		}

		if (!isSendableApiKey(apiKey)) {
			return yield* configError(
				`${API_KEY_ENV} cannot be sent in an HTTP header: it must be printable ASCII with no spaces or line breaks. Nothing was deployed.`,
			)
		}
		if (apiKey.length < MIN_API_KEY_LENGTH) {
			return yield* configError(
				`${API_KEY_ENV} needs at least ${MIN_API_KEY_LENGTH} characters, because it opens every workspace. Set a longer one, for example from \`openssl rand -hex 32\`. Nothing was deployed.`,
			)
		}
		yield* contents === original ? restrictToOwner(envFile) : writePrivate(envFile, contents)
		return { apiKey, provider }
	})

const AnswerError = Schema.Struct({ status: Schema.Literal("error"), message: Schema.String })

const AccountAnswer = Schema.Union([
	Schema.Struct({ status: Schema.Literal("connected"), account_id: Schema.String }),
	Schema.Struct({ status: Schema.Literal("not-configured"), message: Schema.String }),
	AnswerError,
])

const OutputAnswer = Schema.Union([
	Schema.Struct({
		status: Schema.Literal("found"),
		value: Schema.Struct({
			api: Schema.String,
			mcp: Schema.optionalKey(Schema.String),
			app: Schema.optionalKey(Schema.String),
		}),
	}),
	Schema.Struct({ status: Schema.Literal("missing") }),
	AnswerError,
])

const ImageAnswer = Schema.Union([
	Schema.Struct({
		status: Schema.Literal("found"),
		image: SandboxImage,
	}),
	AnswerError,
])

const requireAccount = (target: Target, signIn: Option.Option<{ readonly retry: string }>) =>
	Effect.gen(function* () {
		let answer = yield* ask(target, AccountAnswer, ["account"])
		if (
			answer.status === "not-configured" &&
			Option.isSome(signIn) &&
			(yield* (yield* Stdio.Stdio).stdinIsTerminal)
		) {
			yield* writeStderrLine(
				[
					"Checkfu deploys into your own Cloudflare account. Sign in first:",
					"",
					"  1. Choose OAuth and keep All Scopes.",
					'  2. In the browser, switch on "Account API Token Provisioning" before you approve.',
					"",
				].join("\n"),
			)
			const exitCode = yield* run(target, ["profile", "edit", "--add", "Cloudflare"])
			answer = yield* ask(target, AccountAnswer, ["account"])
			if (exitCode !== 0 || answer.status === "not-configured") {
				return yield* deploymentFailure(
					exitCode,
					`Cloudflare sign-in did not finish. Run \`${signIn.value.retry}\` again to retry.`,
				)
			}
		}
		switch (answer.status) {
			case "connected":
				return answer.account_id
			case "not-configured": {
				const command = Option.isSome(signIn) ? signIn.value.retry : `${COMMAND} deploy`
				return yield* configError(
					`${answer.message} Sign in by running \`${command}\` in a terminal, or export CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID.`,
				)
			}
			case "error":
				return yield* configError(
					`Could not determine which Cloudflare account is in use: ${answer.message.replace(/\.+$/, "")}. Nothing was changed.`,
				)
		}
	})

const requireRecordedAccount = (
	record: Option.Option<DeploymentRecord>,
	stage: string,
	accountId: string,
) =>
	Option.isSome(record) && record.value.stage === stage && record.value.account_id !== accountId
		? usageError(
				`This CLI recorded "${stage}" in Cloudflare account ${record.value.account_id}, but the credentials in use act on account ${accountId}. Nothing was changed. Check ALCHEMY_PROFILE and your Cloudflare credentials.`,
			)
		: Effect.void

const writeDeploymentRecord = (checkout: Checkout, record: DeploymentRecord) =>
	Effect.gen(function* () {
		const contents = yield* Schema.encodeEffect(DeploymentRecord)(record).pipe(Effect.orDie)
		yield* writePrivate(yield* deploymentRecordPath(checkout, record.stage), `${contents}\n`)
	})

const readDeployedUrl = (target: Target, stage: string, retry: string) =>
	Effect.gen(function* () {
		const answer = yield* ask(target, OutputAnswer, ["output", `${STACK_NAME}/${stage}/output`])
		switch (answer.status) {
			case "found":
				return {
					url: yield* normalizeApiUrl(answer.value.api),
					mcp: answer.value.mcp,
					app: answer.value.app,
				}
			case "missing":
				return yield* configError(
					`Alchemy deployed "${stage}" but recorded no API URL for it. Run \`${retry}\` again.`,
				)
			case "error":
				return yield* configError(
					`"${stage}" is deployed, but its URL could not be read: ${answer.message.replace(/\.+$/, "")}. Run \`${retry}\` again to finish connecting.`,
				)
		}
	})

const VERIFY_ONLY_MISSING_WORKER_ATTEMPTS = 3

const waitUntilReady = (
	url: string,
	apiKey: string,
	within: Duration.Input,
	retry: string | undefined,
	options: {
		readonly stage: string
		readonly revision?: string | undefined
		readonly verifyOnly?: boolean | undefined
	},
) =>
	Effect.gen(function* () {
		const lastFailure = yield* Ref.make<CliFailure | undefined>(undefined)
		let missingWorkerAttempts = 0
		const missingWorkerError = (recordedOnly: boolean) =>
			httpFailure(
				404,
				`${
					recordedOnly
						? `The recorded deployment for "${options.stage}" at ${url} no longer exists in Cloudflare (error code: 1042).`
						: `The deployment for "${options.stage}" at ${url} did not come up (Cloudflare error 1042 — Worker not found).`
				} First check that the Cloudflare account and the stage are the ones that hold it, then run the deploy again. To start over without touching this stage's data, deploy a new stage with \`${COMMAND} deploy --stage <name>\`. Only to give this stage up, run \`${COMMAND} destroy --stage ${options.stage}\`: it removes what is left of the deployment and deletes its data for good.`,
			)
		yield* verifyApiKey(url, apiKey, options.revision).pipe(
			Effect.tapError((error) =>
				Ref.set(lastFailure, error).pipe(
					Effect.tap(() =>
						Effect.sync(() => {
							missingWorkerAttempts = isMissingWorkerFailure(error) ? missingWorkerAttempts + 1 : 0
						}),
					),
				),
			),
			Effect.retry({
				schedule: Schedule.spaced("2 seconds"),
				while: () =>
					!options.verifyOnly || missingWorkerAttempts < VERIFY_ONLY_MISSING_WORKER_ATTEMPTS,
			}),
			Effect.mapError((error) =>
				options.verifyOnly && isMissingWorkerFailure(error) ? missingWorkerError(true) : error,
			),
			Effect.timeoutOrElse({
				duration: within,
				orElse: () =>
					Effect.flatMap(Ref.get(lastFailure), (last) => {
						if (last !== undefined && isMissingWorkerFailure(last)) {
							return Effect.fail(missingWorkerError(Boolean(options.verifyOnly)))
						}
						const reason = last?.message ?? "it did not answer"
						return Effect.fail(
							networkFailure(
								`The deployment did not accept its API key within ${Duration.format(Duration.fromInputUnsafe(within))}: ${reason.replace(/\.+$/, "")}.${retry === undefined ? "" : ` It is deployed; run \`${retry}\` again to re-check.`}`,
							),
						)
					}),
			}),
		)
	})

const SAFE_UNQUOTED_SHELL_ARG = /^[A-Za-z0-9._/@:+][A-Za-z0-9._/@:+-]*$/

const formatShellArg = (value: string): string =>
	SAFE_UNQUOTED_SHELL_ARG.test(value) ? value : `'${value.replaceAll("'", String.raw`'\''`)}'`

const deployFlags = {
	stage: stageFlag,
	yes: yesFlag,
	release: Flag.String("release").pipe(
		Flag.withSchema(Schema.String.check(Schema.isPattern(RELEASE_TAG))),
		Flag.withMetavar("TAG"),
		Flag.withDescription(
			"Deploy a qualified release by tag. Defaults to the latest qualified release.",
		),
		Flag.optional,
	),
	edge: Flag.Boolean("edge").pipe(
		Flag.withDefault(false),
		Flag.withDescription(
			"Deploy the current commit on main to a separate development stage. Needs --stage <name>.",
		),
	),
	rollback: Flag.Boolean("rollback").pipe(
		Flag.withDefault(false),
		Flag.withDescription(
			"Run a verified rollback to the qualified release selected with --release TAG.",
		),
	),
	fromCheckout: Flag.String("from-checkout").pipe(
		Flag.withMetavar("DIR"),
		Flag.withDescription(
			"Deploy this Checkfu checkout into the stage instead of a release. The stage's journal records its revision and marks it patched.",
		),
		Flag.optional,
	),
	autoRollback: Flag.Boolean("auto-rollback").pipe(
		Flag.withDefault(true),
		Flag.withDescription(
			"If the new release supports rollback, restore the previous verified server code on readiness failure. Stored data is unchanged. Use --no-auto-rollback to leave it in place.",
		),
	),
}

interface DeployInput {
	readonly stage: Option.Option<string>
	readonly yes: boolean
	readonly release: Option.Option<string>
	readonly edge: boolean
	readonly rollback: boolean
	readonly fromCheckout: Option.Option<string>
	readonly autoRollback: boolean
}

const deploy = (input: DeployInput) =>
	Effect.gen(function* () {
		if (
			(input.edge && Option.isSome(input.release)) ||
			(input.rollback && Option.isNone(input.release))
		) {
			return yield* usageError("Use --release <tag> with --rollback, and --edge without --release.")
		}
		if (
			Option.isSome(input.fromCheckout) &&
			(input.edge || input.rollback || Option.isSome(input.release))
		) {
			return yield* usageError("Use --from-checkout on its own, without a release.")
		}
		const path = yield* Path.Path
		const fromCheckout = Option.map(input.fromCheckout, (dir) => path.resolve(dir))
		const retry = `${COMMAND} deploy${Option.isSome(input.stage) ? ` --stage ${input.stage.value}` : ""}${Option.isSome(input.release) ? ` --release ${input.release.value}` : ""}${input.edge ? " --edge" : ""}${input.rollback ? " --rollback" : ""}${Option.isSome(fromCheckout) ? ` --from-checkout ${formatShellArg(fromCheckout.value)}` : ""}`
		const stdio = yield* Stdio.Stdio
		if (!input.yes && !(yield* stdio.stdinIsTerminal)) {
			return yield* usageError(`Run ${retry} --yes to approve a non-interactive deploy.`)
		}
		const checkout = yield* requireCheckout({
			operation: "deploy",
			...Option.match(input.stage, { onNone: () => ({}), onSome: (stage) => ({ stage }) }),
			...Option.match(input.release, { onNone: () => ({}), onSome: (release) => ({ release }) }),
			...(input.edge ? { edge: true } : {}),
			...(input.rollback ? { rollback: true } : {}),
			...Option.match(fromCheckout, {
				onNone: () => ({}),
				onSome: (dir) => ({ fromCheckout: dir }),
			}),
		})
		if ("finishedDestroy" in checkout) {
			return yield* configError(
				`Finish the previous destroy with \`${COMMAND} destroy --stage ${checkout.finishedDestroy.stage}\` first.`,
			)
		}
		if (
			!checkout.managed &&
			(input.edge || Option.isSome(input.release) || Option.isSome(fromCheckout))
		) {
			return yield* usageError(
				"Release selection is available in the installed Checkfu CLI. A source checkout uses its checked-out revision.",
			)
		}
		const envFile = path.join(checkout.dataRoot ?? checkout.root, ".env")
		const selected = Option.isSome(input.stage) ? input.stage : yield* lastSelectedStage(checkout)
		const stage = Option.getOrElse(selected, () => checkout.stage ?? DEFAULT_STAGE)
		const record = yield* readDeploymentRecord(checkout, stage)
		const checked = yield* resolveTarget(checkout, envFile, record)
		const accountId = yield* requireAccount(checked, Option.some({ retry }))
		yield* requireRecordedAccount(record, stage, accountId)
		const { apiKey, provider } = yield* prepareEnvFile(envFile, retry, checkout.managed)
		const revision =
			checkout.managed || checkout.sourceRevision === undefined
				? undefined
				: yield* checkout.sourceRevision
		let target: Target = {
			...checked,
			envFile: Option.some(envFile),
			...(revision === undefined ? {} : { revision }),
		}
		// Record ownership before the first mutation: failed/partial deploys must be destroyable.
		const attempt = {
			stage,
			...(checkout.managed
				? {
						owner:
							Option.getOrUndefined(record)?.owner ??
							Hex.encode(yield* (yield* SecureRandom.SecureRandom).randomBytes(16)),
					}
				: {}),
			profile: target.profile,
			account_id: accountId,
			...(Option.isSome(record) && record.value.stage === stage && record.value.url !== undefined
				? { url: record.value.url }
				: {}),
		}
		yield* writeDeploymentRecord(checkout, attempt)
		if (checkout.selectStage !== undefined) {
			yield* checkout.selectStage()
		}
		if (checkout.dataRoot === undefined) {
			yield* writePrivate(yield* selectedStagePath(checkout), `${stage}\n`)
		}
		if (!checkout.managed && target.image === undefined) {
			yield* writeStderrLine("Looking for a published sandbox image that matches this checkout…")
			const image = yield* ask(target, ImageAnswer, ["image"])
			if (image.status === "found") {
				target = { ...target, image: image.image }
			} else {
				yield* writeStderrLine(
					`Building the sandbox image locally instead: ${image.message.replace(/\.+$/, "")}.`,
				)
			}
		}
		const recordedImage = target.image
		if (checkout.managed && recordedImage !== undefined && !checkout.verifyOnly) {
			// An apply resumed with a recorded image still needs that image in the account's registry.
			yield* writeStderrLine("Checking the agent sandbox in your Cloudflare account…")
			const digest = /@(sha256:[a-f0-9]{64})$/u.exec(recordedImage)?.[1]
			const image =
				digest === undefined
					? ({ status: "error", message: "it names no image digest" } as const)
					: yield* ask(target, ImageAnswer, ["image", digest])
			if (image.status === "error" || image.image !== recordedImage) {
				return yield* configError(
					`The sandbox image ${recordedImage} isn't in your Cloudflare account's registry and could not be copied there${image.status === "error" ? `: ${image.message.replace(/\.+$/, "")}` : ""}. Nothing was deployed, so the stage keeps the image it runs now.`,
				)
			}
		}
		if (checkout.managed && recordedImage === undefined) {
			yield* writeStderrLine("Preparing the agent sandbox in your Cloudflare account…")
			const release = checkout.release
			const image = yield* ask(
				target,
				ImageAnswer,
				release === undefined ? ["image"] : ["image", release.workspace_image],
			)
			if (image.status === "error") {
				return yield* configError(`Could not prepare the sandbox: ${image.message}`)
			}
			if (release !== undefined && !matchesReleaseImages(release, image.image)) {
				return yield* configError("Sandbox image does not match the selected qualified release.")
			}
			target = {
				...target,
				image: image.image,
			}
		}

		if (!checkout.verifyOnly) {
			const exitCode = yield* run(target, [
				"deploy",
				"--stage",
				stage,
				...(input.yes ? ["--yes"] : []),
			])
			if (exitCode !== 0) {
				return yield* deploymentFailure(
					exitCode,
					`Deploy did not finish. Run \`${retry}\` again when you are ready.`,
				)
			}
		}

		const { url, mcp, app } = yield* readDeployedUrl(target, stage, retry)
		yield* writeDeploymentRecord(checkout, { ...attempt, url })
		yield* writeStderrLine(`Waiting for ${url} to come up…`)
		const rollbackTo = input.autoRollback ? checkout.rollbackTo : undefined
		const ready = yield* waitUntilReady(
			url,
			apiKey,
			checkout.readyWithin,
			rollbackTo !== undefined && "tag" in rollbackTo ? undefined : retry,
			{ stage, revision: checkout.release?.revision, verifyOnly: checkout.verifyOnly },
		).pipe(
			Effect.mapError((error) =>
				rollbackTo !== undefined && "unavailable" in rollbackTo
					? new CliFailure({
							message: `${error.message} Not rolled back: ${rollbackTo.unavailable}.`,
							exitCode: error.exitCode,
						})
					: error,
			),
			Effect.result,
		)
		if (Result.isFailure(ready)) {
			if (rollbackTo !== undefined && "tag" in rollbackTo) {
				return { stage, failure: ready.failure, tag: rollbackTo.tag }
			}
			return yield* ready.failure
		}
		const file = yield* writeSavedConnection({ url, api_key: apiKey })
		if (checkout.confirmReady !== undefined) {
			yield* checkout.confirmReady()
		}

		const starterModel =
			provider?.model !== undefined
				? formatShellArg(provider.model)
				: provider?.id === undefined
					? "<model-id>"
					: `${provider.id}/<model-id>`
		const exported = yield* explicitBaseUrl(Option.none())
		const elsewhere =
			Option.isSome(exported) &&
			!Option.contains(yield* Effect.option(normalizeApiUrl(exported.value)), url)
		yield* writeStderrLine(
			[
				"",
				`Checkfu is live at ${url}`,
				"",
				`  API key    saved to ${file}`,
				`  API docs   ${url}/openapi.json`,
				...(app === undefined ? [] : [`  Dashboard  ${app.replace(/\/+$/, "")}`]),
				...(mcp === undefined ? [] : [`  MCP        ${mcp.replace(/\/+$/, "")}/mcp`]),
				"",
				...(provider === undefined
					? [
							"Add a model provider credential under Models in the dashboard, then select it on an agent.",
							"",
						]
					: [
							"Next, create an agent and a session, then connect to it:",
							"",
							`  ${COMMAND} agents create --name Assistant --model ${starterModel}`,
							`  ${COMMAND} sessions create --agent <agent-id>`,
							`  ${COMMAND} sessions connect <session-id>`,
							"",
						]),
				...(elsewhere
					? [
							`This shell exports a different Checkfu URL. Unset it, or add \`--base-url ${url}\` after \`${COMMAND}\`.`,
							"",
						]
					: []),
			].join("\n"),
		)
		return undefined
	}).pipe(Effect.scoped)

export const deployCommand = Command.make("deploy", deployFlags, (input) =>
	Effect.gen(function* () {
		const unready = yield* deploy(input)
		if (unready === undefined) {
			return
		}
		const reason = unready.failure.message.replace(/\.+$/, "")
		yield* writeStderrLine(`${reason}. Rolling back "${unready.stage}" to ${unready.tag}…`)
		const rolledBack = yield* deploy({
			...input,
			stage: Option.some(unready.stage),
			release: Option.some(unready.tag),
			edge: false,
			rollback: true,
			fromCheckout: Option.none(),
		}).pipe(Effect.result)
		return yield* Result.isSuccess(rolledBack)
			? failure(
					`The deploy to "${unready.stage}" never became ready, so it was rolled back to ${unready.tag}. ${reason}.`,
				)
			: new CliFailure({
					message: `The deploy to "${unready.stage}" never became ready, and rolling it back to ${unready.tag} failed: ${rolledBack.failure.message}`,
					exitCode: rolledBack.failure.exitCode,
				})
	}),
).pipe(
	Command.withDescription("Deploy Checkfu to your Cloudflare account and connect this CLI to it"),
)

const destroyJournal = <A>(operation: () => Promise<A>) =>
	Effect.tryPromise({
		try: operation,
		catch: (error) => configError(`Could not access the destroy receipt: ${String(error)}`),
	}).pipe(Effect.uninterruptible)

const connectionDigest = (saved: SavedConnection): string =>
	createHash("sha256")
		.update(JSON.stringify([saved.url, saved.api_key]))
		.digest("hex")

const completeDestroy = ({ dataRoot, finishedDestroy }: CompletedDestroy, stage: string) =>
	Effect.gen(function* () {
		if (finishedDestroy.phase !== "confirmed" || finishedDestroy.stage !== stage) {
			return yield* configError(`There is no matching successful destroy for "${stage}".`)
		}
		const current = yield* readDeploymentRecord({ dataRoot }, stage)
		if (Option.isSome(current) && current.value.owner !== finishedDestroy.owner) {
			return yield* configError(
				`The ownership record for "${stage}" changed after destroy. Its settings were kept.`,
			)
		}
		if (finishedDestroy.connection !== undefined) {
			yield* removeSavedConnectionIf(
				(saved) => finishedDestroy.connection === connectionDigest(saved),
			)
		}
		yield* removeIfPresent(yield* deploymentRecordPath({ dataRoot }, stage))
		yield* destroyJournal(() => clearRevisions(dataRoot))
	}).pipe(Effect.uninterruptible)

/** The end of a destroy: the stage's keys stay on this computer, because a new deploy of the stage uses them again. */
const reportDestroyed = (message: string, dataRoot: string) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem
		const envFile = (yield* Path.Path).join(dataRoot, ".env")
		const kept = yield* fs.exists(envFile).pipe(Effect.orElseSucceed(() => false))
		yield* writeStderrLine(
			kept
				? `${message} ${envFile} stays on this computer. It holds the root key and the provider keys of the stage. Delete it if the stage will not come back.`
				: message,
		)
	})

export const destroyCommand = Command.make("destroy", { stage: stageFlag, yes: yesFlag }, (input) =>
	Effect.gen(function* () {
		const path = yield* Path.Path
		const checkout = yield* requireCheckout({
			operation: "destroy",
			...Option.match(input.stage, { onNone: () => ({}), onSome: (stage) => ({ stage }) }),
		})
		if ("finishedDestroy" in checkout) {
			const stage = checkout.finishedDestroy.stage
			if (!Option.contains(input.stage, stage)) {
				return yield* configError("Select the stage whose destroy cleanup you want to finish.")
			}
			yield* completeDestroy(checkout, stage)
			return yield* reportDestroyed(
				`Finished local cleanup for the previously removed "${stage}" deployment.`,
				checkout.dataRoot,
			)
		}
		if (Option.isNone(input.stage)) {
			const last = yield* lastSelectedStage(checkout)
			return yield* usageError(
				`Name the stage to delete: \`${COMMAND} destroy --stage <name>\`.${Option.isNone(last) ? "" : ` This CLI last deployed "${last.value}".`}`,
			)
		}
		const stage = input.stage.value
		const record = Option.getOrUndefined(yield* readDeploymentRecord(checkout, stage))
		if (record === undefined) {
			const last = yield* lastSelectedStage(checkout)
			return yield* usageError(
				`This CLI has no record of deploying "${stage}"${Option.isNone(last) ? "" : ` (it last deployed "${last.value}")`}. Nothing was deleted. Use the configuration directory that originally deployed this stage.`,
			)
		}
		const stdio = yield* Stdio.Stdio
		if (!input.yes && !(yield* stdio.stdinIsTerminal)) {
			return yield* usageError(
				`Run ${COMMAND} destroy --stage ${stage} --yes to approve a non-interactive destroy.`,
			)
		}
		const target = yield* resolveTarget(
			checkout,
			path.join(checkout.dataRoot ?? checkout.root, ".env"),
			Option.some(record),
		)
		const accountId = yield* requireAccount(target, Option.none())
		yield* requireRecordedAccount(Option.some(record), stage, accountId)
		yield* writeStderrLine(
			`Destroy removes the "${stage}" deployment${record.url === undefined ? "" : ` at ${record.url}`} from Cloudflare account ${accountId} and deletes all of its data for good.`,
		)
		const dataRoot = checkout.managed ? checkout.dataRoot : undefined
		if (dataRoot !== undefined) {
			const owner = record.owner
			if (owner === undefined) {
				const file = yield* deploymentRecordPath(checkout, stage)
				return yield* configError(`${file} is not a valid deployment record.`)
			}
			const saved = yield* readSavedConnection
			yield* destroyJournal(() =>
				prepareDestroy(dataRoot, {
					stage,
					owner,
					...(Option.isSome(saved) && saved.value.url === record.url
						? { connection: connectionDigest(saved.value) }
						: {}),
				}),
			)
		}

		const exitCode = yield* run(target, [
			"destroy",
			"--stage",
			stage,
			...(input.yes ? ["--yes"] : []),
		])
		if (exitCode !== 0) {
			return yield* deploymentFailure(
				exitCode,
				`Destroy did not finish, so part of the "${stage}" deployment may remain. Run \`${COMMAND} destroy --stage ${stage}\` again to remove the rest.`,
			)
		}
		if (dataRoot !== undefined) {
			const { destroy } = yield* destroyJournal(() => readRevisions(dataRoot, stage))
			if (destroy === undefined || destroy.owner !== record.owner) {
				return yield* configError(`There is no matching successful destroy for "${stage}".`)
			}
			yield* completeDestroy({ dataRoot, finishedDestroy: destroy }, stage)
			return yield* reportDestroyed(
				`Removed the "${stage}" deployment and all of its data.`,
				dataRoot,
			)
		}
		yield* writeStderrLine(`Removed the "${stage}" deployment and all of its data.`)
		yield* removeIfPresent(yield* deploymentRecordPath(checkout, stage))
		yield* removeSavedConnectionIf((saved) => saved.url === record.url)
	}).pipe(Effect.scoped),
).pipe(
	Command.withDescription(
		"Delete a recorded deployment and all of its data from your Cloudflare account",
	),
)
