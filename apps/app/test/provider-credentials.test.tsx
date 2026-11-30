// @vitest-environment happy-dom

import { BrowserHost } from "@effect/ui/html"
import { Effect, Fiber, Layer } from "effect"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import { ProviderCredentialsPanel } from "../src/pages/VaultsIndex.ts"
import { ModelCredentialField } from "../src/provider-credentials.tsx"

afterEach(() => {
	cleanup()
	vi.unstubAllGlobals()
})

it("adds a write-only credential and offers it in the agent model picker", async () => {
	const keys = new Map<string, { id: string; provider: string; display_name: string }>()
	const key = "provider-test-key"
	let postedKey: string | undefined
	const request = vi.fn<typeof fetch>(async (input, init) => {
		const url = new URL(String(input), "https://dashboard.example")
		if (init?.method === "PUT" && typeof init.body === "string") {
			const id = url.pathname.split("/").at(-1) ?? ""
			const body = JSON.parse(init.body) as { provider: string; display_name: string; key: string }
			postedKey = body.key
			keys.set(id, { id, provider: body.provider, display_name: body.display_name })
			return Response.json(keys.get(id))
		}
		return Response.json({
			data: Array.from(keys.values(), (row) => ({
				...row,
				type: "provider_credential",
				created_at: "2026-11-30T00:00:00.000Z",
				key: "unexpected fixture field",
			})),
		})
	})
	vi.stubGlobal("fetch", request)
	const picked = vi.fn()
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
	const { container } = render(<div />)
	const fiber = Effect.runFork(
		Layer.launch(BrowserHost.mount(ProviderCredentialsPanel, {}, container)),
	)
	try {
		const name = await screen.findByLabelText("Credential name")
		fireEvent.input(name, { target: { value: "Research" } })
		const input = screen.getByLabelText("API key")
		fireEvent.input(input, { target: { value: key } })
		await waitFor(() =>
			expect(screen.getByRole("button", { name: "Add credential" })).toHaveProperty(
				"disabled",
				false,
			),
		)
		const form = input.closest("form")
		if (form === null) {
			throw new Error("API key field is missing its form")
		}
		fireEvent.submit(form)
		await screen.findByRole("button", { name: "Revoke Research" })
		await waitFor(() => expect(screen.getByLabelText("API key")).toHaveProperty("value", ""))
		expect(postedKey).toBe(key)
		expect(document.body.textContent).not.toContain(key)
		render(
			<QueryClientProvider client={client}>
				<ModelCredentialField onChange={picked} />
			</QueryClientProvider>,
		)

		const option = await screen.findByRole<HTMLOptionElement>("option", {
			name: "Research · OpenAI",
		})
		fireEvent.change(screen.getByLabelText("Model credential"), { target: { value: option.value } })
		expect(picked).toHaveBeenCalledWith(option.value)
		expect(client.getQueryData(["provider-credentials"])).toEqual([...keys.values()])
	} finally {
		await Effect.runPromise(Fiber.interrupt(fiber))
	}
})
