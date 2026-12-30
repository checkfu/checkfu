import { subscribe, unsubscribe } from "node:diagnostics_channel"
import type { WorkerOutput } from "./FailureTail.ts"

const KEPT_NOTES = 50
const LINES_BEFORE = 20
const LINES_AFTER = 40

interface RequestNote {
	readonly text: string
	readonly worker?: { readonly output: WorkerOutput; readonly from: number }
}

interface Connection {
	readonly openedAt: number
	requests: number
	idleSince: number
}

interface FetchRequest {
	readonly origin: string
	readonly method: string
	readonly path: string
}

interface FetchSocket {
	readonly remoteAddress?: string
}

interface FetchFailure {
	readonly name: string
	readonly code?: string
	readonly syscall?: string
}

interface Sent {
	readonly line: string
	readonly connection: Connection
}

const hasRequest = (value: unknown): value is { readonly request: FetchRequest } =>
	typeof value === "object" &&
	value !== null &&
	"request" in value &&
	typeof value.request === "object" &&
	value.request !== null &&
	"method" in value.request &&
	"origin" in value.request &&
	"path" in value.request

const hasSocket = (value: unknown): value is { readonly socket: FetchSocket } =>
	typeof value === "object" &&
	value !== null &&
	"socket" in value &&
	typeof value.socket === "object" &&
	value.socket !== null

const hasResponse = (
	value: unknown,
): value is { readonly response: { readonly statusCode: number } } =>
	typeof value === "object" &&
	value !== null &&
	"response" in value &&
	typeof value.response === "object" &&
	value.response !== null &&
	"statusCode" in value.response

const hasError = (value: unknown): value is { readonly error: FetchFailure } =>
	typeof value === "object" && value !== null && "error" in value && value.error instanceof Error

// A path can hold the address of an endpoint, which is a secret, so only plain words are written.
export const pathWords = (target: string) =>
	(target.split("?")[0] ?? "")
		.split("/")
		.map((segment) => (/^(?:v\d|[a-z_-]{0,24})$/u.test(segment) ? segment : "*"))
		.join("/")

const seconds = (milliseconds: number) => `${(milliseconds / 1000).toFixed(2)} s`

export const makeRequestNotes = (outputs: ReadonlySet<WorkerOutput>) => {
	const notes: Array<RequestNote> = []
	const add = (note: RequestNote) => {
		notes.push(note)
		if (notes.length > KEPT_NOTES) {
			notes.shift()
		}
	}
	return {
		add,
		// Node's own fetch reports each request on these channels.
		watch: () => {
			notes.length = 0
			const connections = new WeakMap<FetchSocket, Connection>()
			const sent = new WeakMap<FetchRequest, Sent>()

			const connectionOf = (socket: FetchSocket) => {
				const known = connections.get(socket)
				if (known !== undefined) {
					return known
				}
				const now = performance.now()
				const opened = { openedAt: now, requests: 0, idleSince: now }
				connections.set(socket, opened)
				return opened
			}

			const subscriptions = new Map<string, (message: unknown) => void>()
			const listen = (name: string, listener: (message: unknown) => void) => {
				subscribe(name, listener)
				subscriptions.set(name, listener)
			}

			listen("undici:client:connected", (message) => {
				if (hasSocket(message)) {
					connectionOf(message.socket)
				}
			})
			listen("undici:client:sendHeaders", (message) => {
				if (!hasRequest(message) || !hasSocket(message)) {
					return
				}
				const { request, socket } = message
				const now = performance.now()
				const connection = connectionOf(socket)
				sent.set(request, {
					connection,
					line: `${request.method} ${request.origin}${pathWords(request.path)} on a connection ${seconds(now - connection.openedAt)} old, idle for ${seconds(now - connection.idleSince)}, after ${connection.requests} earlier requests`,
				})
				connection.requests++
				connection.idleSince = now
			})
			listen("undici:request:trailers", (message) => {
				const known = hasRequest(message) ? sent.get(message.request) : undefined
				if (known !== undefined) {
					known.connection.idleSince = performance.now()
				}
			})
			listen("undici:request:headers", (message) => {
				if (!hasRequest(message) || !hasResponse(message)) {
					return
				}
				const { request, response } = message
				const known = sent.get(request)
				if (known === undefined || response.statusCode < 500) {
					return
				}
				const output = [...outputs].find(({ url }) => url === request.origin)
				add({
					text: `the server answered ${response.statusCode}: ${known.line}`,
					...(output === undefined ? {} : { worker: { output, from: output.logs.length } }),
				})
			})
			listen("undici:request:error", (message) => {
				if (!hasRequest(message) || !hasError(message)) {
					return
				}
				const { request, error } = message
				const known = sent.get(request)
				// A page that is left gives its requests up.
				if (known === undefined || error.name === "AbortError") {
					return
				}
				const cause = [error.code ?? error.name, error.syscall].filter(Boolean).join(" ")
				add({ text: `no answer (${cause}): ${known.line}` })
			})
			return () => {
				for (const [name, listener] of subscriptions) {
					unsubscribe(name, listener)
				}
			}
		},
		// Every test starts without notes; one that failed prints its own first.
		report: (failedTest: string | undefined, write: (message: string) => void) => {
			const kept = notes.splice(0)
			if (failedTest === undefined || kept.length === 0) {
				return
			}
			const lines = kept.flatMap(({ text, worker }) => [
				text,
				...(worker === undefined
					? []
					: [
							"  the Worker's output around it:",
							...worker.output.logs
								.slice(Math.max(0, worker.from - LINES_BEFORE), worker.from + LINES_AFTER)
								.join("")
								.split(/\r?\n/u)
								.filter((line) => line !== "")
								.map((line) => `  | ${line}`),
						]),
			])
			write(
				`\n--- Failed requests of failed test "${failedTest}" (last ${kept.length}) ---\n${lines.join("\n")}\n--- end of failed requests ---\n`,
			)
		},
	}
}
