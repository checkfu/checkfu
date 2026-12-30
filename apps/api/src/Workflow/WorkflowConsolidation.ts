import { WorkflowResourceRefused } from "@checkfu/domain/Automation"
import type { WorkflowModelRefused } from "@checkfu/domain/Automation"
import { MemoryId, MemoryStoreId } from "@checkfu/domain/Memory"
import { SessionId } from "@checkfu/domain/Session"
import {
	MAX_AUTOMATION_DECISION_INPUT_BYTES,
	MAX_MEMORIES_PER_STORE,
	MAX_MEMORY_CONTENT_BYTES,
} from "@checkfu/sdk/Schemas"
import type { AutomationNode, WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Digest from "effect/crypto/Digest"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { mergeThreeWay } from "../Memory/ThreeWayMerge.ts"
import {
	MemoryVersions,
	automationRunAuthor,
	eraseMemoryVersions,
	isReservedMemoryPath,
} from "../MemoryAccess.ts"
import { measureContent, memoryIdOf } from "../MemoryIdentity.ts"
import { RepoClient } from "../Repo/RepoClient.ts"
import { SessionClient } from "../Session/SessionClient.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import type {
	TenantConsolidationMark,
	TenantMemoryRecord,
	TenantMemoryWritePrecondition,
} from "../Tenant/TenantResourceStore.ts"
import type { ConsolidationCheckpoint } from "./AutomationRunRecords.ts"
import { WorkflowSessionAccess } from "./WorkflowSessions.ts"

type ConsolidateNode = Extract<AutomationNode, { readonly type: "consolidate" }>

/** One model reply and what the provider billed for it. */
export interface ConsolidationReply {
	readonly text: string
	readonly unpriced: boolean
	readonly cost_micro_usd: number
	readonly input_tokens: number
	readonly output_tokens: number
}

/** How a consolidation step ended, and what it read and spent. */
export interface ConsolidationResult {
	readonly exit: "out" | "none" | "conflict"
	readonly output: {
		readonly chunks: number
		readonly sessions: number
		readonly cost_micro_usd: number
		readonly stopped: "caught_up" | "budget" | "conflict"
	}
	readonly input_tokens: number
	readonly output_tokens: number
}

const SOURCES_PER_CHUNK = 20
const EVENTS_PER_PAGE = 50
// The words around the notes and transcripts, kept well under what they take.
const PROMPT_OVERHEAD_BYTES = 2048
const MIN_TRANSCRIPT_BYTES = 4096
const MESSAGE_TYPES = ["user.message", "agent.message"]

const utf8 = new TextEncoder()
const bytesOf = (text: string) => utf8.encode(text).byteLength

const refuse = (error_type: string, message: string) =>
	WorkflowResourceRefused.make({ error_type, message, unrecoverable: false })
const unavailable = refuse(
	"workflow_resource_unavailable",
	"Choose an active Agent and an active Memory store in this workspace.",
)
const notesTooLarge = refuse(
	"workflow_consolidation_notes_too_large",
	"The notes file leaves no room for transcripts in a model prompt.",
)
const memoryFailed = refuse("workflow_memory_unavailable", "The notes file could not be written.")

const MessagePayload = Schema.fromJsonString(
	Schema.Struct({ content: Schema.Array(Schema.Struct({ text: Schema.String })) }),
)
const decodeMessagePayload = Schema.decodeUnknownOption(MessagePayload)

const messageLine = (type: string, payloadJson: string): string | null => {
	const payload = Option.getOrUndefined(decodeMessagePayload(payloadJson))
	if (payload === undefined) {
		return null
	}
	const text = payload.content.map((block) => block.text).join("\n")
	return `${type === "user.message" ? "User" : "Agent"}: ${text}`
}

