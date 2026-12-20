import { ApiAccess, CheckfuApi } from "@checkfu/sdk/Api"
import * as HttpApi from "effect/http-api/HttpApi"
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint"
import * as HttpApiGroup from "effect/http-api/HttpApiGroup"
import * as OpenApi from "effect/http-api/OpenApi"
import * as Schema from "effect/Schema"
import { describe, expect, it } from "vitest"
import { withAccess } from "../src/OpenApiExport.ts"

const ping = HttpApiEndpoint.get("ping", "/ping/:id", {
	params: { id: Schema.String },
	success: Schema.String,
})

describe("x-checkfu-access (KIR-879)", () => {
	it("stops the export when an operation declares nobody who may call it", () => {
		const api = HttpApi.make("fixture").add(HttpApiGroup.make("pings").add(ping))
		expect(() => withAccess(api, OpenApi.fromApi(api))).toThrow(
			"pings.ping declares no access. Annotate its group with ApiAccess in packages/sdk/src/Api.ts.",
		)
	})

	it("writes the callers an operation accepts onto it", () => {
		const api = HttpApi.make("fixture").add(
			HttpApiGroup.make("pings").add(ping).annotateEndpoints(ApiAccess, ["root_key", "named_key"]),
		)
		expect(withAccess(api, OpenApi.fromApi(api)).paths["/ping/{id}"]?.get).toMatchObject({
			"x-checkfu-access": { principals: ["root_key", "named_key"] },
		})
	})

	it("declares every Checkfu operation", () => {
		expect(() => withAccess(CheckfuApi, OpenApi.fromApi(CheckfuApi))).not.toThrow()
	})
})
