import { getSupportedThinkingLevels } from "@earendil-works/pi-ai"
import * as Schema from "effect/Schema"
import { expect, it } from "vitest"
import { effortsOf } from "../src/Pi/PiModelFacts.ts"
import { AgentEffort } from "../src/Protocol/ModelEffort.ts"
import { loadModelTables } from "../src/Providers/ModelTables.ts"
import { createProviderModels } from "../src/Providers/ProviderRegistry.ts"
import { allProviders } from "../src/Providers/Providers.ts"

it("tells a model's effort levels apart as the model library does", async () => {
	await loadModelTables(allProviders().map(({ id }) => id))
	const models = createProviderModels({ env: {} }).getModels()
	expect(models.length).toBeGreaterThan(50)
	expect(new Set(models.map((model) => effortsOf(model).length)).size).toBeGreaterThan(1)
	for (const model of models) {
		expect(effortsOf(model), model.id).toEqual(
			getSupportedThinkingLevels(model).filter(Schema.is(AgentEffort)),
		)
	}
})
