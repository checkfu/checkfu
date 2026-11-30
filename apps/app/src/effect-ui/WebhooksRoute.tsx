import { BrowserHost } from "@effect/ui/html"
import { useRouter } from "@tanstack/react-router"
import { Layer } from "effect"
import { useCallback } from "react"
import { Webhooks } from "../pages/Webhooks.ts"
import type { WebhooksProps } from "../pages/Webhooks.ts"
import { Navigate } from "./Navigation.ts"
import { EffectScreen } from "./Screen.tsx"

export function WebhooksRoute({ route }: { readonly route: typeof WebhooksProps.Type }) {
	const router = useRouter()
	const mount = useCallback(
		(element: HTMLElement) =>
			BrowserHost.mount(Webhooks, route, element).pipe(
				Layer.provide(Navigate.layer((href, replace) => router.navigate({ href, replace }))),
			),
		[route, router],
	)
	return <EffectScreen mount={mount} />
}
