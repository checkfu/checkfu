import { journeyTags } from "../../../../tools/release/Journeys.ts"
import { defineConfig } from "vitest/config"

export default defineConfig({
	test: {
		tags: journeyTags,
		include: ["test/workerd/**/*.workerd.ts"],
		setupFiles: ["test/workerd/FailureOutput.ts"],
		globalSetup: ["test/workerd/MachineImages.ts"],
		pool: "threads",
		fileParallelism: false,
	},
})
