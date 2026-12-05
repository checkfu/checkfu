import type { WorkerProps } from "@alchemy.run/cloudflare/Workers"

export const COMPATIBILITY_DATE = "2026-11-17"

export const TRACE_SAMPLING_RATE = 1

export const TURN_CODE_UPDATE_STRATEGY = {
	mode: "deferred",
	maxDelay: "12 minutes",
} as const

export const TURN_WORKER_PROPS = {
	compatibility: {
		date: COMPATIBILITY_DATE,
		flags: ["global_fetch_strictly_public"],
	},
	codeUpdateStrategy: TURN_CODE_UPDATE_STRATEGY,
	observability: { enabled: true, issues: { enabled: true } },
} satisfies Pick<WorkerProps, "compatibility" | "codeUpdateStrategy" | "observability">
