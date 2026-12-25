// @vitest-environment happy-dom
import { Effect } from "effect"
import { BrowserHost } from "effect/ui/html"
import { afterEach, expect, it, vi } from "vitest"
import { Members } from "../src/pages/Members.ts"
import { mountView, stubApi } from "./native-dom.ts"

afterEach(() => vi.unstubAllGlobals())

it.each([
	{ status: 403, type: "permission_error", again: false },
	{ status: 500, type: "api_error", again: true },
])("offers to read again after $status: $again", async ({ status, type, again }) => {
	const message = "Only the deployment's root API key can list workspace members."
	stubApi(() => ({ status, body: { error: { type, message } } }))
	const view = await mountView("/members", (container) =>
		BrowserHost.mountEffect(Members, Effect.succeed({}), container),
	)
	await view.findByText(new RegExp(message, "u"))
	expect(view.queryByRole("button", { name: "Try again" }) !== null).toBe(again)
})
