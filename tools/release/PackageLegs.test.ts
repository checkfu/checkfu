import { expect, it } from "vitest"
import { affectedPackageLegs, packageLegs } from "./PackageLegs.ts"

const legs = (...tasks: Array<string>) =>
	affectedPackageLegs(JSON.stringify({ tasks: tasks.map((taskId) => ({ taskId })) }))

const jobs = (...tasks: Array<string>) => legs(...tasks).map(({ name }) => name)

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

it("leaves executable docs to the release suite only when that suite runs", () => {
	const rest = (...tasks: Array<string>) => legs(...tasks).find(({ name }) => name === "rest")
	expect(rest("@checkfu/release#test")).toMatchObject({ releaseIncludesDocs: true })
	expect(rest()).toMatchObject({ releaseIncludesDocs: false })
	expect(rest("@checkfu/release#transit", "@checkfu/release#test:package")).toMatchObject({
		releaseIncludesDocs: false,
	})
})

it("rejects an unreadable Turbo plan", () => {
	expect(() => affectedPackageLegs("{}")).toThrow()
})

it("runs the installed package suite alongside release tests only on pull requests and merge groups", () => {
	const release = legs().find(({ name }) => name === "release")
	expect(release).toMatchObject({ args: "test:package --filter=@checkfu/release" })
	expect(packageLegs.find(({ name }) => name === "release")).toMatchObject({
		args: "--filter=@checkfu/release",
	})
})
