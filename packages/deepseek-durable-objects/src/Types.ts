import type { StreamChunk } from "@deepseek-ai/dsh-llm"
import type * as Schema from "effect/Schema"
import type { DeepSeekStorage } from "./Storage.ts"

export interface DeepSeekTurn {
	readonly operationId: string
	readonly provider: string
	readonly modelId: string
	readonly system: string | null
	readonly systemContext?: string
	readonly text: string
	readonly unpublishedOperationIds: ReadonlyArray<string>
}

interface TranscriptTurn {
	readonly turn: number
	readonly user: string
	readonly assistant: string
}

interface DeepSeekTool {
	readonly name: string
	readonly description: string
	readonly parameters: unknown
}

export interface DeepSeekToolCall {
	readonly id: string
	readonly name: string
	readonly arguments: Schema.JsonObject
}

type DeepSeekToolOutcome<Action> =
	| { readonly kind: "result"; readonly text: string; readonly isError: boolean }
	| { readonly kind: "paused"; readonly action: Action }

interface Preview {
	readonly text: (part: number, delta: string) => void
	readonly thinking: () => void
}

interface Usage {
	readonly input_tokens: number
	readonly output_tokens: number
	readonly cache_read_input_tokens: number
	readonly cache_creation_input_tokens: number
}

export type DeepSeekTurnOutcome<Action> =
	| {
			readonly kind: "finished"
			readonly text: string
			readonly startedAt?: number
			readonly outputLimited: boolean
			readonly usage: Usage
	  }
	| { readonly kind: "paused"; readonly calls: ReadonlyArray<Action>; readonly usage: Usage }
	| { readonly kind: "failed"; readonly usage?: Usage }
	| { readonly kind: "interrupted" | "missing-credentials" }

export interface DeepSeekSessionOptions<Request extends DeepSeekTurn, Action extends object> {
	readonly storage: DeepSeekStorage
	readonly sessionId: string
	readonly first: Request
	readonly publishedSeed?: ReadonlyArray<TranscriptTurn>
	readonly systemInstructions?: string
	readonly waitingForTool?: string
	readonly tools: {
		readonly list: (request: Request, signal: AbortSignal) => Promise<ReadonlyArray<DeepSeekTool>>
		readonly call: (
			request: Request,
			call: DeepSeekToolCall,
			signal: AbortSignal,
		) => Promise<DeepSeekToolOutcome<Action>>
	}
	readonly startPreview?: (operationId: string, timestamp: number) => Preview | undefined
	readonly apiKey: string | null
	readonly baseUrl: string | null
	readonly recordRequests?: (
		request: Request,
		active: () => boolean,
	) => (source: AsyncIterable<StreamChunk>) => AsyncIterable<StreamChunk>
}
