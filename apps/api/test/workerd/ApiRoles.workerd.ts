import { expect, it } from "vitest"
import type { ApiCaller, ApiShape } from "../../src/Api.ts"
import type { ApiRoleProbeResult } from "./ApiRoleCaller.ts"
import { AUTH_HEADERS, startAlchemyDev } from "./WorkerdStack.ts"
import { TEST_MODEL } from "./TestModel.ts"

const denied = (role: ApiCaller) => {
	const message: unknown = expect.stringContaining(`Only the ${role} Worker may make this call.`)
	return { ok: false, message }
}

const readOnly = { ok: false, code: "EROFS", message: "No memory store is mounted as role-probe." }
const storedBody: unknown = expect.stringMatching(/^file_[0-9a-f]{24}$/u)
const idle = { ok: false, message: "The turn is no longer running." }
const expected = {
	dashboardSession: ["app", null],
	startMcpAuthorization: ["app", { type: "refused", reason: "unavailable", credential_id: null }],
	stageMcpAuthorization: ["app", false],
	confirmMcpAuthorization: ["app", { type: "refused", reason: "unavailable" }],
	mcpAuthorizationStatus: [
		"app",
		{ state: "unavailable", expires_at: null, issuer: null, server_url: null },
	],
	credentialAccess: ["harness", "ended"],
	currentOAuthClientSecret: ["harness", null],
	credentialReconnectRequired: ["harness", true],
	previewMcpTools: ["app", { status: "unavailable" }],
	previewOpenApi: [
		"app",
		{
			ok: false,
			status: 400,
			message:
				"Enter a valid toolset name and an OpenAPI JSON document or public HTTPS document URL.",
		},
	],
	memoryMounts: ["harness", []],
	machineCredentials: ["harness", []],
	newWorkPaused: ["harness", false],
	environmentTakesRunner: ["harness", false],
	wakeSession: ["harness", true],
	resultTakenBy: ["harness", null],
	reportMachineTime: ["harness", undefined],
	workspaceStorage: ["harness", "refs/heads/main"],
	recordWorkspaceCommit: ["harness", undefined],
	memoryList: ["harness", []],
	memoryStat: ["harness", null],
	memoryRead: ["harness", null],
	memoryReadRange: ["harness", null],
	memoryWrite: ["harness", readOnly],
	memoryReplace: ["harness", readOnly],
	memoryRemove: ["harness", readOnly],
	artifactMounts: ["harness", []],
	artifactFiles: ["harness", []],
	artifactRead: ["harness", null],
	sessionArtifactSourceCheck: ["harness", idle],
	sessionFileSave: ["harness", idle],
	sessionArtifactSave: ["harness", idle],
	sessionArtifactUpdateCheck: ["harness", idle],
	sessionArtifactUpdate: ["harness", idle],
	sessionChannelMessage: ["harness", idle],
	sessionConnectionRequest: ["harness", idle],
	sessionSubagent: ["harness", { text: "The turn is no longer running.", is_error: true }],
	sessionAutomationMcp: [
		"harness",
		{ status: 403, body: '{"error":"The Session turn is no longer running."}' },
	],
	storeWorkBody: ["harness", storedBody],
	takeWorkBody: ["harness", null],
	dropWorkBody: ["harness", undefined],
} as const satisfies Record<keyof ApiShape, readonly [ApiCaller, unknown]>

it(
	"enforces roles across the production API Worker RPC methods",
	{
		timeout: 480_000,
		tags: ["acceptance"],
	},
	async ({ task, signal }) => {
		const logs: Array<string> = []
		const unusedProvider = "http://127.0.0.1:1"
		const worker = await startAlchemyDev(unusedProvider, unusedProvider, undefined, {
			signal,
			logs,
			fixture: {
				config: "apps/api/test/workerd/ApiRoles.stack.ts",
				stack: "ApiRoles",
				worker: "ApiRoleCaller",
				harness: true,
			},
		})
		try {
			const agents = `${worker.baseUrl}/v1/agents`
			expect((await fetch(agents)).status).toBe(401)
			const authenticated = await fetch(agents, { headers: AUTH_HEADERS })
			expect(authenticated.status).toBe(200)
			expect(await authenticated.json()).toMatchObject({ data: [] })
			const create = async (path: string, body: Readonly<Record<string, string>>) => {
				const response = await fetch(`${worker.baseUrl}/v1/${path}`, {
					method: "POST",
					headers: { ...AUTH_HEADERS, "content-type": "application/json" },
					body: JSON.stringify(body),
				})
				expect([201, 202]).toContain(response.status)
				return (await response.json()) as { readonly id: string }
			}
			const agent = await create("agents", { name: "Probe", model: TEST_MODEL })
			const env = await create("environments", { name: "Probe" })
			const session = await create("sessions", { agent: agent.id, environment_id: env.id })
			const response = await fetch(`${worker.baseUrl}/roles?session_id=${session.id}`)
			expect(response.status).toBe(200)
			const matrix = (await response.json()) as Record<
				ApiCaller | "plain",
				Record<string, ApiRoleProbeResult>
			>
			for (const [method, [role, value]] of Object.entries(expected)) {
				for (const caller of ["harness", "app", "plain"] as const) {
					expect(matrix[caller][method], `${caller} calls ${method}`).toEqual(
						caller === role ? { ok: true, value } : denied(role),
					)
				}
			}
		} finally {
			await worker.stop()
		}
	},
)
