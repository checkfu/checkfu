import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"

const installer = fileURLToPath(new URL("./install.mjs", import.meta.url))

const withCheckout = (run) => {
	const cwd = mkdtempSync(join(tmpdir(), "checkfu-githook-"))
	const exec = (command, ...args) => {
		const result = spawnSync(command, args, {
			cwd,
			encoding: "utf8",
			timeout: 5000,
			env: {
				...process.env,
				GIT_CONFIG_NOSYSTEM: "1",
				GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
			},
		})
		assert.equal(result.status, 0, result.error?.message ?? result.stderr)
		return result
	}
	try {
		exec("git", "init", "--quiet")
		return run(cwd, exec)
	} finally {
		rmSync(cwd, { recursive: true, force: true })
	}
}

void test(
	"reports an inactive matching shim and Git runs it once its owner restores execute permission",
	{ skip: process.platform === "win32" },
	() =>
		withCheckout((cwd, exec) => {
			const directory = join(cwd, ".githooks")
			const hook = join(cwd, ".git", "hooks", "pre-commit")
			const marker = join(cwd, "ran")
			mkdirSync(directory)
			writeFileSync(join(directory, "pre-commit"), "#!/bin/sh\nprintf 'called\\n' >> ran\n", {
				mode: 0o755,
			})
			assert.equal(exec(process.execPath, installer).stderr, "")
			const shim = readFileSync(hook, "utf8")
			exec("git", "hook", "run", "pre-commit")
			chmodSync(hook, 0o644)
			const diagnostic = exec(process.execPath, installer).stderr
			assert.ok(diagnostic.includes(hook) && diagnostic.includes("restore execute permission"))
			assert.match(exec("git", "hook", "run", "--ignore-missing", "pre-commit").stderr, /ignored/)
			assert.equal(readFileSync(marker, "utf8"), "called\n")
			assert.equal(statSync(hook).mode & 0o777, 0o644)
			assert.equal(readFileSync(hook, "utf8"), shim)
			chmodSync(hook, 0o755)
			assert.equal(exec(process.execPath, installer).stderr, "")
			exec("git", "hook", "run", "pre-commit")
			assert.equal(readFileSync(marker, "utf8"), "called\ncalled\n")
		}),
)

void test("preserves an existing custom hook and a configured hook directory", () =>
	withCheckout((cwd, exec) => {
		const path = join(cwd, ".git", "hooks", "pre-commit")
		mkdirSync(join(cwd, ".git", "hooks"), { recursive: true })
		writeFileSync(path, "custom-hook", { mode: 0o600 })
		const mode = statSync(path).mode
		assert.match(exec(process.execPath, installer).stderr, /already exists/)
		assert.equal(readFileSync(path, "utf8"), "custom-hook")
		assert.equal(statSync(path).mode, mode)
		exec("git", "config", "core.hooksPath", "private-hooks")
		assert.match(exec(process.execPath, installer).stderr, /core\.hooksPath is set/)
	}))

void test(
	"reports a restricted umask before a newly installed hook can be mistaken for active",
	{ skip: process.platform === "win32" },
	() =>
		withCheckout((cwd, exec) => {
			const hook = join(cwd, ".git", "hooks", "pre-commit")
			const result = exec("sh", "-c", 'umask 0111; exec "$@"', "install", "bun", installer)
			assert.ok(
				result.stderr.includes(hook) && result.stderr.includes("restore execute permission"),
			)
			assert.equal(statSync(hook).mode & 0o111, 0)
			assert.match(exec("git", "hook", "run", "--ignore-missing", "pre-commit").stderr, /ignored/)
		}),
)
