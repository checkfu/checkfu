import { readFileSync } from "node:fs"
import { join } from "node:path"
import { expect, it, vi } from "vitest"
import { stageAlchemyDirectory, startAlchemyDev } from "./WorkerdStack.ts"

const fixture = {
	config: "apps/api/test/workerd/WorkerRetirementFixture.stack.ts",
	stack: "WorkerRetirementFixture",
	worker: "WorkerRetirementFixture",
	waitForApply: true,
}

const start = (signal: AbortSignal, stage?: string) =>
	startAlchemyDev("http://127.0.0.1:1", "http://127.0.0.1:1", stage, { fixture, signal })

const stageInventory = (stage: string) => {
	const file = join(
		stageAlchemyDirectory(stage),
		"state",
		fixture.stack,
		stage,
		`${fixture.worker}.json`,
	)
	const saved = JSON.parse(readFileSync(file, "utf8")) as {
		readonly attr: { readonly durableObjectNamespaces: Readonly<Record<string, string>> }
		readonly bindings: ReadonlyArray<{
			readonly data: { readonly retiringClasses?: ReadonlyArray<{ readonly className: string }> }
		}>
	}
	return {
		namespaces: Object.keys(saved.attr.durableObjectNamespaces).toSorted(),
		retiring: saved.bindings.flatMap(({ data }) =>
			(data.retiringClasses ?? []).map(({ className }) => className),
		),
	}
}

it(
	"omits unused retiring classes on a fresh Worker and retains existing objects across restart",
	{ timeout: 240_000, tags: ["acceptance", "workflow-worker-retiring-classes"] },
	async ({ signal }) => {
		const retirement = "CHECKFU_TEST_RETIRE_COUNTER"
		try {
			vi.stubEnv(retirement, "true")
			const fresh = await start(signal)
			try {
				expect(stageInventory(fresh.stage)).toEqual({
					namespaces: ["CurrentCounter"],
					retiring: ["RetiringCounter"],
				})
				const write = await fetch(`${fresh.baseUrl}/current`, { method: "POST", signal })
				expect(write.status).toBe(200)
				expect(await write.json()).toEqual({ value: 1 })
				const missing = await fetch(`${fresh.baseUrl}/legacy`, { signal })
				expect(missing.status).toBe(404)
				await missing.body?.cancel()
			} finally {
				await fresh.stop()
			}

			vi.stubEnv(retirement, "false")
			let seeded = await start(signal)
			try {
				expect(stageInventory(seeded.stage).retiring).toEqual([])
				const write = await fetch(`${seeded.baseUrl}/legacy`, { method: "POST", signal })
				expect(write.status).toBe(200)
				expect(await write.json()).toEqual({ value: 1 })

				await seeded.crash()
				vi.stubEnv(retirement, "true")
				seeded = await start(signal, seeded.stage)
				expect(stageInventory(seeded.stage)).toEqual({
					namespaces: ["CurrentCounter", "RetiringCounter"],
					retiring: ["RetiringCounter"],
				})
				const retained = await fetch(`${seeded.baseUrl}/legacy`, { signal })
				expect(retained.status).toBe(200)
				expect(await retained.json()).toEqual({ value: 1 })
			} finally {
				await seeded.stop()
			}
		} finally {
			vi.unstubAllEnvs()
		}
	},
)
