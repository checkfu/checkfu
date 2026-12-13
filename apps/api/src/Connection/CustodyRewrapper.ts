import * as Context from "effect/Context"
import type * as Effect from "effect/Effect"
import type { CustodyRewrapDirection, CustodyRewrapResult } from "./CustodyCipher.ts"

export class CustodyRewrapper extends Context.Service<
	CustodyRewrapper,
	{
		readonly vault: (
			vaultId: string,
			direction: CustodyRewrapDirection,
		) => Effect.Effect<CustodyRewrapResult>
		readonly session: (
			sessionId: string,
			direction: CustodyRewrapDirection,
		) => Effect.Effect<CustodyRewrapResult>
	}
>()("@checkfu/api/CustodyRewrapper") {}
