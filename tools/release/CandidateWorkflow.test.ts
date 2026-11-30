import { execFileSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { expect, it } from "vitest"

it("queues distinct exact-commit candidate requests for the same operator and group", () => {
	const filename = fileURLToPath(
		new URL("../../.github/workflows/verify-candidate.yml", import.meta.url),
	)
	const workflow: unknown = JSON.parse(
		execFileSync(
			"bun",
			[
				"--eval",
				"console.log(JSON.stringify(Bun.YAML.parse(await Bun.file(process.argv[1]).text())))",
				filename,
			],
			{ encoding: "utf8", timeout: 5000 },
		),
	)
	expect(workflow).toMatchObject({
		permissions: { contents: "read" },
		concurrency: {
			group: "candidate-${{ github.actor }}-${{ inputs.group || 'browser' }}",
			"cancel-in-progress": false,
			queue: "max",
		},
		jobs: {
			verify: {
				env: {
					VERIFY_COMMIT: "${{ inputs.commit || github.event.pull_request.head.sha }}",
					VERIFY_GROUP: "${{ inputs.group || 'browser' }}",
				},
				steps: expect.arrayContaining([
					expect.objectContaining({
						uses: expect.stringMatching(/^actions\/checkout@/u),
						with: { ref: "${{ env.VERIFY_COMMIT }}", "persist-credentials": false },
					}),
				]),
			},
		},
	})
})
