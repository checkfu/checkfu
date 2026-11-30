import { BrowserHost } from "@effect/ui/html"
import { useRouter } from "@tanstack/react-router"
import { Effect, Layer } from "effect"
import { useCallback } from "react"
import { GetMemory, GetMemoryStore, Memory, MemoryMessage } from "../pages/Memory.ts"
import { memoryQuery, memoryStoreQuery } from "../queries.ts"
import { collectionError } from "./Collection.ts"
import { Navigate } from "./Navigation.ts"
import { EffectScreen } from "./Screen.tsx"

const ownsStore = (key: unknown, store: string): boolean =>
	Array.isArray(key) && key.some((part: unknown) => part === store)

export function MemoryRoute({ store, id }: { readonly store: string; readonly id?: string }) {
	const router = useRouter()
	const mount = useCallback(
		(element: HTMLElement) => {
			const client = router.options.context.queryClient
			const layer = Layer.mergeAll(
				Navigate.layer((href, replace) => router.navigate({ href, replace })),
				GetMemoryStore.toLayer(({ store }) =>
					Effect.tryPromise({
						try: () => client.fetchQuery({ ...memoryStoreQuery(store), staleTime: 0 }),
						catch: collectionError,
					}),
				),
				GetMemory.toLayer(({ store, id }) =>
					Effect.tryPromise({
						try: () => client.fetchQuery({ ...memoryQuery(store, id), staleTime: 0 }),
						catch: collectionError,
					}),
				),
			)
			return Layer.effectDiscard(
				Effect.gen(function* () {
					const root = yield* BrowserHost.mountEffect(
						Memory,
						id === undefined ? { store } : { store, id },
						element,
						{ head: false },
					)
					yield* Effect.acquireRelease(
						Effect.sync(() =>
							client.getQueryCache().subscribe((event) => {
								if (
									event.type === "updated" &&
									event.action.type === "invalidate" &&
									ownsStore(event.query.queryKey, store)
								) {
									root.send(MemoryMessage.InvalidatedMemoryRead())
								}
							}),
						),
						(unsubscribe) => Effect.sync(unsubscribe),
					)
				}),
			).pipe(Layer.provide(layer))
		},
		[id, router, store],
	)
	return <EffectScreen mount={mount} />
}