const foldPrompt = (notes: string, transcripts: string) =>
	[
		"You keep the notes an agent reads before each of its sessions.",
		"Below are the current notes, then what was said in sessions since they were last updated.",
		"Add what a later session should know: decisions, facts about the people and the work, and mistakes not to repeat. Keep what is still true, change what the sessions show is wrong, and leave out greetings and one-off details.",
		"Reply with the whole updated notes file and nothing else, in Markdown, under 1,500 words.",
		"",
		"<notes>",
		notes,
		"</notes>",
		"",
		"<sessions>",
		transcripts,
		"</sessions>",
	].join("\n")

const mergePrompt = (base: string, ours: string, theirs: string) =>
	[
		"Two edits were made to the same notes file at once, and they overlap.",
		"Merge them into one notes file that keeps every fact from both edits; when they disagree, keep the person's edit.",
		"Reply with the whole merged notes file and nothing else.",
		"",
		"<before>",
		base,
		"</before>",
		"",
		"<edit by the consolidation job>",
		ours,
		"</edit by the consolidation job>",
		"",
		"<edit by a person>",
		theirs,
		"</edit by a person>",
	].join("\n")

/**
 * Folds what an Agent's Sessions said since the notes file last took them in, a chunk at a time.
 * Each chunk's notes are written together with how far each Session was read, so a step that
 * stops partway leaves the rest for the next run and reads nothing twice.
 */
