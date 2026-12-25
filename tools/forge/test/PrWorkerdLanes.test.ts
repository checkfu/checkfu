import { expect, it } from "vitest"
import { lanesFor } from "../src/PrWorkerdLanes.ts"

const names = (...changed: ReadonlyArray<string>) => lanesFor(changed).map(({ name }) => name)
const every = [
	"pi-and-bundle",
	"turn-budget",
	"container-proxy",
	"scripted-recovery-spend",
	"prompt-cache",
	"outbox-crash",
]

it("runs no lane for a change that no lane loads", () => {
	expect(
		names(
			"apps/cli/src/main.ts",
			"apps/docs/docs.json",
			"packages/sdk-python/checkfu/client.py",
			"release-notes/a-note.md",
		),
	).toEqual([])
})

it("runs the lane that starts the dashboard for a change to the dashboard", () => {
	expect(names("apps/app/src/main.tsx", "release-notes/a-note.md")).toEqual(["pi-and-bundle"])
	expect(names("packages/ui/src/theme-script.ts")).toEqual(["pi-and-bundle"])
})

it("runs every lane for any other change, also beside one that no lane loads", () => {
	for (const file of [
		"packages/pi/src/index.ts",
		"apps/cli/test/helpers/ProcessEnv.ts",
		"bun.lock",
		"tsconfig.base.json",
		".github/workflows/ci.yml",
		"a-new-directory/file.ts",
	]) {
		expect(names("apps/docs/docs.json", file), file).toEqual(every)
	}
	expect(names()).toEqual(every)
})
