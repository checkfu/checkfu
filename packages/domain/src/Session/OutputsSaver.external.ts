import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import type { SessionId } from "./Session.id.ts"

export interface OutputsSaverService {
	readonly save: (args: {
		readonly session_id: SessionId
		readonly turn: number
		readonly replies_only?: true
	}) => Effect.Effect<void>
}

export class OutputsSaver extends Context.Service<OutputsSaver, OutputsSaverService>()(
	"@checkfu/domain/OutputsSaver",
) {
	static readonly toLayer = <E, R>(impl: Effect.Effect<OutputsSaverService, E, R>) =>
		Layer.effect(OutputsSaver, impl)
}

export const OutputsUnsaved = OutputsSaver.toLayer(Effect.succeed({ save: () => Effect.void }))
