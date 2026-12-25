import { readFile } from "node:fs/promises"
import { parseProjectDocument } from "@checkfu/authoring/document"
import { CreateAutomationBody } from "@checkfu/sdk/Api"
import { Schema } from "effect"
import { expect, it } from "vitest"
import { platformEventsSentence } from "../src/automation-labels.ts"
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

it("shows memory notes automations that the API takes, on a schedule and on an idle Session", async () => {
	const page = await readFile(
		new URL("../../docs/concepts/memory-stores.mdx", import.meta.url),
		"utf8",
	)
	const documented = Array.from(page.matchAll(/^```yaml\n([\s\S]*?)^```$/gmu), ([, yaml]) =>
		Schema.decodeUnknownSync(CreateAutomationBody, { onExcessProperty: "error" })(
			parseProjectDocument(yaml ?? "", "mapping").body,
		),
	)
	expect(documented).toMatchObject([
		{ schedule: { type: "cron" }, nodes: { notes: { type: "consolidate" } } },
		{
			platform_triggers: [{ event: "session.status_idled" }],
			nodes: { notes: { type: "consolidate" } },
		},
	])
})

it("says which platform events start a recipe's runs", () => {
	expect(platformEventsSentence(["session.status_idled"])).toBe(
		"Runs when any Session in this workspace goes idle.",
	)
	expect(platformEventsSentence(["session.status_idled", "artifact.created"])).toBe(
		"Runs when any Session in this workspace goes idle or the artifact.created event happens.",
	)
})
