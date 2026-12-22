import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import * as Schema from "effect/Schema"

const TelemetryObjectNameSchema = Schema.Literals([
	"SessionDO",
	"PiSession",
	"TenantDO",
	"AutomationDO",
	"AutomationRunDO",
])
export type TelemetryObjectKey = typeof TelemetryObjectNameSchema.Type
export type TurnObjectKey = "SessionDO" | "PiSession" | "TenantDO"
const TURN_OBJECTS: ReadonlyArray<TurnObjectKey> = ["SessionDO", "PiSession", "TenantDO"]

const TenantTiming = Schema.Struct({
	role: Schema.Literals(["directory", "tenant"]),
	durationMs: Schema.Finite,
})
const Activation = Schema.Struct({
	kind: Schema.Literal("activation"),
	object: TelemetryObjectNameSchema,
	firstInIsolate: Schema.Boolean,
})
const TelemetryEventSchema = Schema.Union([
	Activation,
	Schema.Struct({
		kind: Schema.Literal("sql"),
		object: TelemetryObjectNameSchema,
		rowsRead: Schema.Finite,
		rowsWritten: Schema.Finite,
		statements: Schema.Finite,
	}),
	Schema.Struct({
		kind: Schema.Literal("kv"),
		object: TelemetryObjectNameSchema,
		reads: Schema.Finite,
		writes: Schema.Finite,
	}),
	Schema.Struct({
		kind: Schema.Literal("rpc"),
		from: Schema.String,
		to: Schema.String,
		method: Schema.String,
		tenant: Schema.optionalKey(TenantTiming),
	}),
])

const TelemetryBatchSchema = Schema.fromJsonString(
	Schema.Struct({
		events: Schema.Array(TelemetryEventSchema),
	}),
)
const decodeBatch = Schema.decodeUnknownOption(TelemetryBatchSchema)

export interface ObjectSqlTotals {
	readonly rowsRead: number
	readonly rowsWritten: number
	readonly statements: number
	readonly kvReads: number
	readonly kvWrites: number
}

export interface RpcCallEntry {
	readonly from: string
	readonly to: string
	readonly method: string
	readonly tenant?: typeof TenantTiming.Type
}

export interface TurnTelemetrySnapshot<K extends TelemetryObjectKey = TurnObjectKey> {
	readonly objects: Readonly<Record<K, ObjectSqlTotals>>
	readonly totalRpcCalls: number
	readonly rpcByEdge: Readonly<Record<string, number>>
	readonly rpcCalls: ReadonlyArray<RpcCallEntry>
}

export interface TurnTelemetryCollector<K extends TelemetryObjectKey = TurnObjectKey> {
	readonly url: string
	readonly reset: () => void
	readonly takeActivations: () => ReadonlyArray<typeof Activation.Type>
	readonly snapshot: () => TurnTelemetrySnapshot<K>
	readonly close: () => Promise<void>
}

const emptyObjectTotals = () => ({
	rowsRead: 0,
	rowsWritten: 0,
	statements: 0,
	kvReads: 0,
	kvWrites: 0,
})

export const startTurnTelemetryCollector = async <K extends TelemetryObjectKey = TurnObjectKey>(
	tracked: ReadonlyArray<K> = TURN_OBJECTS as ReadonlyArray<K>,
): Promise<TurnTelemetryCollector<K>> => {
	const emptyObjects = () =>
		Object.fromEntries(tracked.map((name) => [name, emptyObjectTotals()])) as Record<
			K,
			ReturnType<typeof emptyObjectTotals>
		>
	const bucketFor = (name: TelemetryObjectKey) =>
		(objects as Partial<Record<TelemetryObjectKey, ReturnType<typeof emptyObjectTotals>>>)[name]
	let objects = emptyObjects()
	let rpcCalls: Array<RpcCallEntry> = []
	const activations: Array<typeof Activation.Type> = []

	const server = createServer((req, res) => {
		const chunks: Array<Buffer> = []
		req.on("data", (chunk: Buffer) => {
			chunks.push(chunk)
		})
		req.on("end", () => {
			const raw = Buffer.concat(chunks).toString("utf8")
			const parsed = decodeBatch(raw)
			if (parsed._tag === "Some") {
				for (const event of parsed.value.events) {
					if (event.kind === "activation") {
						activations.push(event)
					} else if (event.kind === "sql") {
						const bucket = bucketFor(event.object)
						if (bucket === undefined) {
							continue
						}
						bucket.rowsRead += event.rowsRead
						bucket.rowsWritten += event.rowsWritten
						bucket.statements += event.statements
					} else if (event.kind === "kv") {
						const bucket = bucketFor(event.object)
						if (bucket === undefined) {
							continue
						}
						bucket.kvReads += event.reads
						bucket.kvWrites += event.writes
					} else {
						const { from, to, method, tenant } = event
						rpcCalls.push({ from, to, method, ...(tenant === undefined ? {} : { tenant }) })
					}
				}
			}
			res.writeHead(204)
			res.end()
		})
	})

	await new Promise<void>((resolve, reject) => {
		server.once("error", reject)
		server.listen(0, "127.0.0.1", () => {
			server.off("error", reject)
			resolve()
		})
	})
	const address = server.address() as AddressInfo

	return {
		url: `http://127.0.0.1:${address.port}/telemetry`,
		takeActivations: () => activations.splice(0),
		reset: () => {
			objects = emptyObjects()
			rpcCalls = []
		},
		snapshot: () => {
			const edgeCounts = new Map<string, number>()
			for (const call of rpcCalls) {
				const key = `${call.from}->${call.to}.${call.method}`
				edgeCounts.set(key, (edgeCounts.get(key) ?? 0) + 1)
			}
			const rpcByEdge = Object.fromEntries(
				[...edgeCounts.entries()].sort(([a], [b]) => a.localeCompare(b)),
			)
			return {
				objects: Object.fromEntries(tracked.map((name) => [name, { ...objects[name] }])) as Record<
					K,
					ObjectSqlTotals
				>,
				totalRpcCalls: rpcCalls.length,
				rpcByEdge,
				rpcCalls: [...rpcCalls],
			}
		},
		close: () =>
			new Promise<void>((resolve, reject) => {
				server.close((err) => (err ? reject(err) : resolve()))
			}),
	}
}
