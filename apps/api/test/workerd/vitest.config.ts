import { verificationTags } from "../../../../tools/release/Verification.ts"
import { defineConfig } from "vitest/config"

export default defineConfig({
	test: {
		tags: verificationTags,
		include: ["test/workerd/**/*.workerd.ts"],
		setupFiles: ["test/workerd/FailureOutput.ts"],
		pool: "threads",
		fileParallelism: false,
	},
})
