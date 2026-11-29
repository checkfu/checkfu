import { defineConfig } from "vitest/config"

export default defineConfig({
	test: {
		include: ["test/**/*.integ.ts"],
		fileParallelism: false,
	},
})
