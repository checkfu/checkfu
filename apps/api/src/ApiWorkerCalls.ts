import * as Workers from "@alchemy.run/cloudflare/Workers"
import { RuntimeContext } from "alchemy/RuntimeContext"
import * as Effect from "effect/Effect"
import { calledBy } from "./Api.ts"
import type { ApiCaller, ApiShape } from "./Api.ts"
import { SessionArtifactAccess } from "./SessionArtifactAccess.ts"
import { SessionMemoryAccess } from "./SessionMemoryAccess.ts"
import type { SessionArtifactCalls } from "./Workspace/SessionArtifacts.ts"
import type { SessionMemoryCalls } from "./Workspace/SessionMemory.ts"

export const makeApiWorkerCalls = Effect.gen(function* () {
	const runtime = yield* Workers.Worker
	const memory = yield* SessionMemoryAccess
	const artifacts = yield* SessionArtifactAccess
	const from =
		(caller: ApiCaller) =>
		<A, E>(call: Effect.Effect<A, E>) =>
			calledBy(caller)(call).pipe(Effect.provideService(RuntimeContext, runtime))
	const fromHarness = from("harness")
	const mountCall = <A, E>(call: Effect.Effect<A, E>) => fromHarness(Effect.orDie(call))
	const sessionMounts: Pick<
		ApiShape,
		keyof typeof SessionMemoryCalls | keyof typeof SessionArtifactCalls
	> = {
		memoryMounts: (sessionId) => mountCall(memory.memoryMounts(sessionId)),
		memoryList: (sessionId, name) => mountCall(memory.memoryList(sessionId, name)),
		memoryStat: (sessionId, name, path) => mountCall(memory.memoryStat(sessionId, name, path)),
		memoryRead: (sessionId, name, path) => mountCall(memory.memoryRead(sessionId, name, path)),
		memoryReadRange: (sessionId, name, path, range) =>
			mountCall(memory.memoryReadRange(sessionId, name, path, range)),
		memoryWrite: (sessionId, name, path, content, exclusive, storeId) =>
			mountCall(memory.memoryWrite(sessionId, name, path, content, exclusive, storeId)),
		memoryReplace: (sessionId, name, path, content, expected, storeId) =>
			mountCall(memory.memoryReplace(sessionId, name, path, content, expected, storeId)),
		memoryRemove: (sessionId, name, path, expected, storeId) =>
			mountCall(memory.memoryRemove(sessionId, name, path, expected, storeId)),
		artifactMounts: (sessionId) => mountCall(artifacts.artifactMounts(sessionId)),
		artifactFiles: (sessionId, mountPath, path) =>
			mountCall(artifacts.artifactFiles(sessionId, mountPath, path)),
		artifactRead: (sessionId, mountPath, path, offset, length) =>
			mountCall(artifacts.artifactRead(sessionId, mountPath, path, offset, length)),
	}
	return { from, sessionMounts }
})
