import MagicString from "magic-string"
import { parseSync } from "oxc-parser"

export interface RewriteImportOptions {
	readonly from: string
	readonly to: string
	/** Only declarations that name something, and only listed names, are rewritten. */
	readonly names?: ReadonlyArray<string>
}

export interface Rewritten {
	readonly source: string
	/** Declarations left alone because only some of their names were listed. */
	readonly skipped: ReadonlyArray<string>
}

interface Declaration {
	readonly start: number
	readonly end: number
	readonly request: { readonly value: string; readonly start: number; readonly end: number }
	readonly names: ReadonlyArray<string>
}

/** Points `import` and `export … from` declarations of one module specifier at another. */
export const rewriteImport = (
	path: string,
	source: string,
	options: RewriteImportOptions,
): Rewritten => {
	const { module } = parseSync(path, source)
	const declarations: Array<Declaration> = [
		...module.staticImports.map((declaration) => ({
			start: declaration.start,
			end: declaration.end,
			request: declaration.moduleRequest,
			names: declaration.entries.flatMap((entry) =>
				entry.importName.name === null ? [] : [entry.importName.name],
			),
		})),
		...module.staticExports.flatMap((declaration) => {
			const request = declaration.entries[0]?.moduleRequest
			return request === null || request === undefined
				? []
				: [
						{
							start: declaration.start,
							end: declaration.end,
							request,
							names: declaration.entries.flatMap((entry) =>
								entry.importName.name === null ? [] : [entry.importName.name],
							),
						},
					]
		}),
	]
	const edit = new MagicString(source)
	const skipped: Array<string> = []
	for (const declaration of declarations) {
		if (declaration.request.value !== options.from) {
			continue
		}
		const listed = options.names
		if (
			listed !== undefined &&
			(declaration.names.length === 0 || !declaration.names.every((name) => listed.includes(name)))
		) {
			if (declaration.names.some((name) => listed.includes(name))) {
				skipped.push(`${path}: ${source.slice(declaration.start, declaration.end)}`)
			}
			continue
		}
		const quote = source[declaration.request.start] ?? '"'
		edit.overwrite(
			declaration.request.start,
			declaration.request.end,
			`${quote}${options.to}${quote}`,
		)
	}
	return { source: edit.toString(), skipped }
}
