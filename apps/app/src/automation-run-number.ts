import { MAX_QUERY_INTEGER } from "@checkfu/sdk/Limits"

export const readAutomationRunNumber = (raw: string): number | undefined => {
	const run = Number(raw)
	return /^[1-9][0-9]*$/u.test(raw) && Number.isSafeInteger(run) && run <= MAX_QUERY_INTEGER
		? run
		: undefined
}
