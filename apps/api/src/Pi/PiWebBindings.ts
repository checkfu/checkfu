import * as Cloudflare from "@alchemy.run/cloudflare"
import type { PiWebBindings } from "@checkfu/pi/pi"
import { CLOUDFLARE_GATEWAY_ID_ENV } from "@checkfu/pi/providers"
import type { MachineCredentialBinding } from "../Workspace/MachineCredentials.ts"
import { CREDENTIAL_HEADER } from "../Workspace/MachineCredentials.ts"
import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"

/** Only the explicitly bound search credential chooses the destination, never the query. */
export const savedWebSearch =
	(
		list: (session: string) => Promise<ReadonlyArray<MachineCredentialBinding>>,
		send: (
			binding: MachineCredentialBinding,
			request: Request,
			signal?: AbortSignal,
		) => Promise<Response>,
	): NonNullable<PiWebBindings["savedSearch"]> =>
	async (session, query, limit, signal) => {
		const binding = (await list(session)).find((b) => b.env === "WEB_SEARCH_KEY")
		if (!binding) {
			return undefined
		}
		const [url] = binding.targets
		if (binding.targets.length !== 1 || !url?.startsWith("https://")) {
			throw new Error("WEB_SEARCH_KEY needs one HTTPS search endpoint.")
		}
		return send(
			binding,
			new Request(url, {
				method: "POST",
				redirect: "manual",
				headers: { "content-type": "application/json", [CREDENTIAL_HEADER]: binding.credential_id },
				body: JSON.stringify({ query, limit }),
			}),
			signal,
		)
	}

type Screenshot = NonNullable<PiWebBindings["screenshot"]>
const canCapture = (
	binding: unknown,
): binding is {
	quickAction: (action: "screenshot", options: Parameters<Screenshot>[0]) => Promise<Response>
} =>
	typeof binding === "object" &&
	binding !== null &&
	"quickAction" in binding &&
	typeof binding.quickAction === "function"

const isWorkersAi = (value: unknown): value is PiWebBindings["ai"] =>
	typeof value === "object" &&
	value !== null &&
	"toMarkdown" in value &&
	typeof value.toMarkdown === "function"

/** The Workers AI binding in a Worker environment, or `undefined` when the deployment has none. */
export const extractWebAi = (workerEnv: unknown): PiWebBindings["ai"] | undefined =>
	typeof workerEnv === "object" &&
	workerEnv !== null &&
	"AI" in workerEnv &&
	isWorkersAi(workerEnv.AI)
		? workerEnv.AI
		: undefined

/**
 * The bindings `web_fetch` and `web_search` run through. The deployment binds `AI` when an AI
 * Gateway is configured; searches go through that gateway.
 */
export const readWebBindings: Effect.Effect<PiWebBindings | undefined> = Effect.gen(function* () {
	const env = yield* Effect.serviceOption(Cloudflare.Workers.WorkerEnvironment)
	const raw = Option.getOrUndefined(env)
	const ai = extractWebAi(raw)
	if (ai === undefined) {
		return undefined
	}
	const gateway = Option.getOrUndefined(
		yield* Config.option(Config.String(CLOUDFLARE_GATEWAY_ID_ENV)),
	)?.trim()
	const browser: unknown = raw?.["BROWSER"]
	return {
		ai,
		...(canCapture(browser)
			? { screenshot: (options) => browser.quickAction("screenshot", options) }
			: {}),
		...(gateway === undefined || gateway.length === 0 ? {} : { gateway }),
	} satisfies PiWebBindings
}).pipe(Effect.orDie)
