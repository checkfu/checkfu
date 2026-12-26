import { PiHarness } from "agents/harness/pi"
import type * as AgentsLifecycle from "agents/lifecycle"
import type { WorkerObjectState } from "../../src/Protocol/Cloudflare.ts"

interface Job {
	readonly id: string
	readonly time: number
}

/** What the capabilities of a session use of the real `Lifecycle`, whose module loads only in workerd. */
export class Lifecycle {
	readonly #services: { readonly storage: WorkerObjectState["storage"]; readonly jobs: unknown }

	constructor(host: { readonly ctx: WorkerObjectState }) {
		const jobs = new Map<string, Job>()
		this.#services = {
			storage: host.ctx.storage,
			jobs: {
				get: (id: string) => jobs.get(id),
				push: async (job: Job) => {
					jobs.set(job.id, job)
				},
			},
		}
	}

	use(capability: AgentsLifecycle.LifecycleCapability) {
		Object.defineProperty(capability, "lifecycle", {
			value: { ...this.#services, ready: async () => undefined },
		})
		return this
	}

	async alarm() {
		return undefined
	}
}

/** The real base class, which `PiHarness` extends. */
export const LifecycleCapability = Object.getPrototypeOf(
	PiHarness,
) as typeof AgentsLifecycle.LifecycleCapability
