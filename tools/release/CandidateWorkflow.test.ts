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
	const checkout = expect.objectContaining({
		uses: expect.stringMatching(/^actions\/checkout@/u),
		with: expect.objectContaining({
			ref: "${{ env.VERIFY_COMMIT }}",
			"persist-credentials": false,
		}),
	})
	const qualifiedArtifact = expect.objectContaining({
		uses: expect.stringMatching(/^actions\/download-artifact@/u),
		with: {
			"artifact-ids": "${{ needs.packages.outputs.artifact_id }}",
			path: "${{ runner.temp }}/candidate-packages",
			"merge-multiple": true,
		},
	})
	expect(workflow).toMatchObject({
		permissions: { contents: "read" },
		env: { VERIFY_COMMIT: "${{ inputs.commit || github.event.pull_request.head.sha }}" },
		concurrency: {
			group: "candidate-${{ github.actor }}-${{ inputs.group || 'browser' }}",
			"cancel-in-progress": false,
			queue: "max",
		},
		jobs: {
			packages: {
				env: {
					VERIFY_GROUP: "${{ inputs.group || 'browser' }}",
					DEPLOYMENT_TAG: "${{ inputs.deployment_tag }}",
				},
				outputs: {
					groups: "${{ steps.selection.outputs.groups }}",
					integrity: "${{ steps.packages.outputs.integrity }}",
					artifact_id: "${{ steps.artifact.outputs.artifact-id }}",
				},
				steps: expect.arrayContaining([
					checkout,
					expect.objectContaining({
						id: "artifact",
						uses: expect.stringMatching(/^actions\/upload-artifact@/u),
						with: expect.objectContaining({
							name: "candidate-packages-${{ github.run_id }}-${{ github.run_attempt }}",
							"if-no-files-found": "error",
						}),
					}),
				]),
			},
			verify: {
				needs: "packages",
				strategy: { matrix: { group: "${{ fromJSON(needs.packages.outputs.groups) }}" } },
				env: { VERIFY_GROUP: "${{ matrix.group }}" },
				steps: expect.arrayContaining([
					checkout,
					qualifiedArtifact,
					expect.objectContaining({
						name: "Run the registered journey",
						env: expect.objectContaining({
							CHECKFU_RELEASE_CANDIDATES_INTEGRITY: "${{ needs.packages.outputs.integrity }}",
							CHECKFU_RELEASE_READ_TOKEN: "${{ matrix.group == 'upgrade' && github.token || '' }}",
						}),
					}),
					expect.objectContaining({
						with: expect.objectContaining({
							name: "verification-${{ env.VERIFY_GROUP }}-${{ github.run_id }}",
							overwrite: true,
						}),
					}),
				]),
			},
			release: {
				needs: ["packages", "verify"],
				env: {
					CANDIDATE_INTEGRITY: "${{ needs.packages.outputs.integrity }}",
					VERIFY_RESULT: "${{ needs.verify.result }}",
					CHECKFU_DEPLOYMENT_RELEASE_TAG: "${{ inputs.deployment_tag }}",
				},
				steps: expect.arrayContaining([
					checkout,
					qualifiedArtifact,
					expect.objectContaining({
						name: "Qualify the combined verification evidence",
						env: { CHECKFU_RELEASE_READ_TOKEN: "${{ github.token }}" },
						run: expect.stringContaining('[[ "$VERIFY_RESULT" == "success" ]]'),
					}),
					expect.objectContaining({
						if: "success() && inputs.deployment_tag != ''",
						uses: expect.stringMatching(/^actions\/upload-artifact@/u),
						with: expect.objectContaining({
							name: "deployment-bundle-${{ inputs.deployment_tag }}-${{ github.run_attempt }}",
							path: ".checkfu/verification/deployment/",
							"if-no-files-found": "error",
						}),
					}),
				]),
			},
		},
	})
})