export const makeWorkflowConsolidation = Effect.gen(function* () {
	const tenants = yield* TenantClient
	const sessions = yield* SessionClient
	const versionsOf = yield* MemoryVersions
	const repos = yield* RepoClient
	// Optional, so an executor without it refuses the step instead of needing it to start.
	const digestOpt = yield* Effect.serviceOption(Digest.Digest)

	return Effect.fnUntraced(function* (args: {
		readonly workspace_id: WorkspaceId
		readonly run_id: string
		readonly node: ConsolidateNode
		readonly saved: ConsolidationCheckpoint | undefined
		readonly spent: Omit<ConsolidationReply, "text">
		readonly checkpoint: (
			current: Omit<ConsolidationCheckpoint, "step" | "requests">,
		) => Effect.Effect<unknown>
		readonly complete: (
			prompt: string,
		) => Effect.Effect<ConsolidationReply, WorkflowModelRefused | WorkflowResourceRefused>
	}) {
		const { workspace_id, run_id, node, complete } = args
		if (Option.isNone(digestOpt) || isReservedMemoryPath(node.path)) {
			return yield* Effect.fail(unavailable)
		}
		const digest = digestOpt.value
		const tenant = tenants.forTenant(workspace_id)
		const storeId = MemoryStoreId.make(node.memory_store_id)
		const [store, agent] = yield* Effect.all([
			tenant.getMemoryStoreV2(storeId),
			tenant.getAgentV2(node.agent_id),
		])
		if (
			store === null ||
			store.workspace_id !== workspace_id ||
			store.status !== "active" ||
			agent === null ||
			agent.workspace_id !== workspace_id ||
			agent.status !== "active"
		) {
			return yield* Effect.fail(unavailable)
		}
		const canRead = yield* WorkflowSessionAccess
		const memoryId = MemoryId.make(yield* memoryIdOf(digest, storeId, node.path))
		const { saved, spent, checkpoint } = args
		const sessionsRead = new Set(saved?.sessions)
		let chunks = saved?.chunks ?? 0
		let cost = spent.cost_micro_usd
		let unpriced = spent.unpriced
		const unavailablePrice = refuse(
			"budget_unavailable",
			"A consolidation request has no known price. Use a model with a known price to continue under max_cost_micro_usd.",
		)
		const capped = () => node.max_cost_micro_usd !== undefined && cost >= node.max_cost_micro_usd
		const unknown = () => node.max_cost_micro_usd !== undefined && unpriced
		let inputTokens = spent.input_tokens
		let outputTokens = spent.output_tokens
		const totals = () => ({
			sessions: [...sessionsRead],
			...(unpriced ? { unpriced } : {}),
			chunks,
			cost_micro_usd: cost,
			input_tokens: inputTokens,
			output_tokens: outputTokens,
		})
		if (saved?.pending) {
			const current = yield* tenant.getMemoryByPathV2(storeId, node.path)
			if (
				current?.version !== saved.pending.version ||
				current.commit_id !== saved.pending.commit_id ||
				current.content_sha256 !== saved.pending.content_sha256
			) {
				return yield* Effect.fail(
					refuse(
						"workflow_consolidation_unconfirmed",
						"The interrupted notes write could not be confirmed. Check the notes before starting a new run.",
					),
				)
			}
			yield* checkpoint(totals())
		}
		const result = (
			exit: ConsolidationResult["exit"],
			stopped: ConsolidationResult["output"]["stopped"],
		): ConsolidationResult => ({
			exit,
			output: { chunks, sessions: sessionsRead.size, cost_micro_usd: cost, stopped },
			input_tokens: inputTokens,
			output_tokens: outputTokens,
		})
		const ask = (prompt: string) =>
			Effect.map(complete(prompt), (reply) => {
				unpriced ||= reply.unpriced
				cost += reply.cost_micro_usd
				inputTokens += reply.input_tokens
				outputTokens += reply.output_tokens
				return reply.text
			})

		let afterSession: string | undefined
		const readChunk = Effect.fnUntraced(function* (room: number) {
			const sources = yield* tenant.consolidationSources({
				workspace_id,
				agent_id: node.agent_id,
				memory_store_id: storeId,
				path: node.path,
				limit: SOURCES_PER_CHUNK,
				...(afterSession === undefined ? {} : { after_session_id: afterSession }),
			})
			const parts: Array<string> = []
			const marks: Array<TenantConsolidationMark> = []
			let used = 0
			for (const source of sources) {
				if (used >= room) {
					break
				}
				const id = SessionId.make(source.session_id)
				if (!(yield* canRead(id, workspace_id))) {
					marks.push({ ...source, event_seq: source.after_seq })
					continue
				}
				const stub = sessions.forSession(id)
				const header = `## Session ${source.session_id}`
				const lines: Array<string> = []
				let after = source.after_seq
				let whole = false
				let full = false
				while (!whole && !full) {
					const page = yield* stub.listEvents({
						afterSeq: after,
						order: "asc",
						limit: EVENTS_PER_PAGE,
						types: MESSAGE_TYPES,
					})
					for (const row of page.data) {
						const line = messageLine(row.type, row.payloadJson)
						const size = line === null ? 0 : bytesOf(line) + 1
						if (line !== null && used + bytesOf(header) + size > room) {
							if (used > 0 || lines.length > 0) {
								full = true
								break
							}
							// A mark records a whole event. Advancing it over a prefix would lose the tail.
							return yield* Effect.fail(
								refuse(
									"workflow_consolidation_message_too_large",
									`A message in Session ${id} does not fit in the notes prompt. Shorten the notes and retry. The message was left unread.`,
								),
							)
						}
						if (line !== null) {
							lines.push(line)
							used += size
						}
						after = row.seq
					}
					whole = !full && !page.hasMore
				}
				if (lines.length > 0) {
					parts.push([header, ...lines].join("\n"))
					used += bytesOf(header) + 1
					sessionsRead.add(source.session_id)
				}
				// A Session read only partway keeps its earlier status mark, so the next chunk comes back to it.
				marks.push({
					session_id: source.session_id,
					event_seq: after,
					status_seq: whole ? source.status_seq : 0,
				})
				if (!whole) {
					break
				}
			}
			return { transcripts: parts.join("\n\n"), marks }
		})

		const write = (
			content: string,
			current: TenantMemoryRecord | null,
			marks: ReadonlyArray<TenantConsolidationMark>,
		) =>
			Effect.gen(function* () {
				const measured = yield* measureContent(digest, content)
				if (measured.content_size_bytes > MAX_MEMORY_CONTENT_BYTES) {
					return "oversized" as const
				}
				const precondition: TenantMemoryWritePrecondition =
					current === null
						? { type: "if_not_exists" }
						: { type: "content_sha256", content_sha256: current.content_sha256 }
				// Deletion clears the text but still advances the version at this path.
				const live = yield* tenant.getMemoryByPathV2(storeId, node.path, true)
				if (
					(live?.status === "present" ? live.content_sha256 : undefined) !== current?.content_sha256
				) {
					return "changed" as const
				}
				const version = yield* (
					versionsOf(store)?.writeMemory({
						path: node.path,
						content,
						author: automationRunAuthor(run_id),
					}) ?? Effect.succeed(null)
				)
				// The write may commit even if its caller never receives the answer.
				yield* checkpoint({
					...totals(),
					chunks: chunks + 1,
					pending: {
						commit_id: version?.commitId ?? null,
						content_sha256: measured.content_sha256,
						version: (live?.version ?? 0) + 1,
					},
				})
				const committed = yield* tenant.commitConsolidation({
					memory_store_id: storeId,
					path: node.path,
					write: {
						id: memoryId,
						workspace_id,
						memory_store_id: storeId,
						path: node.path,
						content,
						content_sha256: measured.content_sha256,
						content_size_bytes: measured.content_size_bytes,
						precondition,
						max_memories: MAX_MEMORIES_PER_STORE,
						commit_id: version?.commitId ?? null,
						session_id: null,
					},
					marks,
				})
				switch (committed.status) {
					case "written":
					case "marked":
						return "written" as const
					case "precondition_failed":
						return "changed" as const
					case "store_not_found":
						yield* eraseMemoryVersions(store).pipe(Effect.provideService(RepoClient, repos))
						return yield* Effect.fail(memoryFailed)
					case "path_conflict":
					case "store_archived":
					case "limit_reached":
						return yield* Effect.fail(memoryFailed)
				}
			})

		for (;;) {
			if (unknown()) {
				return yield* Effect.fail(unavailablePrice)
			}
			if (capped()) {
				return result("out", "budget")
			}
			const current = yield* tenant.getMemoryByPathV2(storeId, node.path)
			const base = current?.content ?? ""
			const room = MAX_AUTOMATION_DECISION_INPUT_BYTES - PROMPT_OVERHEAD_BYTES - bytesOf(base)
			if (room < MIN_TRANSCRIPT_BYTES) {
				return yield* Effect.fail(notesTooLarge)
			}
			const chunk = yield* readChunk(room)
			if (chunk.marks.length === 0) {
				// An earlier Session can finish another turn while a later chunk is being written.
				if (afterSession !== undefined) {
					afterSession = undefined
					continue
				}
				return chunks === 0 ? result("none", "caught_up") : result("out", "caught_up")
			}
			// A partially read Session must remain eligible on the next page.
			afterSession = chunk.marks.findLast((mark) => mark.status_seq > 0)?.session_id ?? afterSession
			if (chunk.transcripts === "") {
				yield* tenant.commitConsolidation({
					memory_store_id: storeId,
					path: node.path,
					write: null,
					marks: chunk.marks,
				})
				continue
			}
			const ours = yield* ask(foldPrompt(base, chunk.transcripts))
			const written = yield* write(ours, current, chunk.marks)
			if (written === "oversized") {
				return yield* Effect.fail(
					refuse(
						"workflow_consolidation_result_too_large",
						`The updated notes exceed ${MAX_MEMORY_CONTENT_BYTES} UTF-8 bytes. Shorten the notes or try another model, then rerun. This chunk was not saved.`,
					),
				)
			}
			if (written === "changed") {
				const latest = yield* tenant.getMemoryByPathV2(storeId, node.path)
				const theirs = latest?.content ?? ""
				const merged = mergeThreeWay(base, ours, theirs)
				const prompt = mergePrompt(base, ours, theirs)
				const text =
					merged.type === "merged"
						? merged.text
						: unknown() || capped() || bytesOf(prompt) > MAX_AUTOMATION_DECISION_INPUT_BYTES
							? null
							: yield* ask(prompt)
				if (text === null || (yield* write(text, latest, chunk.marks)) !== "written") {
					if (unknown()) {
						return yield* Effect.fail(unavailablePrice)
					}
					return result("conflict", "conflict")
				}
			}
			chunks++
			yield* checkpoint(totals())
		}
	})
})
