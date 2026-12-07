import { readFile } from "node:fs/promises"
import { parseProjectDocument } from "@checkfu/authoring/document"
import { CreateAutomationBody } from "@checkfu/sdk/Api"
import { Schema } from "effect"
import { expect, it } from "vitest"
import { creationRecipeIds, creationRecipes } from "../src/pages/AutomationWorkflowRecipes.ts"

it("publishes the same complete workflow recipes in the Dashboard and the YAML guide", async () => {
	const guide = await readFile(
		new URL("../../docs/guides/automation-workflow-recipes.mdx", import.meta.url),
		"utf8",
	)
	const doc = Schema.decodeUnknownSync(CreateAutomationBody)
	const documented = Array.from(guide.matchAll(/^```yaml\n([\s\S]*?)^```$/gmu), ([, yaml]) =>
		doc(parseProjectDocument(yaml ?? "", "mapping").body),
	)
	expect(documented).toEqual(creationRecipeIds.map((id) => doc(creationRecipes[id].document)))
})
