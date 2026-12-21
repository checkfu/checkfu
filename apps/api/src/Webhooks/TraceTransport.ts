import * as Context from "effect/Context"
import type * as Effect from "effect/Effect"
import type { HarnessCallFailed } from "../HarnessCall.ts"

export class TraceTransport extends Context.Service<
	TraceTransport,
	{
		readonly sealTraceHeaders: (
			workspace: string,
			id: string,
			endpoint: string,
			headers: Readonly<Record<string, string>>,
		) => Effect.Effect<string | null, HarnessCallFailed>
		readonly sendTrace: (
			workspace: string,
			id: string,
			endpoint: string,
			sealed: string,
			body: string,
		) => Effect.Effect<number | null, HarnessCallFailed>
	}
>()("@checkfu/api/TraceTransport") {}
