import { SessionId } from "@checkfu/sdk/Schemas"
import type { WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import type { SessionClientService } from "./SessionClient.ts"
import type { SessionRunnerService } from "./SessionRunner.ts"

/** Archives one session, answering `null` when there is none. */
type ArchiveOne<A> = (sessionId: SessionId, workspaceId: WorkspaceId) => Effect.Effect<A | null>

/** Archives the subagent sessions a session's turns started, and theirs. Tries each before it fails, so one out of reach leaves no other running. */
export const archiveSubagentsOf = <A>(
	sessions: SessionClientService,
	archive: ArchiveOne<A>,
	sessionId: SessionId,
	workspaceId: WorkspaceId,
): Effect.Effect<void> =>
	Effect.gen(function* () {
		const subagents = yield* sessions.forSession(sessionId).listSubagentSessions()
		const exits = yield* Effect.forEach(
			subagents,
			(child) =>
				Effect.exit(
					archiveWithSubagents(sessions, archive, SessionId.make(child.sessionId), workspaceId),
				),
			{ concurrency: 4 },
		)
		yield* Exit.asVoidAll(exits)
	})

/** Archives a session, so that it can start no more subagents, and then those it started. */
export const archiveWithSubagents = <A>(
	sessions: SessionClientService,
	archive: ArchiveOne<A>,
	sessionId: SessionId,
	workspaceId: WorkspaceId,
): Effect.Effect<A | null> =>
	Effect.gen(function* () {
		const archived = yield* archive(sessionId, workspaceId)
		if (archived !== null) {
			yield* archiveSubagentsOf(sessions, archive, sessionId, workspaceId)
		}
		return archived
	})

/**
 * Deletes a session once its subagent sessions are archived: deletion erases the list of them, which a
 * repeat still needs. A running turn can add to that list until its session is archived.
 */
export const deleteWithSubagents = (
	sessions: SessionClientService,
	runner: Pick<SessionRunnerService, "archiveSession" | "deleteSession">,
	session: { readonly id: SessionId; readonly running: boolean },
	workspaceId: WorkspaceId,
): Effect.Effect<boolean> =>
	Effect.gen(function* () {
		if (
			session.running ||
			(yield* sessions.forSession(session.id).listSubagentSessions()).length > 0
		) {
			yield* archiveWithSubagents(sessions, runner.archiveSession, session.id, workspaceId)
		}
		return yield* runner.deleteSession(session.id, workspaceId)
	})
