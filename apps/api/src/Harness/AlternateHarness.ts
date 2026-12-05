import * as Cloudflare from "@alchemy.run/cloudflare"
import type { HarnessSession } from "@checkfu/harnesses"
import type { ErasableHarnessSession } from "./ErasableSession.ts"

export type HarnessTurnWorker = {
	readonly [Method in Exclude<keyof ErasableHarnessSession, "alarm" | "watchPreviews">]: (
		session: string,
		...args: Parameters<ErasableHarnessSession[Method]>
	) => ReturnType<ErasableHarnessSession[Method]>
}

export class AlternateHarnessWorker extends Cloudflare.Worker<
	AlternateHarnessWorker,
	HarnessTurnWorker & Pick<HarnessSession, "watchPreviews">
>()("AlternateHarnessWorker") {}
