import { MAX_QUERY_INTEGER } from "@checkfu/sdk/Limits"
import { returnTo } from "./return-to.ts"

const runLocation =
	/^\/automations\/[^/?#]+\/runs\/([1-9][0-9]*)(?:\?[^#]*)?(?:#(?:(?:wfbranch_[a-f0-9]{64}-)*run-step-[1-9][0-9]*|run-files-[A-Za-z0-9_-]+))?$/u

export const automationRunOrigin = (from: string | undefined) => {
	const href = returnTo(from)
	const number = href === undefined ? undefined : runLocation.exec(href)?.[1]
	return href !== undefined && number !== undefined && Number(number) <= MAX_QUERY_INTEGER
		? { href, label: `Run #${number}` }
		: undefined
}
