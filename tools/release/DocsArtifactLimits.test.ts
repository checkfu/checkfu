import { readFile } from "node:fs/promises"
import { MAX_ARTIFACT_DOCUMENT_BODY_BYTES, MAX_ARTIFACT_DOCUMENT_BYTES } from "@checkfu/sdk/Limits"
import { expect, it } from "vitest"

it("documents the Artifact document write envelope separately from the stored JSON value", async () => {
	const limits = await readFile(
		new URL("../../apps/docs/reference/limits.mdx", import.meta.url),
		"utf8",
	)
	const section = (heading: string) => limits.split(`## ${heading}\n`)[1]?.split("\n## ")[0]
	const bytes = (value: string | undefined) => Number(value?.replaceAll(",", ""))
	const requests = section("Request bodies")
	const documentWrite = requests?.match(
		/^\| Artifact document `POST` and `PUT`\s*\| ([\d,]+)\b/mu,
	)?.[1]
	expect(bytes(documentWrite)).toBe(MAX_ARTIFACT_DOCUMENT_BODY_BYTES)
	const artifacts = section("Artifacts")
	const stored = artifacts?.match(
		/^\| Stored document \/ nesting depth\s*\| ([\d,]+) UTF-8 bytes of encoded JSON\b/mu,
	)?.[1]
	expect(bytes(stored)).toBe(MAX_ARTIFACT_DOCUMENT_BYTES)
	expect(artifacts).toContain("A request over the body limit returns `413`.")
	expect(artifacts).toContain(
		"whose encoded JSON `data` value exceeds the stored document limit returns `400`.",
	)
	expect(section("Rate limits")).toContain("[Artifact document write limits](#artifacts)")
	expect(section("Rate limits")).not.toContain("131,072")
})
