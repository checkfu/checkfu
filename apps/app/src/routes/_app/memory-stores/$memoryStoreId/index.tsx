import { createFileRoute } from "@tanstack/react-router"
import { MemoryRoute } from "../../../../effect-ui/MemoryRoute.tsx"
import { openEffectScreen } from "../../../../effect-ui/legacy-handoff.ts"

function MemoryStoreRoute() {
	const { memoryStoreId } = Route.useParams()
	return <MemoryRoute key={memoryStoreId} store={memoryStoreId} />
}

export const Route = createFileRoute("/_app/memory-stores/$memoryStoreId/")({
	beforeLoad: openEffectScreen,
	component: import.meta.env.MODE === "test" ? MemoryStoreRoute : () => null,
})
