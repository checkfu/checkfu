import type { ExporterConfig } from "@checkfu/sdk/Traces"
import * as Context from "effect/Context"
import type * as Effect from "effect/Effect"
import type { CustodyRewrapDirection, CustodyValueRewrap } from "../Connection/CustodyCipher.ts"

export class TraceTransport extends Context.Service<
	TraceTransport,
	{
		readonly sealTraceHeaders: (
			workspace: string,
			id: string,
			endpoint: string,
			headers: Readonly<Record<string, string>>,
		) => Effect.Effect<string | null>
		readonly rewrapTraceHeaders: (
			workspace: string,
			id: string,
			endpoint: string,
			sealed: string,
			direction: CustodyRewrapDirection,
		) => Effect.Effect<CustodyValueRewrap>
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
