import { apiSetup } from "@checkfu/integrations/api"
import { expect, it } from "vitest"
import { catalogApiPreset } from "../src/pages/CatalogApiPreset.ts"

it("lists only the operation documents the workflow catalog can import directly", () => {
	expect(catalogApiPreset("github", { source: "curated" })).toBeUndefined()
	expect(catalogApiPreset("stripe", { source: "curated" })).toMatchObject({ source: "json" })
	expect(catalogApiPreset("github")).toMatchObject({
		source: "url",
		address: apiSetup("github")?.documentUrl,
	})
})
