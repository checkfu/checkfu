import { journeyTags } from "../../../../tools/release/Journeys.ts"
import { defineConfig } from "vitest/config"

const include = ["test/workerd/**/*.workerd.ts"]
const inbound = [
	"test/workerd/InboundTokenWake.workerd.ts",
	"test/workerd/InboundManagedNotification.workerd.ts",
]

export default defineConfig({
	test: {
		tags: journeyTags,
		setupFiles: ["test/workerd/FailureOutput.ts"],
		globalSetup: ["test/workerd/MachineImages.ts"],
		pool: "threads",
		fileParallelism: false,
		// The two private listeners can overlap the registration wait and Worker restart.
		...(process.env["CHECKFU_PAIR_INBOUND"] === "1"
			? {
					projects: [
						{
							extends: true,
							test: { name: "inbound", include: inbound, fileParallelism: true, maxWorkers: 2 },
						},
						{ extends: true, test: { name: "serial", include, exclude: inbound } },
					],
				}
			: { include }),
	},
})
