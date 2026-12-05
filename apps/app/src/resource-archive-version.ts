import { MAX_QUERY_INTEGER } from "@checkfu/sdk/Limits"

export const requireArchiveVersion = (version: number): number => {
	if (!Number.isInteger(version) || version < 1 || version > MAX_QUERY_INTEGER) {
		throw new Error("The API did not return a usable version. Reload before archiving.")
	}
	return version
}
