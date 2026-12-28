import * as Predicate from "effect/Predicate"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import * as SchemaAST from "effect/SchemaAST"
import * as SchemaIssue from "effect/SchemaIssue"
import { fieldPath } from "./FieldPath.ts"

/** Counts inserted, deleted, replaced and swapped neighbouring letters. */
const editDistance = (a: string, b: string): number => {
	let beforePrevious: ReadonlyArray<number> = []
	let previous = Array.from({ length: b.length + 1 }, (_, index) => index)
	for (let i = 1; i <= a.length; i++) {
		const current = [i]
		for (let j = 1; j <= b.length; j++) {
			current[j] = Math.min(
				(previous[j] ?? 0) + 1,
				(current[j - 1] ?? 0) + 1,
				(previous[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1),
				a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]
					? (beforePrevious[j - 2] ?? 0) + 1
					: Number.POSITIVE_INFINITY,
			)
		}
		beforePrevious = previous
		previous = current
	}
	return previous[b.length] ?? 0
}

/** Compare request names without computing a distance for unrelated lengths. */
export const closeSpelling = (a: string, b: string) => {
	const limit = Math.min(a.length, b.length) >= 5 ? 2 : 1
	return Math.abs(a.length - b.length) <= limit && editDistance(a, b) <= limit
}

const MAX_LISTED_FIELDS = 12

const hintFor = (ast: SchemaAST.AST, key: string) => {
	if (!SchemaAST.isObjects(ast)) {
		return ""
	}
	const names = ast.propertySignatures.flatMap(({ name }) => (typeof name === "string" ? name : []))
	if (key === "harness" && names.includes("model")) {
		return " Remove harness from the request. Use the CLI that matches your server. If the latest npm CLI still sends harness, run `bun run checkfu` in the server source checkout."
	}
	const [match, ...others] = names.filter((name) => closeSpelling(key, name))
	if (match !== undefined && others.length === 0) {
		return ` Did you mean ${JSON.stringify(match)}?`
	}
	return names.length > 0 && names.length <= MAX_LISTED_FIELDS
		? ` Expected ${names.length === 1 ? "" : "one of "}${names.map((name) => JSON.stringify(name)).join(", ")}.`
		: ""
}

/** Why a record whose keys follow a rule does not take this one. */
const keyRefusal = (ast: SchemaAST.AST, key: string): string | undefined => {
	const [signature, ...others] = SchemaAST.isObjects(ast) ? ast.indexSignatures : []
	if (signature === undefined || others.length > 0) {
		return undefined
	}
	const decoded = Schema.decodeResult(Schema.make<Schema.Codec<string>>(signature.parameter))(key)
	return Result.isFailure(decoded) ? formatIssue(decoded.failure.issue) : undefined
}

/** The members of a union, also of one inside it, without `null`. */
const objectForms = (ast: SchemaAST.Union): ReadonlyArray<SchemaAST.AST> =>
	ast.types.flatMap((type) =>
		SchemaAST.isUnion(type) ? objectForms(type) : SchemaAST.isNull(type) ? [] : [type],
	)

/** The one field whose literal value tells a union's object members apart. */
const discriminator = (ast: SchemaAST.AST) => {
	if (!SchemaAST.isUnion(ast) || ast.annotations?.message !== undefined) {
		return undefined
	}
	const members = objectForms(ast).map((type) =>
		SchemaAST.isObjects(type)
			? new Map(
					type.propertySignatures.flatMap(({ name, type: value }) =>
						typeof name === "string" && SchemaAST.isLiteral(value)
							? [[name, value.literal] as const]
							: [],
					),
				)
			: new Map<string, SchemaAST.LiteralValue>(),
	)
	const [name, ...others] = [...(members[0]?.keys() ?? [])].filter((key) =>
		members.every((member) => member.has(key)),
	)
	return name === undefined || others.length > 0
		? undefined
		: { name, values: new Set(members.map((member) => member.get(name))) }
}

const issuesOf = SchemaIssue.makeFormatterStandardSchemaV1()

const at = (message: string, path: ReadonlyArray<PropertyKey>) =>
	path.length === 0 ? message : `${message}\n  at ${fieldPath(path)}`

/** Describe each failure of a schema issue, with the path of the field it is about. */
export const formatIssue = (issue: SchemaIssue.Issue): string =>
	issuesOf(issue)
		.issues.map(({ message, path = [] }) =>
			at(
				message,
				path.map((part) => (typeof part === "object" ? part.key : part)),
			),
		)
		.join("\n")

const hasField = (
	issue: SchemaIssue.Issue,
	matches: (field: SchemaIssue.Issue) => boolean,
): boolean => {
	switch (issue._tag) {
		case "Encoding":
			return hasField(issue.issue, matches)
		case "Composite":
			return issue.issues.some(
				(field) => field._tag === "Pointer" && field.path.length === 1 && matches(field.issue),
			)
		default:
			return false
	}
}

const isUnknownField = (field: SchemaIssue.Issue) => field._tag === "UnexpectedKey"

