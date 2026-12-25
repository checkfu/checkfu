import * as Cloudflare from "@alchemy.run/cloudflare"
import { RuntimeContext } from "alchemy/RuntimeContext"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { placedStub, placement } from "../Placement.ts"
import { makePlatformSandboxes } from "../Sandbox/PlatformSandboxes.ts"
import type { Sandboxes } from "../Sandbox/Sandboxes.ts"
import { EnvironmentWork } from "./EnvironmentWork.do.ts"
import { selfHostedPlatform } from "./SelfHostedPlatform.ts"
import type { AllowedHosts, WorkBodyPort } from "./SelfHostedPlatform.ts"

const ASK_MS = 2000

export class SelfHostedSandboxes extends Context.Service<
	SelfHostedSandboxes,
	(
		environmentId: string,
		bodies: WorkBodyPort,
		allowedHosts: AllowedHosts,
	) => Effect.Effect<Sandboxes["Service"]>
>()("@checkfu/api/SelfHostedSandboxes") {}

export const SelfHostedSandboxesLive = Layer.effect(
	SelfHostedSandboxes,
	Effect.gen(function* () {
		const work = placedStub(yield* EnvironmentWork, yield* Effect.orDie(placement))
		const runtime = yield* Cloudflare.Worker
		return (environmentId, bodies, allowedHosts) =>
			makePlatformSandboxes(
				Effect.succeed(
					selfHostedPlatform(
						(request) => Effect.orDie(work(environmentId).submit(request)),
						bodies,
						allowedHosts,
					),
				),
			).pipe(
				Effect.map((sandboxes) => ({
					...sandboxes,
					// An object still on the release before cannot tell.
					silence: Effect.suspend(() =>
						work(environmentId)
							.silence()
							.pipe(
								Effect.timeout(ASK_MS),
								Effect.catchCause(() => Effect.succeed(null)),
								Effect.provideService(RuntimeContext, runtime),
							),
					),
				})),
				Effect.provideService(RuntimeContext, runtime),
			)
	}),
)
