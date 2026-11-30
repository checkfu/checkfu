import { spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import { expect, it } from "vitest"

it.skipIf(process.platform === "win32")(
	"exports the guide's registration to the deploy process",
	() => {
		const guide = readFileSync(
			new URL("../../apps/docs/guides/bring-a-custom-harness.mdx", import.meta.url),
			"utf8",
		)
		const registration = [...guide.matchAll(/```sh\n([\s\S]+?)\n```/gu)]
			.map(([, body]) => body)
			.find((body) => body?.includes("CHECKFU_CUSTOM_HARNESS_URL"))
		expect(registration).toBeDefined()
		const harnessToken = randomUUID()
		const result = spawnSync(
			"/bin/sh",
			[
				"-eu",
				"-c",
				`
checkfu() {
  test "$#" -eq 1
  test "$1" = deploy
  /bin/sh -eu -c 'test "$CHECKFU_CUSTOM_HARNESS_URL" = "$EXPECTED_URL" && test "$CHECKFU_CUSTOM_HARNESS_TOKEN" = "$HARNESS_TOKEN"'
}
${registration ?? "exit 1"}
`,
			],
			{
				encoding: "utf8",
				env: {
					HARNESS_TOKEN: harnessToken,
					EXPECTED_URL: "https://my-harness.my-account.workers.dev/",
				},
				timeout: 8000,
			},
		)
		expect(result.status, result.error?.message ?? result.stderr).toBe(0)
		expect(result.stdout).toBe("")
		expect(result.stderr).toBe("")

		const missing = spawnSync("/bin/sh", ["-i"], {
			input: `checkfu() { printf 'deploy was called\\n'; }\n${registration ?? "exit 1"}\nexit\n`,
			encoding: "utf8",
			env: { CHECKFU_CUSTOM_HARNESS_TOKEN: harnessToken },
			timeout: 8000,
		})
		expect(missing.error).toBeUndefined()
		expect(missing.stderr).toContain("Load the private harness token")
		expect(missing.stdout).not.toContain("deploy was called")
	},
	15_000,
)
