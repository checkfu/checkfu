import * as stylex from "@stylexjs/stylex"
import type { QueryClient } from "@tanstack/react-query"
import { createRootRouteWithContext, Outlet } from "@tanstack/react-router"
import { RouteError } from "../pages/layout.tsx"

const styles = stylex.create({
	main: {
		marginInline: "auto",
		maxWidth: "36rem",
		padding: "2rem",
	},
})

export const Route = createRootRouteWithContext<{
	readonly queryClient: QueryClient
	readonly useEffectScreens?: boolean
}>()({
	component: Outlet,
	errorComponent: (props) => (
		<main {...stylex.props(styles.main)}>
			<RouteError {...props} />
		</main>
	),
})
