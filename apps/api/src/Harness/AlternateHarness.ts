import * as Cloudflare from "@alchemy.run/cloudflare"
import type { HarnessSession } from "@checkfu/cloudflare-harnesses"

export type HarnessTurnWorker = {
	readonly [Method in Exclude<keyof HarnessSession, "alarm" | "watchPreviews">]: (
		session: string,
		...args: Parameters<HarnessSession[Method]>
	) => ReturnType<HarnessSession[Method]>
}

export class AlternateHarnessWorker extends Cloudflare.Worker<
	AlternateHarnessWorker,
	HarnessTurnWorker & Pick<HarnessSession, "watchPreviews">
>()("AlternateHarnessWorker") {}
