import { createServer } from "node:http"
import type { AddressInfo } from "node:net"

/** One `lifecycleBoundary` call as the product code reported it. */
export interface BoundaryHit {
	readonly boundary: string
	readonly session_id: string
}

/** A remote call a fixture reported: a stopped turn, a discarded workspace or a published webhook. */
export interface TeardownReport {
	readonly kind: "interrupt" | "discard" | "webhook"
	readonly session_id: string
	readonly turn?: number
	readonly event_type?: string
}

/** The `occurrence`-th time (from 1) a session reaches a boundary. */
export interface BoundaryTarget extends BoundaryHit {
	readonly occurrence: number
}

const sameHit = (left: BoundaryHit, right: BoundaryHit) =>
	left.boundary === right.boundary && left.session_id === right.session_id

/**
 * The loopback server `CHECKFU_LIFECYCLE_KILL_URL` points at. It records every boundary the
 * product code reaches and leaves the request unanswered for the targets a test arms. That parks
 * the operation on open I/O, which workerd does not cancel as hung, until the test kills it.
 */
export const startKillSwitch = async () => {
	const hits: Array<BoundaryHit> = []
	const teardowns: Array<TeardownReport> = []
	let armed: Array<{ readonly target: BoundaryTarget; readonly held: () => void }> = []
	let seen: Array<BoundaryHit> = []
	const server = createServer((request, response) => {
		const chunks: Array<Buffer> = []
		request.on("data", (chunk: Buffer) => chunks.push(chunk))
		request.on("end", () => {
			const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown
			if (request.url === "/teardown") {
				teardowns.push(body as TeardownReport)
				response.end("ok")
				return
			}
			const hit = body as BoundaryHit
			hits.push(hit)
			seen.push(hit)
			const occurrence = seen.filter((other) => sameHit(other, hit)).length
			const match = armed.find(
				({ target }) => sameHit(target, hit) && target.occurrence === occurrence,
			)
			if (match === undefined) {
				response.end("go")
				return
			}
			match.held()
		})
	})
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject)
		server.listen(0, "127.0.0.1", resolve)
	})
	const { port } = server.address() as AddressInfo
	return {
		url: `http://127.0.0.1:${port}/boundary`,
		hits,
		/** Teardown calls fixtures reported; they outlive every kill, like the remote objects. */
		teardowns,
		/** The boundaries `sessionId` reached, in order, each with its occurrence number. */
		targetsFor: (sessionId: string): ReadonlyArray<BoundaryTarget> => {
			const own = hits.filter((hit) => hit.session_id === sessionId)
			return own.map((hit, index) => ({
				...hit,
				occurrence: own.slice(0, index + 1).filter((other) => sameHit(other, hit)).length,
			}))
		},
		/** Holds each target when reached; resolves once all of them are parked. */
		hold: (targets: ReadonlyArray<BoundaryTarget>): Promise<void> => {
			seen = []
			const parked = targets.map((target) => {
				const { promise, resolve } = Promise.withResolvers<void>()
				armed.push({ target, held: resolve })
				return promise
			})
			return Promise.all(parked).then(() => undefined)
		},
		/** Forgets armed targets and recorded hits, as after a restart. */
		reset: () => {
			armed = []
			seen = []
			hits.length = 0
		},
		close: () =>
			new Promise<void>((resolve) => {
				server.close(() => resolve())
				server.closeAllConnections()
			}),
	}
}

/** The running kill switch a crash test drives. */
export type KillSwitch = Awaited<ReturnType<typeof startKillSwitch>>
