import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { expect, it } from "vitest"
import { NODE_FLOOR, repoRoot } from "./Build.ts"

const read = (path: string) => readFile(join(repoRoot, path), "utf8")

it("asks for the Node.js version the published packages are tested on", async () => {
	expect(await read(".github/workflows/npm-packages.yml")).toContain(`"node":"${NODE_FLOOR}"`)
	const accepted = [NODE_FLOOR, NODE_FLOOR.split(".")[0]]
	for (const page of [
		"README.md",
		"apps/api/public/SKILL.md",
		"apps/cli/README.md",
		"apps/docs/quickstart.mdx",
		"apps/docs/reference/cli.mdx",
		"apps/docs/reference/typescript-sdk.mdx",
		"apps/docs/self-hosting/deploy.mdx",
		"packages/sdk/README.md",
	]) {
		const stated = (await read(page)).match(/Node\.js `?(\d+(?:\.\d+)*)/)?.[1]
		expect(accepted, page).toContain(stated)
	}
})
