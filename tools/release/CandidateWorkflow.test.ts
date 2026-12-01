import { execFileSync } from "node:child_process"
import { readFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { expect, it } from "vitest"
import { RELEASE_MANIFEST, RELEASE_SOURCE } from "../../apps/cli/src/Deployment/Release.ts"
import { QUALIFIED_RECORD } from "./Build.ts"
import { groupNames, groups } from "./Verification.ts"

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
		with: { ref: "${{ env.VERIFY_COMMIT }}", "persist-credentials": false },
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
							path: "${{ runner.temp }}/candidate-packages/*.json\n${{ runner.temp }}/candidate-packages/*.tgz\n",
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
						with: expect.objectContaining({
							name: "release-verification-${{ github.run_id }}-${{ github.run_attempt }}",
							path: ".checkfu/verification/\n!.checkfu/verification/deployment/**\n",
						}),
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

it("documents current contributor verification commands and release artifacts", async () => {
	const readme = await readFile(new URL("../../README.md", import.meta.url), "utf8")
	const commands = [...readme.matchAll(/`bun run verify ([a-z-]+)( --full)?`/gu)]
	expect(commands.length).toBeGreaterThan(0)
	for (const [command, name, full] of commands) {
		const group = groupNames.find((group) => group === name)
		expect(group, command).toBeDefined()
		if (full !== undefined && group !== undefined) {
			expect(groups(group).script).toBe("test:workerd")
		}
	}
	const artifactLine = (name: string) => readme.split("\n").find((line) => line.includes(name))
	expect(artifactLine("candidate-packages-<run-id>-<attempt>")).toContain(QUALIFIED_RECORD)
	expect(artifactLine("verification-<group>-<run-id>")).toContain("one verification group")
	expect(artifactLine("release-verification-<run-id>-<attempt>")).toContain("matrix and summary")
	const bundle = artifactLine("deployment-bundle-<tag>-<attempt>")
	expect(bundle).toContain(RELEASE_SOURCE)
	expect(bundle).toContain(RELEASE_MANIFEST)
	expect(bundle).not.toContain("npm tarballs")
})
