import { defineConfig } from "vitest/config"
import { journeyTags } from "../../tools/release/Journeys.ts"

export default defineConfig({
	test: {
		tags: journeyTags,
		isolate: false,
	},
})
