import { expect, it } from "vitest"
import { changesDashboard, lanesFor } from "../src/PrWorkerdLanes.ts"

const names = (...changed: ReadonlyArray<string>) => lanesFor(changed).map(({ name }) => name)
const every = ["pi-and-bundle", "short", "scripted-recovery-spend", "outbox-crash"]
const everyFile = [
	"ContainerStorageProxy.workerd.ts",
	"OutboxCrash.workerd.ts",
	"PiSession.workerd.ts",
	"PromptCache.workerd.ts",
	"ScriptedRecoverySpend.workerd.ts",
	"TurnBudget.workerd.ts",
]

it("runs no lane for a change that no lane loads", () => {
	expect(
		names(
			"apps/cli/src/a-file.ts",
			"apps/docs/a-page.mdx",
			"packages/sdk-python/checkfu/client.py",
			"release-notes/a-note.md",
			"tools/bench/a-benchmark.ts",
		),
	).toEqual([])
})

it("runs the lane that starts the dashboard for a change to the dashboard", () => {
	expect(names("apps/app/src/a-file.tsx", "release-notes/a-note.md")).toEqual(["pi-and-bundle"])
	expect(names("packages/ui/src/a-file.ts")).toEqual(["pi-and-bundle"])
})

it("runs the Dashboard's browser journeys only for a change to the Dashboard or to them", () => {
	for (const file of [
		"apps/app/src/a-file.ts",
		"apps/app/test/browser-a-page.test.ts",
		"packages/ui/src/a-file.ts",
		"tools/release/Journeys.ts",
	]) {
		expect(changesDashboard(["apps/docs/a-page.mdx", file]), file).toBe(true)
	}
	expect(changesDashboard(["apps/api/src/a-file.ts", "apps/docs/a-page.mdx"])).toBe(false)
})

it("runs only the lanes that load a changed test file", () => {
	expect(
		names(
			"apps/api/test/Api.sessions.test.ts",
			"apps/api/test/workerd/SelfHostedRunner.workerd.ts",
			"apps/cli/test/Cli.apply.test.ts",
			"packages/pi/test/PiModelRetry.test.ts",
			"apps/docs/a-page.mdx",
		),
	).toEqual([])
	expect(lanesFor(["apps/api/test/workerd/TurnBudget.workerd.ts"])).toEqual([
		{ name: "short", files: ["TurnBudget.workerd.ts"], machineImages: "false" },
	])
	expect(names("apps/cli/test/Cli.apply.test.ts", "apps/app/src/a-file.tsx")).toEqual([
		"pi-and-bundle",
	])
	expect(names("apps/cli/test/Cli.apply.test.ts", "packages/pi/src/index.ts")).toEqual(every)
})

it("runs every lane for any other change, also beside one that no lane loads", () => {
	for (const file of [
		"packages/pi/src/index.ts",
		"apps/cli/test/helpers/ProcessEnv.ts",
		"apps/cli/test/helpers/a-new-helper.ts",
		"apps/api/test/workerd/MachineImages.ts",
		"tools/release/Journeys.ts",
		"bun.lock",
		"tsconfig.base.json",
		".github/workflows/a-workflow.yml",
		"a-new-directory/file.ts",
	]) {
		expect(names("apps/docs/a-page.mdx", file), file).toEqual(every)
	}
	expect(names()).toEqual(every)
	expect(
		lanesFor([])
			.flatMap(({ files }) => files)
			.toSorted(),
	).toEqual(everyFile)
})
