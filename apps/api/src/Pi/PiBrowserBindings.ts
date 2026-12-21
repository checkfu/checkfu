import * as Cloudflare from "@alchemy.run/cloudflare"
import type { PiBrowserBindings } from "@checkfu/pi/pi"
import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"

/** Set to `true` to give sessions a browser. Browser Run needs the Workers Paid plan. */
export const BROWSER_ENABLED_ENV = "CHECKFU_BROWSER_ENABLED"
const BROWSER_BINDING = "BROWSER" as const
const LOADER_BINDING = "BROWSER_LOADER" as const

/** Whether this deployment gives sessions a browser, from CHECKFU_BROWSER_ENABLED. */
export const browserEnabled = Effect.gen(function* () {
	const enabled = yield* Config.option(Config.String(BROWSER_ENABLED_ENV))
	return Option.getOrUndefined(enabled) === "true"
}).pipe(Effect.orDie)

/** The warnings field of a definition that asks for a browser on a deployment without one; left out otherwise. */
export const browserWarnings = (enabled: boolean, asksForBrowser: boolean) =>
	enabled || !asksForBrowser
		? {}
		: {
				warnings: [
					{
						type: "browser_disabled" as const,
						message: `Cloud browsers are disabled. Set ${BROWSER_ENABLED_ENV}=true and deploy again, or use a self-hosted CDP browser.`,
					},
				],
			}

/** The API Worker's copy of CHECKFU_BROWSER_ENABLED, so it can tell callers whether sessions get a browser. */
export const apiWorkerBrowserEnv = Effect.map(browserEnabled, (enabled) =>
	enabled ? { [BROWSER_ENABLED_ENV]: "true" } : {},
)

/** Attaches the Browser Run and Worker Loader bindings when the deployment turns the browser on. */
export const piBrowserBindingProps = Effect.map(browserEnabled, (enabled) =>
	enabled
		? {
				env: {
					[BROWSER_BINDING]: Cloudflare.Workers.Browser(BROWSER_BINDING),
					[LOADER_BINDING]: Cloudflare.Workers.WorkerLoader(LOADER_BINDING),
				},
			}
		: {},
)

/** The session's browser bindings from the raw Worker environment, when both are present. */
const isBrowserBinding = (value: unknown): value is PiBrowserBindings["browser"] =>
	typeof value === "object" &&
	value !== null &&
	"fetch" in value &&
	typeof value.fetch === "function"

const isWorkerLoader = (value: unknown): value is PiBrowserBindings["loader"] =>
	typeof value === "object" && value !== null && "get" in value && typeof value.get === "function"

/** The Browser Run and Worker Loader bindings in a Worker environment, or `undefined` unless both are bound. */
export const extractBrowserBindings = (workerEnv: unknown): PiBrowserBindings | undefined => {
	if (
		typeof workerEnv !== "object" ||
		workerEnv === null ||
		!(BROWSER_BINDING in workerEnv) ||
		!(LOADER_BINDING in workerEnv)
	) {
		return undefined
	}
	const browser = workerEnv[BROWSER_BINDING]
	const loader = workerEnv[LOADER_BINDING]
	return isBrowserBinding(browser) && isWorkerLoader(loader) ? { browser, loader } : undefined
}

/** Reads the browser bindings from the current Worker environment, if the deployment has them. */
export const readBrowserBindings = Effect.map(
	Effect.serviceOption(Cloudflare.Workers.WorkerEnvironment),
	(env) => extractBrowserBindings(Option.getOrUndefined(env)),
)
