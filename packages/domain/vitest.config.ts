import { journeyTags } from "../../tools/release/Journeys.ts"
import { defineConfig } from "vitest/config"

export default defineConfig({
	test: {
		tags: journeyTags,
	},
})
