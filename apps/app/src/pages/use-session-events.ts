import type { JsonSession, JsonSessionEvent, SessionMessagePreview } from "@checkfu/sdk/client"
import { useMountEffect } from "@checkfu/ui/use-mount-effect"
import { useQuery, useQueryClient, useSuspenseInfiniteQuery } from "@tanstack/react-query"
import { useState } from "react"
import { checkfu, errorMessage, isSignedOut } from "../api.ts"
import { EventBatch, mergeBySeq, transcriptEvents } from "../event-tail.ts"
import type { Connection } from "../event-stream.ts"
import {
	eventsOf,
	isFinal,
	liveQuery,
	newestSeqOf,
	sessionQuery,
	sessionOutputsQuery,
	transcriptQuery,
	transcriptCursorBlocked,
} from "../queries.ts"
import { captureTurnOf, watchSessionActivity } from "../session-live.ts"
import { loadUntilWaitingCallsSeen, sessionCallsOf } from "../tool-calls.ts"

const NO_EVENTS: ReadonlyArray<JsonSessionEvent> = []

export function useSessionEvents({
	session,
	onSnapshotChange,
}: {
	readonly session: JsonSession
	readonly onSnapshotChange: () => void
}) {
	const queryClient = useQueryClient()
	const transcript = transcriptQuery(session.id)
	const live = liveQuery(session.id)
	const history = useSuspenseInfiniteQuery(transcript)
	const tail = useQuery(live).data ?? NO_EVENTS
	const [preview, setPreview] = useState<SessionMessagePreview>()
	const [connection, setConnection] = useState<Connection>("live")
	const [outputRecovery, setOutputRecovery] = useState(0)
	const [batch] = useState(
		() =>
			new EventBatch((events) =>
				queryClient.setQueryData(live.queryKey, (seen = []) => mergeBySeq(seen, events)),
			),
	)
	const events = transcriptEvents(eventsOf(history.data), tail)
	const captured = events.findLast((event) => captureTurnOf(event) !== undefined)
	const calls = sessionCallsOf(events)
	const { unseen } = calls
	const latestEvents = () => {
		const recent = queryClient.getQueryData(live.queryKey) ?? NO_EVENTS
		const stored = queryClient.getQueryData(transcript.queryKey)
		return transcriptEvents(
			stored === undefined ? [] : eventsOf(stored),
			mergeBySeq(recent, batch.buffered()),
		)
	}
	const waitingQueryKey = ["waiting-calls", session.id, unseen] as const
	const findingCalls = useQuery({
		queryKey: waitingQueryKey,
		enabled: unseen.length > 0 && history.hasNextPage,
		queryFn: ({ signal }) => {
			const unresolved = () =>
				!signal.aborted && sessionCallsOf(latestEvents()).unseen.some((id) => unseen.includes(id))
			return loadUntilWaitingCallsSeen(async () => {
				const older = await history.fetchNextPage({ cancelRefetch: false })
				return {
					events: latestEvents(),
					more: older.hasNextPage,
					failure: older.isFetchNextPageError ? older.error : undefined,
				}
			}, unresolved)
		},
		staleTime: Number.POSITIVE_INFINITY,
	})
	useMountEffect(() => {
		if (isFinal(events)) {
			return () => batch.dispose()
		}
		const invalidateOutputs = () =>
			void queryClient.invalidateQueries({ queryKey: sessionOutputsQuery(session.id).queryKey })
		return watchSessionActivity({
			batch,
			open: (after) => new EventSource(checkfu.sessions.streamUrl(session.id, after)),
			storedCursor: () =>
				Math.max(
					newestSeqOf(queryClient.getQueryData(transcript.queryKey)),
					queryClient.getQueryData(live.queryKey)?.at(-1)?.seq ?? 0,
				),
			mayRetry: () =>
				queryClient.fetchQuery({ ...sessionQuery(session.id), staleTime: 0 }).then(
					() => true,
					(error: unknown) => (isSignedOut(error) ? false : Promise.reject(error)),
				),
			onConnection: setConnection,
			onPreview: setPreview,
			onSnapshotChange,
			onCapture: invalidateOutputs,
			onRecovery: () => {
				invalidateOutputs()
				setOutputRecovery((count) => count + 1)
			},
		})
	})
	return {
		events,
		outputTurn: captured === undefined ? 0 : (captureTurnOf(captured) ?? 0),
		outputRecovery,
		preview,
		calls,
		reconnecting: connection === "reconnecting",
		findingCalls:
			unseen.length === 0
				? null
				: {
						pending: history.hasNextPage && !findingCalls.isError,
						error:
							findingCalls.error === null || isSignedOut(findingCalls.error)
								? transcriptCursorBlocked(history.data)
									? "Session history returned an invalid continuation."
									: undefined
								: errorMessage(findingCalls.error),
						retry: () => {
							if (transcriptCursorBlocked(history.data)) {
								void queryClient.invalidateQueries({
									queryKey: waitingQueryKey,
									exact: true,
									refetchType: "none",
								})
								void history.refetch()
							} else {
								void findingCalls.refetch()
							}
						},
					},
		earlier: history.hasNextPage
			? {
					run: () => void history.fetchNextPage(),
					pending: history.isFetchingNextPage,
					error:
						history.error === null || isSignedOut(history.error)
							? undefined
							: errorMessage(history.error),
				}
			: null,
	}
}
