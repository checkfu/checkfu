import * as Cloudflare from "@alchemy.run/cloudflare"
import { WORKSPACE_REQUESTS_PER_MINUTE } from "@checkfu/sdk/Limits"
import type { WorkspaceRequestsPerMinute } from "@checkfu/sdk/Limits"
import { RuntimeContext } from "alchemy/RuntimeContext"
import { Stage } from "alchemy/Stage"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"

/** Counts one API request against a workspace's per-minute ceiling. */
export interface WorkspaceRateLimiterService {
	/** Succeeds with false when the workspace has used its requests for the current minute. */
	readonly admit: (
		workspaceId: string,
		requestsPerMinute: WorkspaceRequestsPerMinute,
	) => Effect.Effect<boolean>
}

/**
 * The request-rate limiter for workspaces. A Worker that serves the API provides
 * `WorkspaceRateLimiterLive`; one that builds the API without a limiter admits every request,
 * and the host it serves owns the limits then.
 */
export const WorkspaceRateLimiter = Context.Reference<WorkspaceRateLimiterService>(
	"@checkfu/api/WorkspaceRateLimiter",
	{ defaultValue: () => ({ admit: () => Effect.succeed(true) }) },
)

export const rateLimitNamespace = (stage: string, name: string | number): number => {
	let hash = 0x81_1c_9d_c5
	for (const char of `checkfu:${stage}:${name}`) {
		hash = Math.imul(hash ^ (char.codePointAt(0) ?? 0), 0x01_00_01_93) >>> 0
	}
	return (hash % 2_000_000_000) + 1
}

/** Provides `WorkspaceRateLimiter` from one rate-limit binding per selectable ceiling. */
export const WorkspaceRateLimiterLive = Layer.effect(
	WorkspaceRateLimiter,
	Effect.gen(function* () {
		const stage = Option.getOrElse(yield* Effect.serviceOption(Stage), () => "local")
		const runtime = yield* Cloudflare.Worker
		const bindings = new Map<number, Cloudflare.Workers.RateLimitClient>()
		for (const limit of WORKSPACE_REQUESTS_PER_MINUTE) {
			bindings.set(
				limit,
				yield* Cloudflare.RateLimit(`WORKSPACE_RATE_${limit}`, {
					namespaceId: rateLimitNamespace(stage, limit),
					simple: { limit, period: 60 },
				}),
			)
		}
		return {
			admit: (workspaceId, requestsPerMinute) => {
				const binding = bindings.get(requestsPerMinute)
				return binding === undefined
					? Effect.succeed(true)
					: binding.limit({ key: workspaceId }).pipe(
							Effect.map((outcome) => outcome.success),
							Effect.provideService(RuntimeContext, runtime),
							Effect.catch((error) =>
								Effect.as(Effect.logWarning("Workspace rate limit unavailable", error), true),
							),
						)
			},
		} satisfies WorkspaceRateLimiterService
	}),
).pipe(Layer.provide(Cloudflare.Workers.RateLimitBinding))
