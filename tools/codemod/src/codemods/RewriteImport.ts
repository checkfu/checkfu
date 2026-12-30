import MagicString from "magic-string"
import { parseSync } from "oxc-parser"

export interface RewriteImportOptions {
	readonly from: string
	readonly to: string
	/** Match every imported name before aliasing. Use "default" for default imports. */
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
	readonly names: ReadonlyArray<string | null>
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
			names: declaration.entries.map(({ importName }) =>
				importName.kind === "Default" ? "default" : importName.name,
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
							names: declaration.entries.map(({ importName }) => importName.name),
						},
					]
		}),
	]
	const edit = new MagicString(source)
	const skipped: Array<string> = []
	const listed = options.names
	const matches = (name: string | null) => name !== null && listed?.includes(name)
	let rewrote = false
	for (const declaration of declarations) {
		if (declaration.request.value !== options.from) {
			continue
		}
		if (
			listed !== undefined &&
			(declaration.names.length === 0 || !declaration.names.every(matches))
		) {
			if (declaration.names.some(matches)) {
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
		rewrote = true
	}
	return { source: rewrote ? mergeImports(path, edit.toString(), options.to) : source, skipped }
}

/** Joins the named imports of one module, values into the first value import and types into the first type import. */
const mergeImports = (path: string, source: string, request: string): string => {
	const { program, comments } = parseSync(path, source)
	const imports = program.body.flatMap((statement, index) =>
		statement.type === "ImportDeclaration" &&
		statement.source.value === request &&
		statement.specifiers.length > 0 &&
		statement.specifiers.every((specifier) => specifier.type === "ImportSpecifier") &&
		!comments.some(
			({ start }) =>
				start >= (program.body[index - 1]?.end ?? 0) &&
				(start < statement.end || /^[ \t]*$/u.test(source.slice(statement.end, start))),
		)
			? [statement]
			: [],
	)
	const edit = new MagicString(source)
	for (const typeOnly of [false, true]) {
		const [first, ...rest] = imports.filter(
			(declaration) => (declaration.importKind === "type") === typeOnly,
		)
		if (first === undefined || rest.length === 0) {
			continue
		}
		const names = new Set(
			[first, ...rest].flatMap((declaration) =>
				declaration.specifiers.map((specifier) => source.slice(specifier.start, specifier.end)),
			),
		)
		edit.overwrite(
			first.start,
			first.end,
			`import ${typeOnly ? "type " : ""}{ ${[...names].join(", ")} } from ${source.slice(first.source.start, first.source.end)}`,
		)
		for (const declaration of rest) {
			edit.remove(
				declaration.start,
				source[declaration.end] === "\n" ? declaration.end + 1 : declaration.end,
			)
		}
	}
	return edit.toString()
}
