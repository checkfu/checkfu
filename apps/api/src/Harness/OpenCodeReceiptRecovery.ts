import { LifecycleCapability } from "agents/lifecycle"

const job = "checkfu-opencode-receipt-recovery"
const retryDelayMs = 30_000

export class OpenCodeReceiptRecovery extends LifecycleCapability {
	readonly #recover: () => Promise<void>

	constructor(recover: () => Promise<void>) {
		super(job)
		this.#recover = recover
	}

	nextAttemptAt(): number | undefined {
		return this.lifecycle.jobs.get(job)?.time
	}

	async schedule(): Promise<void> {
		await this.lifecycle.jobs.push({
			id: job,
			fn: job,
			time: Date.now(),
			singleflight: true,
			retry: { maxAttempts: 1 },
		})
	}

	onJob(): Promise<void> {
		return this.#recover()
	}

	onJobError() {
		return { rescheduleAt: Date.now() + retryDelayMs }
	}
}
