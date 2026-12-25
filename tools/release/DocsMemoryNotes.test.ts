import { readFileSync } from "node:fs"
import { CreateAutomationBody } from "@checkfu/sdk/Api"
import * as Schema from "effect/Schema"
import { expect, it } from "vitest"
import { parse } from "yaml"

const page = readFileSync(
	new URL("../../apps/docs/concepts/memory-stores.mdx", import.meta.url),
	"utf8",
)

it("shows memory notes automations that the API takes, on a schedule and on an idle Session", () => {
	const documented = Array.from(page.matchAll(/^```yaml\n([\s\S]*?)^```$/gmu), ([, yaml]) =>
		Schema.decodeUnknownSync(CreateAutomationBody, { onExcessProperty: "error" })(
			parse(yaml ?? ""),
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
