import type { ExporterConfig } from "@checkfu/sdk/Traces"
import * as Context from "effect/Context"
import type * as Effect from "effect/Effect"

export class TraceTransport extends Context.Service<
	TraceTransport,
	{
		readonly sealTraceHeaders: (
			workspace: string,
			id: string,
			endpoint: string,
			headers: Readonly<Record<string, string>>,
		) => Effect.Effect<string | null>
		readonly sendTrace: (
			workspace: string,
			id: string,
			endpoint: string,
			sealed: string,
			body: string,
			protocol: ExporterConfig["protocol"],
		) => Effect.Effect<number | null>
	}
>()("@checkfu/api/TraceTransport") {}
