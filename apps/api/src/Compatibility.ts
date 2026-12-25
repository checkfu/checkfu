import type { WorkerProps } from "@alchemy.run/cloudflare/Workers"

export const COMPATIBILITY_DATE = "2026-11-17"

export const API_WORKER_ID = "ApiWorker"

export const TRACE_SAMPLING_RATE = 1

/**
 * Whether a module runs from its TypeScript source rather than the built package. The dev loader
 * reloads a stack by adding a query to every module URL, so only the path is compared.
 */
export const runsFromSource = (moduleUrl: string): boolean =>
	new URL(moduleUrl).pathname.endsWith(".ts")

/** @public */
export const TURN_CODE_UPDATE_STRATEGY = {
	mode: "deferred",
	maxDelay: "24 hours",
} as const

/**
 * The tenant and repo objects take new code within the platform's default five minutes: a longer
 * wait keeps old code answering new callers longer, which `ObjectUpdating` then turns away.
 */
export const LEAN_CODE_UPDATE_STRATEGY = {
	mode: "deferred",
	maxDelay: "5 minutes",
} as const

/**
 * Alchemy's default wraps each module in an initializer, for chunks that import each other. The
 * bundle budget test refuses such chunks, so plain module order is enough.
 */
export const BUILD_OUTPUT = { strictExecutionOrder: false } as const

export const TURN_WORKER_PROPS = {
	build: { output: BUILD_OUTPUT },
	compatibility: {
		date: COMPATIBILITY_DATE,
		flags: ["global_fetch_strictly_public"],
	},
	codeUpdateStrategy: TURN_CODE_UPDATE_STRATEGY,
	observability: { enabled: true, issues: { enabled: true } },
} satisfies Pick<WorkerProps, "build" | "compatibility" | "codeUpdateStrategy" | "observability">
