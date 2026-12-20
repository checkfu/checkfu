import { readFile } from "node:fs/promises"
import { UpdateEnvironmentBody } from "@checkfu/sdk/Api"
import { expect, it } from "vitest"

it("describes an environment update with networking as replacing its config, as the route does", async () => {
	const guide = await readFile(
		new URL("../../apps/docs/concepts/environments.mdx", import.meta.url),
		"utf8",
	)
	const route = UpdateEnvironmentBody.fields.config.ast.annotations?.description
	expect(route).toContain("With networking, the configuration is replaced")
	expect(guide).toContain("With `networking`, `config` replaces the saved configuration")
	expect(guide).toContain(
		"Without `networking`, fields left out of `config` keep their saved values",
	)
	expect(guide).toContain("config: { ...environment.config, networking:")
})
