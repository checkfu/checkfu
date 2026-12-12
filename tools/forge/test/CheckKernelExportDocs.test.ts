import { describe, expect, it } from "vitest"
import {
	checkKernelExportDocs,
	findMissingExportDocsInSource,
} from "../src/CheckKernelExportDocs.ts"

describe("CheckKernelExportDocs", () => {
	it("accepts exported declarations with JSDoc comments and ignores pure re-exports", () => {
		const source = `
/** Describes a kernel constant. */
export const KERNEL_LIMIT = 42

/** Describes a kernel type. */
export interface KernelState {
	readonly ready: boolean
}

export { foo } from "./other.ts"
export type { Bar } from "./other.ts"
`
		expect(findMissingExportDocsInSource("apps/api/src/Sqlite/Example.ts", source)).toEqual([])
	})

	it("flags undocumented named and default exports and ignores line comments or empty JSDoc", () => {
		const source = `
// Not a JSDoc comment
export const undocumented = 1

/** */
export function emptyDoc() {
	return 2
}

export default { ok: true }
`
		expect(findMissingExportDocsInSource("apps/api/src/Sqlite/Example.ts", source)).toEqual([
			{ file: "apps/api/src/Sqlite/Example.ts", line: 3, name: "undocumented" },
			{ file: "apps/api/src/Sqlite/Example.ts", line: 6, name: "emptyDoc" },
			{ file: "apps/api/src/Sqlite/Example.ts", line: 10, name: "default" },
		])
	})

	it("passes on all enforced kernel directories in the repository", () => {
		expect(checkKernelExportDocs()).toEqual([])
	})
})
