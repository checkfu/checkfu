import { execFileSync } from "node:child_process"
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { expect, it } from "vitest"
import {
	gather,
	needsNote,
	NOTES_DIRECTORY,
	notesSince,
	parseNameStatus,
	parseNote,
	RELEASE_NOTES,
	SURFACE_SNAPSHOT,
	TEMPLATE,
	writeReleaseNotes,
} from "./ReleaseNotes.ts"

const root = fileURLToPath(new URL("../../", import.meta.url))
const note = (title: string, config: string) =>
	`# ${title}\n\nWhat ${title} changed.\n\nConfig changes: ${config}\n`

it("reads a note's title, text and config changes", () => {
	expect(parseNote("usage.md", note("Usage by day", "none"))).toEqual({
		title: "Usage by day",
		body: "What Usage by day changed.",
		config: undefined,
	})
	expect(parseNote("keys.md", note("Key rotation", "set `ROTATE_AFTER_DAYS`")).config).toBe(
		"set `ROTATE_AFTER_DAYS`",
	)
	expect(parseNote("template.md", TEMPLATE).config).toBeUndefined()
	expect(parseNote("usage.md", note("Usage by day", "none.")).config).toBeUndefined()
})

it("rejects a note without a title, text or config changes line", () => {
	expect(() => parseNote("a.md", "Usage by day\n\nText.\n\nConfig changes: none\n")).toThrow(
		"the first line must be a title",
	)
	expect(() => parseNote("a.md", "# Usage by day\n\nText.\n")).toThrow("the last line must start")
	expect(() => parseNote("a.md", "# Usage by day\n\nText.\n\nConfig changes:\n")).toThrow(
		"the last line must start",
	)
	expect(() => parseNote("a.md", "# Usage by day\n\nConfig changes: none\n")).toThrow(
		"say what changed",
	)
	expect(() => parseNote("a.txt", note("Usage by day", "none"))).toThrow("a note is a .md file")
})

it("gathers notes into one text with the config changes together", () => {
	expect(
		gather([
			parseNote("a.md", note("Usage by day", "none")),
			parseNote("b.md", note("Key rotation", "set `ROTATE_AFTER_DAYS`")),
		]),
	).toBe(
		[
			"## Changes",
			"### Usage by day\n\nWhat Usage by day changed.",
			"### Key rotation\n\nWhat Key rotation changed.",
			"## Config changes",
			"- **Key rotation**: set `ROTATE_AFTER_DAYS`\n",
		].join("\n\n"),
	)
	expect(gather([parseNote("a.md", note("Usage by day", "none"))])).toContain(
		"## Config changes\n\nNone.\n",
	)
	expect(gather([])).toBe("No user-visible changes were noted for this release.\n")
})

it("puts what a caller must change before the changes", () => {
	const breaking =
		"# Key rotation\n\nKeys rotate.\n\nBreaking: send `key_id`.\n\nConfig changes: none\n"
	expect(
		gather([parseNote("a.md", note("Usage by day", "none")), parseNote("b.md", breaking)]),
	).toMatch(
		/^## Breaking changes\n\n- \*\*Key rotation\*\*: send `key_id`\.\n\n## Changes\n\n### Usage by day/u,
	)
})

it("puts a note whose file name starts with 0- before everything else", () => {
	const text = gather([
		parseNote("0-upgrade.md", note("Upgrade in this order", "none")),
		parseNote("a.md", note("Usage by day", "none")),
	])
	expect(text).toMatch(
		/^## Read first\n\n### Upgrade in this order\n[^#]+## Changes\n\n### Usage by day/u,
	)
	expect(text.match(/### Upgrade in this order/gu)).toHaveLength(1)
})

it("asks for a note when a pull request changes the public surface", () => {
	const changes = (...lines: ReadonlyArray<string>) => parseNameStatus(lines.join("\n"))
	expect(needsNote(changes(`M\t${SURFACE_SNAPSHOT}`, "M\topenapi.json"))).toBe(true)
	expect(
		needsNote(changes(`M\t${SURFACE_SNAPSHOT}`, `M\t${NOTES_DIRECTORY}/older-change.md`)),
	).toBe(true)
	expect(needsNote(changes(`M\t${SURFACE_SNAPSHOT}`, `A\t${NOTES_DIRECTORY}/usage.md`))).toBe(false)
	expect(
		needsNote(
			changes(`M\t${SURFACE_SNAPSHOT}`, `R090\tdocs/usage.md\t${NOTES_DIRECTORY}/usage.md`),
		),
	).toBe(false)
	expect(needsNote(changes("M\tapps/api/src/Session/Session.ts"))).toBe(false)
	expect(needsNote(changes(""))).toBe(false)
})

it("writes a release's notes from the notes added since the previous release", () => {
	const scratch = mkdtempSync(join(tmpdir(), "checkfu-release-notes-"))
	try {
		const git = (...args: ReadonlyArray<string>) =>
			execFileSync(
				"git",
				[
					"-c",
					"user.name=Test",
					"-c",
					"user.email=test@example.test",
					"-c",
					"commit.gpgsign=false",
					...args,
				],
				{ cwd: scratch, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
			).trim()
		const commit = (name: string, text: string) => {
			mkdirSync(join(scratch, NOTES_DIRECTORY), { recursive: true })
			writeFileSync(join(scratch, NOTES_DIRECTORY, name), text)
			git("add", "--all")
			git("commit", "--quiet", "-m", name)
			return git("rev-parse", "HEAD")
		}
		git("init", "--quiet")
		const previous = commit("released.md", note("Already released", "none"))
		commit("b-keys.md", note("Key rotation", "set `ROTATE_AFTER_DAYS`"))
		commit("released.md", note("Already released, reworded", "none"))
		const release = commit("a-usage.md", note("Usage by day", "none"))
		commit("later.md", note("After the release", "none"))

		expect(notesSince(scratch, previous, release).map(({ title }) => title)).toEqual([
			"Usage by day",
			"Key rotation",
		])
		expect(notesSince(scratch, previous, previous)).toEqual([])
		expect(() => notesSince(scratch, "c".repeat(40), release)).toThrow("Fetch the full history")

		writeReleaseNotes({ root: scratch, directory: scratch, since: previous, commit: release })
		const written = readFileSync(join(scratch, RELEASE_NOTES), "utf8")
		expect(written).toContain("### Usage by day")
		expect(written).toContain("- **Key rotation**: set `ROTATE_AFTER_DAYS`")
		expect(written).not.toContain("Already released")
		expect(written).not.toContain("After the release")
	} finally {
		rmSync(scratch, { recursive: true, force: true })
	}
})

it("keeps every note in the repository readable", () => {
	const directory = join(root, NOTES_DIRECTORY)
	const names = existsSync(directory) ? readdirSync(directory) : []
	for (const name of names) {
		expect(() => parseNote(name, readFileSync(join(directory, name), "utf8"))).not.toThrow()
	}
})

it("checks pull requests and gathers the notes when a release is written", () => {
	const workflow = (name: string) => readFileSync(join(root, ".github/workflows", name), "utf8")
	expect(workflow("ci.yml")).toContain("run: bun tools/release/ReleaseNotes.ts")
	expect(workflow("verify-candidate.yml")).toContain(`path: .checkfu/release/${RELEASE_NOTES}`)
	expect(existsSync(join(root, SURFACE_SNAPSHOT))).toBe(true)
})
