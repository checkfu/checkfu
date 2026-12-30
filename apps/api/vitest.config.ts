import { defineConfig } from "vitest/config"
import type { TestSpecification } from "vitest/node"
import { BaseSequencer } from "vitest/node"
import { journeyTags } from "../../tools/release/Journeys.ts"

// Cold CI sorts by file size, leaving these minute-long suites running alone at the end.
const slow = ({ moduleId }: TestSpecification) =>
	moduleId.endsWith("/test/Mcp.conformance.test.ts") ||
	moduleId.endsWith("/test/Api.channel-attachments.test.ts")

class ApiSequencer extends BaseSequencer {
	override async sort(files: Array<TestSpecification>) {
		const sorted = await super.sort(files)
		if (files.some((file) => this.ctx.cache.getTestSpecificationResult(file))) {
			return sorted
		}
		return sorted.sort((a, b) => Number(slow(b)) - Number(slow(a)))
	}
}

export default defineConfig({
	test: {
		tags: journeyTags,
		isolate: false,
		...(process.env["CI"] === "true" && { sequence: { sequencer: ApiSequencer } }),
	},
})
