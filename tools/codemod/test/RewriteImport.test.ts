import { describe, expect, it } from "vitest"
import { rewriteImport } from "../src/codemods/RewriteImport.ts"

const from = "@checkfu/domain/File/CreateFile.command"
const to = "@checkfu/domain/File"

describe("RewriteImport", () => {
	it("rewrites a type-only import and keeps its names", () => {
		expect(
			rewriteImport("a.ts", `import type { FileCreated } from "${from}"\n`, { from, to }).source,
		).toBe(`import type { FileCreated } from "${to}"\n`)
	})

	it("rewrites a multi-line import and an export from the same module", () => {
		const source = `import {\n\tCreateFile,\n\ttype FileCreated,\n} from '${from}'\nexport { CreateFile } from "${from}"\n`
		expect(rewriteImport("a.ts", source, { from, to }).source).toBe(
			`import {\n\tCreateFile,\n\ttype FileCreated,\n} from '${to}'\nexport { CreateFile } from "${to}"\n`,
		)
	})

	it("leaves other modules, and a string that only mentions the module, unchanged", () => {
		const source = `import { other } from "${from}.helpers"\nconst text = "${from}"\n`
		expect(rewriteImport("a.ts", source, { from, to }).source).toBe(source)
	})

	it("rewrites only declarations whose every name is listed, and reports mixed ones", () => {
		const source = `import { CreateFile } from "${from}"\nimport { CreateFile as Make, FileCreated } from "${from}"\nimport "${from}"\n`
		const result = rewriteImport("a.ts", source, { from, to, names: ["CreateFile"] })
		expect(result.source).toBe(
			`import { CreateFile } from "${to}"\nimport { CreateFile as Make, FileCreated } from "${from}"\nimport "${from}"\n`,
		)
		expect(result.skipped).toEqual([
			`a.ts: import { CreateFile as Make, FileCreated } from "${from}"`,
		])
	})
})
