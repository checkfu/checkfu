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

	it("requires the default and every imported name, regardless of aliases", () => {
		const mixed = `import File, { CreateFile as Make, type FileCreated } from "${from}"`
		const names = ["CreateFile", "FileCreated"]
		expect(rewriteImport("a.ts", mixed, { from, to, names })).toEqual({
			source: mixed,
			skipped: [`a.ts: ${mixed}`],
		})
		const source = `${mixed}\nexport { default as File } from "${from}"\n`
		const options = { from, to, names: [...names, "default"] }
		const result = rewriteImport("a.ts", source, options)
		expect(result).toEqual({ source: source.replaceAll(from, to), skipped: [] })
		expect(rewriteImport("a.ts", result.source, options)).toEqual(result)
	})

	it("keeps namespaces, star exports and side effects out of named rewrites", () => {
		const mixed = `import File, * as Files from "${from}"`
		const source = `${mixed}\nexport * as Files from "${from}"\nexport * from "${from}"\nimport "${from}"\n`
		expect(rewriteImport("a.ts", source, { from, to, names: ["default"] })).toEqual({
			source,
			skipped: [`a.ts: ${mixed}`],
		})
		expect(rewriteImport("a.ts", source, { from, to }).source).toBe(source.replaceAll(from, to))
	})

	it("keeps import comments attached to their original declarations", () => {
		const source = `import { /* keep */ CreateFile } from "${from}"
import { FileId } from "${to}"
// explanation
import { Other } from "${from}"
import type { FileCreated } from "${from}" // event
import type { Another } from "${to}"
`
		const result = rewriteImport("a.ts", source, { from, to })
		expect(result.source).toBe(source.replaceAll(from, to))
		expect(rewriteImport("a.ts", result.source, { from, to })).toEqual(result)
	})

	it("joins the value imports and the type imports that now name the same module", () => {
		const others = "@checkfu/domain/File/File.id"
		const source = `import { CreateFile } from "${from}"\nimport { Other } from "x"\nimport type { FileCreated } from "${from}"\nimport { FileId } from "${to}"\nimport type { FileIdType } from "${others}"\n`
		const once = rewriteImport("a.ts", source, { from, to }).source
		expect(once).toBe(
			`import { CreateFile, FileId } from "${to}"\nimport { Other } from "x"\nimport type { FileCreated } from "${to}"\nimport type { FileIdType } from "${others}"\n`,
		)
		expect(rewriteImport("a.ts", once, { from: others, to }).source).toBe(
			`import { CreateFile, FileId } from "${to}"\nimport { Other } from "x"\nimport type { FileCreated, FileIdType } from "${to}"\n`,
		)
	})
})
