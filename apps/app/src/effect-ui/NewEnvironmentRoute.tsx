import { BrowserHost } from "@effect/ui/html"
import { useRouter } from "@tanstack/react-router"
import { Layer } from "effect"
import { useCallback } from "react"
import { Navigate } from "./Navigation.ts"
import { EffectScreen } from "./Screen.tsx"
import { NewEnvironment } from "../pages/NewEnvironment.ts"

export function NewEnvironmentRoute() {
	const router = useRouter()
	const mount = useCallback(
		(element: HTMLElement) =>
			BrowserHost.mount(NewEnvironment, {}, element).pipe(
				Layer.provide(Navigate.layer((href, replace) => router.navigate({ href, replace }))),
			),
		[router],
	)
	return <EffectScreen mount={mount} />
}
