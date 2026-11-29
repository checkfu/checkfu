import { randomUUID } from "node:crypto"

export const clusterTestRun = ({
	keep,
	record,
	execute,
}: {
	readonly keep: boolean
	readonly record: (stage: string) => void
	readonly execute: (command: "deploy" | "destroy", stage: string) => Promise<void>
}) => {
	const stage = "cluster-" + randomUUID().replaceAll("-", "").slice(0, 16)
	let started = false
	let cleanup: Promise<void> | undefined
	return {
		stage,
		deploy: async () => {
			record(stage)
			started = true
			await execute("deploy", stage)
		},
		destroy: async () => {
			if (started && !keep) {
				await (cleanup ??= execute("destroy", stage).catch((error: unknown) => {
					cleanup = undefined
					throw error
				}))
			}
		},
	}
}
