import { journeyTags } from "../../tools/release/Journeys.ts"
import { configDefaults, defineConfig } from "vitest/config"

// Mutation runs use the example and property tests only. A Z3 proof takes minutes, so it cannot
// run once per mutant.
export default defineConfig({
	test: {
		tags: journeyTags,
		exclude: [...configDefaults.exclude, "test/**/*.verify.test.ts", ".stryker-tmp/**"],
	},
})