const isOtherLiteral = (field: SchemaIssue.Issue) =>
	field._tag === "InvalidType" && SchemaAST.isLiteral(field.ast)

/** The one form of a union that a refused value was meant as, if its fields tell. */
const meantForm = (forms: ReadonlyArray<SchemaIssue.Issue>) => {
	const named = forms.filter((form) => !hasField(form, isOtherLiteral))
	const fitting =
		named.length === 1 ? named : named.filter((form) => !hasField(form, isUnknownField))
	return fitting.length === 1 ? fitting[0] : undefined
}

const atField = (path: ReadonlyArray<PropertyKey>, describe: (key: string) => string) => {
	const key = path.at(-1)
	if (typeof key !== "string") {
		return undefined
	}
	const message = describe(key)
	return path.length === 1 ? message : at(message, path)
}

const messageAt = (issue: SchemaIssue.Issue, path: ReadonlyArray<PropertyKey>): string =>
	fieldMessage(issue, path) ??
	formatIssue(path.length === 0 ? issue : new SchemaIssue.Pointer(path, issue))

const fieldMessage = (
	issue: SchemaIssue.Issue,
	path: ReadonlyArray<PropertyKey>,
): string | undefined => {
	switch (issue._tag) {
		case "Encoding":
			return fieldMessage(issue.issue, path)
		case "Pointer":
			return fieldMessage(issue.issue, [...path, ...issue.path])
		case "Composite":
		case "AnyOf": {
			const tag =
				issue._tag === "AnyOf" && issue.issues.length === 0 ? discriminator(issue.ast) : undefined
			if (tag !== undefined && SchemaAST.isUnion(issue.ast)) {
				const [form, ...otherForms] = objectForms(issue.ast)
				const { annotations } = otherForms.length === 0 && form !== undefined ? form : issue.ast
				const advice = annotations?.["otherKind"]
				return at(
					`Expected ${JSON.stringify(tag.name)} to be one of ${[...tag.values].map((value) => JSON.stringify(value)).join(", ")}.${typeof advice === "string" ? ` ${advice}` : ""}`,
					path,
				)
			}
			const [first, ...others] = issue.issues
			if (issue._tag === "AnyOf" && others.length > 0) {
				const meant = meantForm(issue.issues)
				if (meant !== undefined) {
					return messageAt(meant, path)
				}
			}
			if (first === undefined) {
				return undefined
			}
			if (others.length === 0) {
				return fieldMessage(first, path)
			}
			const message = messageAt(first, path)
			if (others.every((other) => messageAt(other, path) === message)) {
				return message
			}
			const shared = issue._tag === "AnyOf" ? issue.ast.annotations?.["eitherForm"] : undefined
			return typeof shared === "string" ? at(shared, path) : undefined
		}
		case "MissingKey":
			return issue.annotations?.messageMissingKey === undefined
				? atField(path, (key) => `Missing field ${JSON.stringify(key)}.`)
				: undefined
		case "UnexpectedKey": {
			const extra = path.at(-1)
			if (typeof extra === "number") {
				return at(`Expected at most ${extra} item${extra === 1 ? "" : "s"}.`, path.slice(0, -1))
			}
			return issue.ast.annotations?.messageUnexpectedKey === undefined
				? atField(
						path,
						(key) =>
							keyRefusal(issue.ast, key) ??
							`Unknown field ${JSON.stringify(key)}.${hintFor(issue.ast, key)}`,
					)
				: undefined
		}
		default:
			return undefined
	}
}

/** The one allowed text that `sent` misspells, at the place the issue is about. */
const closestLiteral = (issue: SchemaIssue.Issue, sent: unknown): string | undefined => {
	switch (issue._tag) {
		case "Encoding":
			return closestLiteral(issue.issue, sent)
		case "Pointer":
			return closestLiteral(
				issue.issue,
				issue.path.reduce<unknown>(
					(value, key) => (Predicate.hasProperty(value, key) ? value[key] : undefined),
					sent,
				),
			)
		case "Composite":
		case "AnyOf": {
			const [inner, ...more] = issue.issues
			if (inner !== undefined) {
				return more.length === 0 ? closestLiteral(inner, sent) : undefined
			}
			if (issue._tag === "Composite" || typeof sent !== "string") {
				return undefined
			}
			const [match, ...others] = issue.ast.types.flatMap((type) =>
				SchemaAST.isLiteral(type) &&
				typeof type.literal === "string" &&
				closeSpelling(sent, type.literal)
					? [type.literal]
					: [],
			)
			return others.length === 0 ? match : undefined
		}
		default:
			return undefined
	}
}

/** Describe a missing, unexpected or unrecognized request field using its declared siblings and path. With the value that was sent, name the allowed text it misspells first. */
export const requestSchemaMessage = (error: Schema.SchemaError, sent?: unknown) => {
	const message = fieldMessage(error.issue, []) ?? formatIssue(error.issue)
	const close = closestLiteral(error.issue, sent)
	return close === undefined ? message : `Did you mean ${JSON.stringify(close)}? ${message}`
}
