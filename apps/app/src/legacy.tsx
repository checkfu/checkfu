import "@vitejs/plugin-react/preamble"
import { QueryClientProvider } from "@tanstack/react-query"
import { RouterProvider } from "@tanstack/react-router"
import { StrictMode } from "react"
import { createRoot } from "react-dom/client"
import { queryClient, router } from "./router.tsx"

export const start = (root: HTMLElement) => {
	router.update({ context: { queryClient, useEffectScreens: true } })
	createRoot(root).render(
		<StrictMode>
			<QueryClientProvider client={queryClient}>
				<RouterProvider router={router} />
			</QueryClientProvider>
		</StrictMode>,
	)
}
