import { openEffectScreen } from "../effect-ui/legacy-handoff.ts"
import { BrowserHost } from "@effect/ui/html"
import { createFileRoute, useRouter } from "@tanstack/react-router"
import { Layer } from "effect"
import { useCallback } from "react"
import { Navigate } from "../effect-ui/Navigation.ts"
import { EffectScreen } from "../effect-ui/Screen.tsx"
import { SignIn } from "../pages/SignIn.ts"
import { returnTo } from "../return-to.ts"

function SignInRoute() {
	const { redirect } = Route.useSearch()
	const router = useRouter()
	const mount = useCallback(
		(element: HTMLElement) =>
			BrowserHost.mount(SignIn, redirect === undefined ? {} : { redirect }, element).pipe(
				Layer.provide(
					Navigate.layer(async (href) => {
						router.options.context.queryClient.clear()
						await router.navigate({ href })
					}),
				),
			),
		[redirect, router],
	)
	return <EffectScreen mount={mount} />
}

export const Route = createFileRoute("/sign-in")({
	beforeLoad: openEffectScreen,
	validateSearch: (search: { readonly redirect?: unknown }): { readonly redirect?: string } => {
		const target = returnTo(search.redirect)
		return target === undefined ? {} : { redirect: target }
	},
	component: import.meta.env.MODE === "test" ? SignInRoute : () => null,
})
