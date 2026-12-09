import { argv, stdout } from "node:process"
import * as Cloudflare from "@alchemy.run/cloudflare"
import type { CloudflareResolvedCredentials } from "@alchemy.run/cloudflare/Auth/AuthConfig"
import * as Alchemist from "alchemy/Alchemist"
import { configServices } from "alchemy/Alchemist/Operations"
import { SuppressMissingProviderConfig } from "alchemy/Auth/Profile"
import { AuthProvidersLive } from "alchemy/Auth/Registry"
import { resolveProviderConfig } from "alchemy/Auth/Resolve"
import * as State from "alchemy/State"
import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import * as Containers from "@distilled.cloud/cloudflare/containers"
import { unifiedSandboxImageTag } from "./Image.ts"
import { copySandboxImage } from "./Registry.ts"
import type { SandboxImage } from "../src/Deployment/SandboxImageProgress.ts"
import { SANDBOX_IMAGE_PROGRESS_PREFIX } from "../src/Deployment/SandboxImageProgress.ts"
import { configError } from "../src/Errors.ts"

export const ANSWER_PREFIX = "@checkfu "

const [question = "", profile = "default", envFile = "", statePath = "", nativeDigest] =
	argv.slice(2)
const target = { profile, ...(envFile === "" ? {} : { envFile }) }

const account = Effect.gen(function* () {
	const provider = yield* resolveProviderConfig<{ method: string }, CloudflareResolvedCredentials>(
		"Cloudflare",
	)
	const credentials = yield* provider.resolve
	return { status: "connected" as const, account_id: credentials.accountId }
}).pipe(
	Effect.catchTag("MissingProviderConfig", (error) =>
		Effect.succeed({ status: "not-configured" as const, message: error.message }),
	),
	Effect.provideService(SuppressMissingProviderConfig, true),
	Effect.provide(Cloudflare.CloudflareApiLive().pipe(Layer.provideMerge(AuthProvidersLive))),
)

const output = Effect.gen(function* () {
	const store = yield* Alchemist.State.store({ type: "configured", ...target })
	const entries = yield* State.readState({ path: statePath }).pipe(
		Effect.provideService(State.State, Effect.succeed(store)),
	)
	const value = entries[0]?.value ?? null
	return value === null ? { status: "missing" as const } : { status: "found" as const, value }
})

const image = Effect.gen(function* () {
	const { accountId } = yield* yield* Cloudflare.CloudflareEnvironment
	const credentials = yield* Containers.createContainerRegistryCredentials({
		accountId,
		domain: "registry.cloudflare.com",
		permissions: ["pull", "push"],
		expirationMinutes: 60,
	})
	const images = yield* Effect.tryPromise({
		try: async (signal) => {
			const password =
				typeof credentials.password === "string"
					? credentials.password
					: Redacted.value(credentials.password)
			const target = {
				origin: "https://registry.cloudflare.com",
				repository: `${accountId}/checkfu-sandbox`,
				authorization: `Basic ${Buffer.from(`${credentials.username}:${password}`).toString("base64")}`,
			}
			const copy = (image: SandboxImage, tag: string) =>
				copySandboxImage(tag, target, fetch, signal, (progress) => {
					stdout.write(
						`\n${SANDBOX_IMAGE_PROGRESS_PREFIX}${JSON.stringify({ image, ...progress })}\n`,
					)
				})
			const workspaceRef = statePath || (await unifiedSandboxImageTag())
			const image = await copy("workspace", workspaceRef)
			const nativeImage =
				nativeDigest !== undefined && nativeDigest !== "" && nativeDigest !== workspaceRef
					? await copy("native", nativeDigest)
					: image
			return { image, nativeImage }
		},
		catch: (error) => configError(error instanceof Error ? error.message : String(error)),
	})
	return { status: "found" as const, ...images }
}).pipe(Effect.provide(Cloudflare.CloudflareApiLive().pipe(Layer.provideMerge(AuthProvidersLive))))

const answer = Effect.gen(function* () {
	const config = yield* configServices(target)
	if (question === "account") {
		return yield* Effect.provide(account, config)
	}
	if (question === "image") {
		return yield* Effect.provide(image, config)
	}
	return yield* Effect.provide(output, config)
}).pipe(
	Effect.scoped,
	Effect.provide(Alchemist.layer()),
	Effect.catchCause((cause) =>
		Effect.succeed({
			status: "error" as const,
			message: Cause.pretty(cause).split("\n", 1)[0] ?? "unknown error",
		}),
	),
)

stdout.write(`\n${ANSWER_PREFIX}${JSON.stringify(await Effect.runPromise(answer))}\n`)
