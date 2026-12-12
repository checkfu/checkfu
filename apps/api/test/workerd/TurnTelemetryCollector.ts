import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import * as Schema from "effect/Schema"

const TelemetryObjectNameSchema = Schema.Literals(["SessionDO", "PiSession", "TenantDO"])
export type TelemetryObjectKey = typeof TelemetryObjectNameSchema.Type

const TelemetryEventSchema = Schema.Union([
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
}

export interface TurnTelemetrySnapshot {
	readonly objects: Readonly<Record<TelemetryObjectKey, ObjectSqlTotals>>
	readonly totalRpcCalls: number
	readonly rpcByEdge: Readonly<Record<string, number>>
	readonly rpcCalls: ReadonlyArray<RpcCallEntry>
}

export interface TurnTelemetryCollector {
	readonly url: string
	readonly reset: () => void
	readonly snapshot: () => TurnTelemetrySnapshot
	readonly close: () => Promise<void>
}

const emptyObjectTotals = () => ({
	rowsRead: 0,
	rowsWritten: 0,
	statements: 0,
	kvReads: 0,
	kvWrites: 0,
})

export const startTurnTelemetryCollector = async (): Promise<TurnTelemetryCollector> => {
	let objects: Record<TelemetryObjectKey, ReturnType<typeof emptyObjectTotals>> = {
		SessionDO: emptyObjectTotals(),
		PiSession: emptyObjectTotals(),
		TenantDO: emptyObjectTotals(),
	}
	let rpcCalls: Array<RpcCallEntry> = []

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
					if (event.kind === "sql") {
						const bucket = objects[event.object]
						bucket.rowsRead += event.rowsRead
						bucket.rowsWritten += event.rowsWritten
						bucket.statements += event.statements
					} else if (event.kind === "kv") {
						const bucket = objects[event.object]
						bucket.kvReads += event.reads
						bucket.kvWrites += event.writes
					} else {
						rpcCalls.push({ from: event.from, to: event.to, method: event.method })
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
		reset: () => {
			objects = {
				SessionDO: emptyObjectTotals(),
				PiSession: emptyObjectTotals(),
				TenantDO: emptyObjectTotals(),
			}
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
				objects: {
					SessionDO: { ...objects.SessionDO },
					PiSession: { ...objects.PiSession },
					TenantDO: { ...objects.TenantDO },
				},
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
