import { redirect } from "@tanstack/react-router"

export const openEffectScreen = ({
	context,
	location,
}: {
	readonly context: { readonly useEffectScreens?: boolean }
	readonly location: { readonly href: string }
}) => {
	if (context.useEffectScreens === true) {
		redirect({ href: location.href, reloadDocument: true, throw: true })
	}
}
