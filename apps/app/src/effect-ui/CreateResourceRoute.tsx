import { BrowserHost } from "@effect/ui/html"
import { useRouter } from "@tanstack/react-router"
import { Layer } from "effect"
import { useCallback } from "react"
import { CreateResource } from "../pages/CreateResource.ts"
import type { ResourceKind } from "../pages/CreateResource.ts"
import { Navigate } from "./Navigation.ts"
import { EffectScreen } from "./Screen.tsx"

export function CreateResourceRoute({ kind }: { readonly kind: ResourceKind }) {
	const router = useRouter()
	const mount = useCallback(
		(element: HTMLElement) =>
			BrowserHost.mount(CreateResource, { kind }, element).pipe(
				Layer.provide(Navigate.layer((href, replace) => router.navigate({ href, replace }))),
			),
		[kind, router],
	)
	return <EffectScreen mount={mount} />
}
