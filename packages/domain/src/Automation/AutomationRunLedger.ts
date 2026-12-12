interface RunCounts {
	readonly runs: number
	readonly reported: number
}

interface RunReport {
	readonly report?: "routed" | "settled"
}

// A fired run is pending until its own control records a settled report.
export const runIsPending = (counts: RunCounts, control: RunReport, run: number): boolean =>
	counts.reported < counts.runs && run > 0 && run <= counts.runs && control.report !== "settled"

export const runIsUnrouted = (counts: RunCounts, control: RunReport, run: number): boolean =>
	runIsPending(counts, control, run) && control.report === undefined
