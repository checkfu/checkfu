import { createFileRoute } from "@tanstack/react-router"
import { MemoryRoute } from "../../../../../effect-ui/MemoryRoute.tsx"
import { openEffectScreen } from "../../../../../effect-ui/legacy-handoff.ts"

function MemoryEntryRoute() {
	const { memoryStoreId, memoryId } = Route.useParams()
	return <MemoryRoute key={`${memoryStoreId}/${memoryId}`} store={memoryStoreId} id={memoryId} />
}

export const Route = createFileRoute("/_app/memory-stores/$memoryStoreId/memories/$memoryId")({
	beforeLoad: openEffectScreen,
	component: import.meta.env.MODE === "test" ? MemoryEntryRoute : () => null,
})
