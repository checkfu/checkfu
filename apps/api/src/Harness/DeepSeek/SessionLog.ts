import type { Context } from "@deepseek-ai/cordis"
import type { DurableObjectState } from "@alchemy.run/cloudflare"
import { SessionLogOffset } from "@deepseek-ai/dsh-session"
import type { SessionEvent, SessionHeader, SessionId } from "@deepseek-ai/dsh-session"
import {
	SessionAlreadyExistsError,
	SessionAlreadyOwnedError,
	SessionHandleClosedError,
	SessionPersistence,
	SessionPersistenceNotFoundError,
	SessionPersistenceRevision,
	SessionReadOnlyError,
	assertContiguous,
	materializeAppendBatch,
	materializeCreateHeader,
} from "@deepseek-ai/dsh-session-persistence"
import type { SessionAccess, SessionHandle } from "@deepseek-ai/dsh-session-persistence"

type DurableStorage = DurableObjectState["Service"]["raw"]["storage"]
type Storage = Pick<DurableStorage, "list" | "sync" | "transactionSync"> & {
	readonly kv: Pick<DurableStorage["kv"], "get" | "put">
}
type LogHead = { readonly header: SessionHeader; readonly next: number }

const key = (id: SessionId) => `dsh-log:${id}`
const eventKey = (id: SessionId, index: number) => `dsh-event:${id}:${index}`
const stat = (head: LogHead) => ({
	header: head.header,
	revision: SessionPersistenceRevision(String(head.next)),
	eventCount: head.next,
})

export const durableSessionLog = (storage: Storage) => {
	const readHead = (id: SessionId) => storage.kv.get<LogHead>(key(id))
	const owners = new Set<SessionId>()
	const writeFailures = new Map<SessionId, unknown>()
	const store = (id: SessionId, events: ReadonlyArray<SessionEvent>) => {
		const batch = materializeAppendBatch(events)
		storage.transactionSync(() => {
			const head = readHead(id)
			if (head === undefined) {
				throw new SessionPersistenceNotFoundError(id)
			}
			assertContiguous(id, batch, head.next)
			for (const event of batch) {
				storage.kv.put(eventKey(id, event.seq), event)
			}
			storage.kv.put(key(id), { header: head.header, next: head.next + batch.length })
		})
	}
	const flush = async () => {
		if (writeFailures.size > 0) {
			throw new AggregateError([...writeFailures.values()], "DeepSeek session event write failed.")
		}
		await storage.sync()
	}
	const open = (header: SessionHeader, access: SessionAccess): SessionHandle => {
		const id = header.id
		if (access === "write") {
			if (owners.has(id)) {
				throw new SessionAlreadyOwnedError(id)
			}
			owners.add(id)
		}
		let closed = false
		const check = (operation: string, signal?: AbortSignal) => {
			signal?.throwIfAborted()
			if (closed) {
				throw new SessionHandleClosedError(id, operation)
			}
			if (operation !== "read" && access !== "write") {
				throw new SessionReadOnlyError(id, operation)
			}
		}
		const close = async () => {
			if (!closed && access === "write") {
				owners.delete(id)
				writeFailures.delete(id)
			}
			closed = true
		}
		return {
			id,
			header,
			access,
			inheritedEventCount: SessionLogOffset(0),
			read: async (offset = 0, length = -1, options) => {
				check("read", options?.signal)
				const head = readHead(id)
				if (head === undefined) {
					throw new SessionPersistenceNotFoundError(id)
				}
				const end = length === -1 ? head.next : Math.min(head.next, offset + length)
				const events: Array<SessionEvent> = []
				for (let index = offset; index < end; index++) {
					const event = storage.kv.get<SessionEvent>(eventKey(id, index))
					if (event === undefined) {
						throw new Error("DeepSeek session log has a gap.")
					}
					events.push(event)
				}
				return { events, eventState: "detached" }
			},
			append: async (events, options) => {
				check("append", options?.signal)
				store(id, events)
			},
			flush: async (options) => {
				check("flush", options?.signal)
				await flush()
			},
			close,
			[Symbol.asyncDispose]: close,
		}
	}
	return class DurableSessionLog extends SessionPersistence {
		static readonly inject = ["sessions"]

		constructor(ctx: Context) {
			super(ctx)
			ctx.on("session/event", (session, event) => {
				if (owners.has(session.id) && !writeFailures.has(session.id)) {
					try {
						store(session.id, [event])
					} catch (error) {
						writeFailures.set(session.id, error)
					}
				}
			})
			ctx.on("session/flush", () => flush())
		}
		async create(header: SessionHeader, options?: Parameters<SessionPersistence["create"]>[1]) {
			options?.signal?.throwIfAborted()
			if (header.isSeeded || (options?.inheritedEventCount ?? 0) !== 0) {
				throw new Error("Checkfu's DeepSeek runtime does not create forked sessions.")
			}
			if (readHead(header.id) !== undefined) {
				throw new SessionAlreadyExistsError(header.id)
			}
			const copy = materializeCreateHeader(header)
			storage.kv.put(key(copy.id), { header: copy, next: 0 })
			return open(copy, "write")
		}
		async open(
			id: SessionId,
			access: SessionAccess,
			options?: Parameters<SessionPersistence["open"]>[2],
		) {
			options?.signal?.throwIfAborted()
			const head = readHead(id)
			if (head === undefined) {
				throw new SessionPersistenceNotFoundError(id)
			}
			return open(head.header, access)
		}
		async flush() {
			await flush()
		}
		async stat(id: SessionId, options?: Parameters<SessionPersistence["stat"]>[1]) {
			options?.signal?.throwIfAborted()
			const head = readHead(id)
			return head === undefined ? undefined : stat(head)
		}
		async list(options?: Parameters<SessionPersistence["list"]>[0]) {
			options?.signal?.throwIfAborted()
			const rows = await storage.list<LogHead>({ prefix: "dsh-log:" })
			return [...rows.values()].map(stat)
		}
	}
}
