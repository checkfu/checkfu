// @vitest-environment happy-dom
import { BrowserHost } from "effect/ui/html"
import { expect, it } from "vitest"
import { mountView } from "./native-dom.ts"
import { EnvironmentRunnerSetup } from "../src/pages/EnvironmentRunnerSetup.ts"

const open = (hasKey: boolean) =>
	mountView("/environments/env_1", (container) =>
		BrowserHost.mountEffect(EnvironmentRunnerSetup, { id: "env_1", hasKey }, container),
	)

it("shows the key creation and runner start steps, each with its copy button, before a runner key exists", async () => {
	const view = await open(false)
	expect(view.getByRole("button", { name: "Copy key creation command" })).toBeDefined()
	expect(view.getByRole("button", { name: "Copy runner startup command" })).toBeDefined()
	expect(view.container.textContent).toContain(
		"checkfu environments create-runner-key --environment-id env_1",
	)
})

it("shows only the runner start step once a runner key exists", async () => {
	const view = await open(true)
	expect(view.queryByRole("button", { name: "Copy key creation command" })).toBeNull()
	expect(view.getByRole("button", { name: "Copy runner startup command" })).toBeDefined()
})
