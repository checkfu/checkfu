import assert from "node:assert/strict"

import { apiSetup } from "@checkfu/integrations/api"
import { catalogByKind } from "@checkfu/integrations/catalog"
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

it("projects the selected catalog action without importing a vendor's entire OpenAPI document", () => {
	const target = catalogApiPreset("github", { source: "curated", action: "create_issue" })
	expect(target).toMatchObject({ source: "json", address: "", operationIds: "create_issue" })
	assert.ok(target)
	expect(JSON.parse(target.json)).toMatchObject({
		paths: { "/repos/{owner}/{repo}/issues": { post: { operationId: "create_issue" } } },
	})
	expect(catalogApiPreset("slack", { source: "curated", action: "send_message" })).toMatchObject({
		source: "json",
		operationIds: "send_message",
	})
	expect(catalogApiPreset("github", { source: "curated", action: "unavailable" })).toBeUndefined()
})

it("can use every linked catalog document even where curated actions are available", () => {
	const linked = catalogByKind.connector.flatMap(({ id }) => {
		const setup = apiSetup(id)
		return setup === null || setup.documentUrl === null ? [] : [{ id, ...setup }]
	})
	expect(linked.some(({ documentOperations }) => documentOperations !== undefined)).toBe(true)
	expect(linked.some(({ documentOperations }) => documentOperations === undefined)).toBe(true)
	expect(linked.some(({ id }) => catalogApiPreset(id)?.source === "json")).toBe(true)
	for (const { id, documentUrl, documentOperations } of linked) {
		expect(catalogApiPreset(id, { source: "linked" }), id).toMatchObject({
			name: id,
			source: "url",
			address: documentUrl,
			json: "",
			operationIds: documentOperations?.join(", ") ?? "",
		})
	}
})
