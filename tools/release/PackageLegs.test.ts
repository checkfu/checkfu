import { expect, it } from "vitest"
import { affectedPackageLegs, packageLegs } from "./PackageLegs.ts"

const jobs = (...tasks: Array<string>) =>
	affectedPackageLegs(JSON.stringify({ tasks: tasks.map((taskId) => ({ taskId })) })).map(
		({ name }) => name,
	)

it("preserves Bun, Python and documentation checks even when Turbo has no package tests", () => {
	expect(jobs()).toEqual(["api", "release", "rest"])
	expect(jobs("@checkfu/api#transit", "@checkfu/bench#test")).toEqual(jobs())
})

it("selects both API shards and the dashboard for their respective affected tasks", () => {
	expect(jobs("@checkfu/api#test")).toEqual(["api", "api-2", "release", "rest"])
	expect(jobs("@checkfu/app#test")).toEqual(["api", "release", "app", "rest"])
	expect(jobs("@checkfu/api#test", "@checkfu/app#test")).toEqual(
		packageLegs.map(({ name }) => name),
	)
})

it("rejects an unreadable Turbo plan", () => {
	expect(() => affectedPackageLegs("{}")).toThrow()
})
