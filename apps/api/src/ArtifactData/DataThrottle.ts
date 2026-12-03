import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as NetAddress from "effect/net/NetAddress"
import * as Option from "effect/Option"
import * as Result from "effect/Result"

export const DATA_CALLS_PER_MINUTE_PER_CALLER = 120
export const DATA_CALLS_PER_MINUTE_PER_ARTIFACT = 1200
export const DATA_THROTTLE_PERIOD_SECONDS = 60

export type DataCallKind = "read" | "write"

export interface DataThrottleService {
	readonly admit: (artifactId: string, caller: string, kind: DataCallKind) => Effect.Effect<boolean>
}

export class DataThrottle extends Context.Service<DataThrottle, DataThrottleService>()(
	"@checkfu/api/DataThrottle",
) {}

export const callerNetwork = (caller: string): string => {
	const parsed = NetAddress.ipFromString(caller)
	if (Result.isFailure(parsed)) {
		return caller
	}
	const address = parsed.success
	if (NetAddress.isIpv4Address(address)) {
		return NetAddress.formatIp(address)
	}
	const mapped = NetAddress.fromIpv4Mapped(address)
	if (Option.isSome(mapped)) {
		return NetAddress.formatIp(mapped.value)
	}
	return NetAddress.ipv6ToSegments(address)
		.slice(0, 4)
		.map((segment) => segment.toString(16))
		.join(":")
}

export const callerKey = (artifactId: string, caller: string) =>
	`${artifactId}:${callerNetwork(caller)}`

export const artifactKey = (artifactId: string, kind: DataCallKind) => `${artifactId}:${kind}`

export const dataThrottleForWorker = (
	workerName: string,
	allowCaller: (key: string) => Effect.Effect<boolean>,
	allowArtifact: (key: string) => Effect.Effect<boolean>,
): DataThrottleService => {
	const scoped = (key: string) => JSON.stringify([workerName, key])
	return {
		admit: (artifactId, caller, kind) =>
			Effect.flatMap(allowCaller(scoped(callerKey(artifactId, caller))), (admitted) =>
				admitted ? allowArtifact(scoped(artifactKey(artifactId, kind))) : Effect.succeed(false),
			),
	}
}

const counter = (limit: number) => {
	const counts = new Map<string, number>()
	let window: number | undefined
	return (key: string, currentWindow: number) => {
		if (currentWindow !== window) {
			counts.clear()
			window = currentWindow
		}
		const used = (counts.get(key) ?? 0) + 1
		counts.set(key, used)
		return used <= limit
	}
}

export const makeDataThrottleMemory = (nowMillis = Clock.currentTimeMillis) => {
	const withinCaller = counter(DATA_CALLS_PER_MINUTE_PER_CALLER)
	const withinArtifact = counter(DATA_CALLS_PER_MINUTE_PER_ARTIFACT)
	return {
		layer: Layer.succeed(DataThrottle, {
			admit: (artifactId, caller, kind) =>
				Effect.map(nowMillis, (millis) => {
					// The in-memory fixture uses fixed windows aligned to the clock epoch.
					const window = Math.floor(millis / (DATA_THROTTLE_PERIOD_SECONDS * 1000))
					return (
						withinCaller(callerKey(artifactId, caller), window) &&
						withinArtifact(artifactKey(artifactId, kind), window)
					)
				}),
		}),
	}
}
