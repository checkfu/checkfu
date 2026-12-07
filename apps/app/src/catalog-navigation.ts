import { returnTo } from "./return-to.ts"

export const catalogOrigin = (from: string | undefined, path: string) => {
	const href = returnTo(from)
	return href?.startsWith(`${path}?`) === true ? href.split("#", 1)[0] : undefined
}
