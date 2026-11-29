import { execFileSync, spawnSync } from "node:child_process"
import {
	chmodSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it } from "vitest"
import { matrix } from "./Verification.ts"
import type { Evidence } from "./Verification.ts"
import { verifySource } from "./VerifySource.ts"

const withGit = (run: (root: string, git: (...args: Array<string>) => string) => void) => {
	const root = mkdtempSync(join(tmpdir(), "checkfu-source-mode-"))
	const git = (...args: Array<string>) =>
		execFileSync(
			"git",
			["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", ...args],
			{ cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 5000 },
		).trim()
	try {
		git("init", "--quiet")
		writeFileSync(join(root, "run.sh"), "#!/bin/sh\nexit 0\n", { mode: 0o755 })
		git("add", "run.sh")
		git("update-index", "--chmod=+x", "run.sh")
		git("commit", "--quiet", "-m", "Track an executable")
		writeFileSync(join(root, "visible"), "unchanged")
		run(root, git)
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
}

it.skipIf(process.platform === "win32")(
	"distinguishes effective executable mode and stale local evidence",
	() =>
		withGit((root, git) => {
			git("config", "core.fileMode", "true")
			const script = join(root, "run.sh")
			const before = verifySource(root)
			const evidence: Evidence = {
				group: "mcp",
				source: before,
				finishedSource: before,
				startedAt: "2026-11-28T00:00:00Z",
				finishedAt: "2026-11-28T00:00:01Z",
				node: "v24",
				platform: "macos/arm64",
				command: ["bun", "run", "--cwd", join(root, "apps/mcp"), "test"],
				exitCode: 0,
				runner: {
					success: true,
					testResults: [
						{
							name: join(root, "apps/mcp/test/Mcp.interoperability.test.ts"),
							assertionResults: [
								{
									title: "Retry",
									fullName: "Retry",
									status: "passed",
									tags: ["acceptance", "mcp-uncertain-create"],
									failureMessages: [],
									meta: {},
								},
							],
						},
					],
				},
			}
			const status = (current: typeof before, run = evidence) => {
				const report = matrix(current, [run])
				expect(report.releaseQualified).toBe(false)
				expect(report.blockers.some(({ id }) => id === "dirty-source")).toBe(true)
				return report.cases.find(({ id }) => id === "mcp-uncertain-create")?.status
			}
			expect(status(before)).toBe("passed")
			chmodSync(script, 0o654)
			const after = verifySource(root)
			expect({ ...after, fingerprint: before.fingerprint }).toEqual(before)
			expect(after.fingerprint).not.toBe(before.fingerprint)
			expect(status(after)).toBe("unverified")
			expect(status(before, { ...evidence, finishedSource: after })).toBe("unverified")
			chmodSync(script, 0o700)
			utimesSync(script, 10, 20)
			expect(verifySource(root)).toEqual(before)
			chmodSync(join(root, "visible"), 0o744)
			expect(verifySource(root).fingerprint).not.toBe(before.fingerprint)
			chmodSync(join(root, "visible"), 0o644)
			writeFileSync(script, "#!/bin/sh\nexit 1\n")
			expect(verifySource(root).fingerprint).not.toBe(before.fingerprint)
		}),
	45_000,
)

it.skipIf(process.platform === "win32")(
	"records POSIX mode changes even when Git ignores them",
	() =>
		withGit((root, git) => {
			git("config", "core.fileMode", "false")
			const script = join(root, "run.sh")
			unlinkSync(join(root, "visible"))
			const before = verifySource(root)
			expect(before.dirty).toBe(false)
			expect(spawnSync(script).status).toBe(0)
			chmodSync(script, 0o644)
			expect(spawnSync(script).error).toMatchObject({ code: "EACCES" })
			const after = verifySource(root)
			expect(after.fingerprint).not.toBe(before.fingerprint)
			expect(after.dirty).toBe(true)
			chmodSync(script, 0o755)
			expect(verifySource(root)).toEqual(before)
		}),
	45_000,
)

it.skipIf(process.platform !== "win32")(
	"uses the index executable bit on Windows",
	() =>
		withGit((root, git) => {
			const before = verifySource(root)
			git("update-index", "--chmod=-x", "run.sh")
			expect(verifySource(root).fingerprint).not.toBe(before.fingerprint)
			git("update-index", "--chmod=+x", "run.sh")
			expect(verifySource(root)).toEqual(before)
		}),
	45_000,
)

it.skipIf(process.platform === "win32")(
	"still distinguishes a different symbolic link target",
	() =>
		withGit((root) => {
			const link = join(root, "source-link")
			symlinkSync("run.sh", link)
			const first = verifySource(root)
			unlinkSync(link)
			symlinkSync("visible", link)
			expect(verifySource(root).fingerprint).not.toBe(first.fingerprint)
		}),
	45_000,
)
