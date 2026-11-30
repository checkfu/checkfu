import { createFileRoute } from "@tanstack/react-router"
import { SessionPage } from "../../../pages/session.tsx"
import { sessionQuery, transcriptQuery } from "../../../queries.ts"

export const Route = createFileRoute("/_app/sessions/$sessionId")({
	validateSearch: ({ details }: { readonly details?: unknown }): { readonly details?: true } =>
		details === true ? { details } : {},
	loader: ({ context, params }) =>
		Promise.all([
			context.queryClient.ensureQueryData(sessionQuery(params.sessionId)),
			context.queryClient.ensureInfiniteQueryData(transcriptQuery(params.sessionId)),
		]),
	pendingComponent: () => <p role="status">Loading session…</p>,
	component: SessionPage,
})
