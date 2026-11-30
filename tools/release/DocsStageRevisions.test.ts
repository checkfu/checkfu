import { spawnSync } from "node:child_process"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it } from "vitest"
import {
	beginApply,
	confirmApply,
	markDestroy,
	prepareDestroy,
	readRevisions,
} from "../../apps/cli/src/Deployment/Revision.ts"

// Runs the guide's shell example many times; each run has its own 5s limit, so the whole test needs more than the default.
it("reports only source revisions and phases written by the stage journal", async () => {
	const guide = await readFile(
		new URL("../../apps/docs/self-hosting/deploy.mdx", import.meta.url),
		"utf8",
	)
	const script = guide.split("```sh stage-revisions.sh\n")[1]?.split("\n```")[0]
	if (script === undefined) {
		throw new Error("Expected the named local source inspection example.")
	}
	const root = await mkdtemp(join(tmpdir(), "checkfu-stage-revisions-"))
	try {
		const dataRoot = join(root, "deploy", "stages", "live")
		const journal = join(dataRoot, ".checkfu", "revision.json")
		const run = (config = root) => {
			const child = spawnSync("/bin/sh", ["-c", script], {
				env: { ...process.env, CHECKFU_CONFIG_DIR: config },
				encoding: "utf8",
				timeout: 5000,
			})
			expect(child.error).toBeUndefined()
			return child
		}
		expect(run("relative")).toMatchObject({
			status: 1,
			stdout: "",
			stderr: "Use an absolute CHECKFU_CONFIG_DIR.\n",
		})
		expect(run()).toMatchObject({
			status: 0,
			stdout: "No deployment source is recorded for live.\n",
		})
		const image = `registry.cloudflare.com/${"a".repeat(32)}/checkfu-sandbox@sha256:${"b".repeat(64)}`
		const nativeImage = `registry.cloudflare.com/${"a".repeat(32)}/checkfu-sandbox@sha256:${"c".repeat(64)}`
		const first = { revision: "a".repeat(40), image, nativeImage }
		const next = { revision: "b".repeat(40), image, nativeImage }
		const assertSource = async (
			applied: string | null,
			candidate: string | null,
			phase: string | null = null,
		) => {
			const original = await readFile(journal, "utf8")
			const read = run()
			expect(read.status, read.stderr).toBe(0)
			expect(JSON.parse(read.stdout)).toEqual({
				applied_revision: applied,
				candidate_revision: candidate,
				destroy_phase: phase,
			})
			expect(read.stderr).toBe("")
			expect(await readFile(journal, "utf8")).toBe(original)
		}
		await beginApply(dataRoot, first)
		await assertSource(null, first.revision)
		await confirmApply(dataRoot, first)
		await assertSource(first.revision, null)
		await beginApply(dataRoot, next)
		await assertSource(first.revision, next.revision)
		await confirmApply(dataRoot, next)
		await prepareDestroy(dataRoot, {
			stage: "live",
			owner: "fixture-owner",
			connection: "fixture-hash",
		})
		await assertSource(next.revision, null, "prepared")
		await markDestroy(dataRoot, "live", next, "applying")
		await assertSource(next.revision, null, "applying")
		await markDestroy(dataRoot, "live", next, "confirmed")
		await assertSource(next.revision, null, "confirmed")

		const empty = '{"applied":null,"candidate":null}'
		for (const contents of [
			"{",
			"{}",
			empty + "\n" + empty,
			'{"applied":null,"candidate":{"revision":"bad"}}',
			JSON.stringify({
				applied: { revision: first.revision, image: "checkfu-sandbox:latest" },
				candidate: null,
			}),
			JSON.stringify({ applied: { revision: first.revision, image }, candidate: null }),
			JSON.stringify({
				applied: null,
				candidate: { ...first, nativeImage: "checkfu-sandbox:latest" },
			}),
			'{"applied":null,"candidate":null,"destroy":{"phase":"confirmed"}}',
		]) {
			await writeFile(journal, contents)
			await expect(readRevisions(dataRoot)).rejects.toThrow()
			const invalid = run()
			expect(invalid.status).not.toBe(0)
			expect(invalid.stdout).toBe("")
			expect(await readFile(journal, "utf8")).toBe(contents)
		}
	} finally {
		await rm(root, { recursive: true, force: true })
	}
}, 30_000)
