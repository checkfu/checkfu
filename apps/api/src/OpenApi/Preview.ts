import { OpenApiToolset } from "@checkfu/sdk/Schemas"
import * as Schema from "effect/Schema"

export const OpenApiPreview = Schema.Union([
	Schema.Struct({ ok: Schema.Literal(true), toolset: OpenApiToolset }),
	Schema.Struct({
		ok: Schema.Literal(false),
		status: Schema.Literals([400, 503]),
		message: Schema.String,
	}),
])
