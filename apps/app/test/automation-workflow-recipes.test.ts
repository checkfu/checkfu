import { readFile } from "node:fs/promises"
import { runInNewContext } from "node:vm"
import { parseProjectDocument } from "@checkfu/authoring/document"
import { renderStartingMessage } from "@checkfu/domain/Automation"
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

const fitTranscripts = (content: string) => {
	const nodes = Schema.decodeSync(CreateAutomationBody)(creationRecipes.lessons.document).nodes
	const { recent, fit, curate } = nodes ?? {}
	if (recent?.type !== "sessions" || fit?.type !== "code" || curate?.type !== "agent") {
		throw new Error("The recipe reads Sessions, fits them and asks an Agent.")
	}
	const sessions = Array.from({ length: recent.limit }, (_session, index) => ({
		id: `sesn_${String(index).padStart(32, "0")}`,
		transcript: `${'\n"'.repeat(2044)}end-${index}!`,
	}))
	const current = content === "" ? {} : { content }
	const output: unknown = runInNewContext(`(() => {${fit.script}\n})()`, {
		nodes: { recent: { output: { sessions } }, current: { output: current } },
	})
	return { curate, current, output, sessions }
}

it("stops with what to do when the lessons leave no room for the Sessions", () => {
	expect(() => fitTranscripts("l".repeat(13_001))).toThrow("Shorten /lessons.md or lower limit.")
})

it.each([
	["no lessons yet", ""],
	["lessons over the length asked for", "l".repeat(13_000)],
])("fits ten full transcripts and %s into the curator's message", (_, content) => {
	const { curate, current, output, sessions } = fitTranscripts(content)
	const message = renderStartingMessage(
		curate.prompt ?? "",
		() => ({ type: "schedule", scheduled_at: null, source: null, event: null, body: null }),
		[
			{ node: "current", type: "memory", exit: "out", output: current },
			{
				node: "fit",
				type: "code",
				exit: "out",
				output: Schema.decodeUnknownSync(Schema.String)(output),
			},
		],
	)
	expect(message.ok).toBe(true)
	for (const index of sessions.keys()) {
		expect(message).toMatchObject({ text: expect.stringContaining(`end-${index}!`) })
	}
})

it("says which platform events start a recipe's runs", () => {
	expect(platformEventsSentence(["session.status_idled"])).toBe(
		"Runs when any Session in this workspace goes idle.",
	)
	expect(platformEventsSentence(["session.outputs_recorded"])).toBe(
		"Runs when a turn of any Session in this workspace saves files.",
	)
	expect(platformEventsSentence(["session.status_idled", "artifact.created"])).toBe(
		"Runs when any Session in this workspace goes idle or the artifact.created event happens.",
	)
})
