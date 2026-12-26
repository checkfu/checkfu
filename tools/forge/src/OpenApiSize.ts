import { readFileSync } from "node:fs"
import type { Schema } from "effect"
import { decodeDocument, makeShapeOf } from "./OpenApiShare.ts"

const text = readFileSync(new URL("../../../openapi.json", import.meta.url), "utf8")
const document = decodeDocument(text)
const shapeOf = makeShapeOf()
const groups = new Map<string, { first: string; count: number; bytes: number }>()

const visit = (value: Schema.Json, at: string): void => {
	if (value === null || typeof value !== "object") {
		return
	}
	const shape = shapeOf(value)
	const known = groups.get(shape)
	if (known) {
		known.count++
	} else {
		groups.set(shape, { first: at, count: 1, bytes: Buffer.byteLength(shape) })
	}
	for (const [name, item] of Object.entries(value)) {
		visit(item, `${at}/${name}`)
	}
}

visit(document, "")
const paths = Object.entries(document.paths).map(([path, operations]) => ({
	path,
	bytes: Buffer.byteLength(JSON.stringify(operations)),
}))
const repeated = Array.from(groups.values())
	.filter(({ count }) => count > 1)
	.map((group) => ({ ...group, duplicateBytes: group.bytes * (group.count - 1) }))

process.stdout.write(
	JSON.stringify(
		{
			publishedBytes: Buffer.byteLength(text),
			note: "Subtree sizes exclude whitespace and can overlap.",
			paths: paths.toSorted((a, b) => b.bytes - a.bytes),
			repeated: repeated.toSorted((a, b) => b.duplicateBytes - a.duplicateBytes).slice(0, 20),
		},
		null,
		2,
	) + "\n",
)
