import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { expect, it } from "vitest"

it("closes the test API after a successful Bun callback", async () => {
	const { stdout } = await promisify(execFile)(
		"bun",
		[
			"--no-env-file",
			"-e",
			`
			import { withTestApi } from "./TestApi.ts"
			await withTestApi(async (url) => {
				const response = await fetch(url)
				await response.text()
				console.log(url)
			})
		`,
		],
		{ cwd: import.meta.dirname },
	)
	const url = stdout.trim()
	expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/u)
	await expect(fetch(url)).rejects.toThrow()
}, 30_000)
