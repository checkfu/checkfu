import { readdirSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"

const KNOWN_LIMITATIONS_DIR = resolve(import.meta.dirname, "known-limitations")
const FILE_PATTERN = /^(KL-\d{3})-[a-z0-9-]+\.test\.ts$/u
const FAILS_CALL_PATTERN = /\b(?:it|it\.effect)\.fails\(\s*(["'`])([^"'`]+)\1/gu
const DISALLOWED_TEST_CALL_PATTERN =
	/\b(?:it|test)(?:\.(?:skip|todo|only))?\(\s*["'`]|\bit\.effect(?:\.(?:skip|todo|only))?\(\s*["'`]/gu

describe("Known limitations convention", () => {
	it("stores every known gap as a KL-NNN expected-failure test with no prose files", () => {
		const entries = readdirSync(KNOWN_LIMITATIONS_DIR, { withFileTypes: true }).toSorted((a, b) =>
			a.name.localeCompare(b.name),
		)

		for (const entry of entries) {
			expect(
				entry.isFile(),
				`Known limitations directory must contain only test files, found directory "${entry.name}"`,
			).toBe(true)
			const nameMatch = FILE_PATTERN.exec(entry.name)
			expect(
				nameMatch,
				`Known limitation file "${entry.name}" must match KL-NNN-<slug>.test.ts (no prose docs)`,
			).not.toBeNull()
			if (nameMatch === null) {
				continue
			}
			const id = nameMatch[1]
			const content = readFileSync(resolve(KNOWN_LIMITATIONS_DIR, entry.name), "utf8")

			const disallowed = [...content.matchAll(DISALLOWED_TEST_CALL_PATTERN)].map((m) => m[0])
			expect(
				disallowed,
				`${entry.name} must use it.fails(...) or it.effect.fails(...) rather than regular or skipped tests`,
			).toEqual([])

			const failsMatches = [...content.matchAll(FAILS_CALL_PATTERN)]
			expect(
				failsMatches.length,
				`${entry.name} must declare at least one expected-failure test`,
			).toBeGreaterThan(0)

			for (const match of failsMatches) {
				const title = match[2] ?? ""
				expect(
					title.includes(id ?? ""),
					`Test "${title}" in ${entry.name} must include its ID "${id}"`,
				).toBe(true)
			}
		}
	})
})
