import { expect, it } from "@effect/vitest"
import * as DateTime from "effect/DateTime"
import { AgentId } from "../src/Agent/Agent.id.ts"
import { EnvironmentId } from "../src/Environment/Environment.id.ts"
import { MemoryStoreId } from "../src/Memory/MemoryStore.id.ts"
import { OpenAutomationSession } from "../src/Automation/OpenAutomationSession.command.ts"
import { AdmitSessionWithMessages } from "../src/Session/AdmitSession.command.ts"
import {
	AdmitMountedSession,
	AdmitMountedSessionDecision,
} from "../src/Session/AdmitMountedSession.decision.ts"
import { encodeInitialMessages } from "../src/Session/InitialMessages.ts"
import { MAX_MESSAGE_TEXT_LENGTH } from "../src/Session/SessionTypes.ts"
import { SessionId } from "../src/Session/Session.id.ts"
import {
	MAX_SESSION_ARTIFACTS,
	MAX_SESSION_FILES,
	MAX_SESSION_MEMORY_STORES,
	MAX_SESSION_SKILLS,
	SessionResourceId,
	fileMountPath,
	artifactMountPath,
	memoryMountPath,
	skillMountPath,
} from "../src/Session/SessionResource.ts"

const fileMount = (id: string, size: number) => ({
	type: "file" as const,
	file_id: id,
	size,
	sha256: id,
	id: SessionResourceId.make(id),
	mount_path: fileMountPath(id),
})
const artifactMount = (id: string, version: number) => ({
	type: "artifact" as const,
	artifact_id: id,
	version,
	name: id,
	manifest: "manifest",
	id: SessionResourceId.make(id),
	mount_path: artifactMountPath(id, id),
})
const fileCases = (id: string, size: number) => [
	{ status: "ready", workspace_id: "ws_default", size, sha256: id },
	{ status: "", workspace_id: "", size: 0, sha256: "" },
	{ status: "deleted", workspace_id: "ws_default", size, sha256: id },
	{ status: "ready", workspace_id: "ws_default", size: size + 1, sha256: id },
	{ status: "ready", workspace_id: "ws_default", size, sha256: "wrong" },
]
const artifactCases = (pin: number) => [
	{ status: "active", workspace_id: "ws_default", version: pin },
	{ status: "active", workspace_id: "ws_default", version: pin + 1 },
	{ status: "", workspace_id: "", version: 0 },
	{ status: "deleted", workspace_id: "ws_default", version: pin },
	{ status: "active", workspace_id: "ws_default", version: pin - 1 },
]

const decision = AdmitMountedSessionDecision.definition
const context = { commandId: "mounted", now: DateTime.makeUnsafe(0) }
const session = {
	id: SessionId.make("sess_model"),
	state: { _tag: "Uninitialized" },
	record: (event: unknown) => event,
}
const agent = {
	id: AgentId.make("agent_mounted"),
	state: { status: "active", workspace_id: "ws_default", version: 1 },
}
const environment = {
	id: EnvironmentId.make("env_mounted"),
	state: {
		status: "active",
		workspace_id: "ws_default",
		config: { type: "cloud", networking: { type: "unrestricted" } },
	},
}
const initialModes = [
	{ type: "idle" },
	{ type: "start", content: [{ type: "text", text: "Q" }] },
	{ type: "queue", plan: { count: 2, messages: '[["Q"],["R"]]' } },
] as const

it("rejects initial content that would exceed the joined turn input bound before admission", () => {
	const full = "x".repeat(MAX_MESSAGE_TEXT_LENGTH)
	const content = [
		{ type: "text", text: full },
		{ type: "text", text: "" },
	] as const
	const messages = JSON.stringify([[full, ""]])
	const admission = {
		session_id: session.id,
		agent_id: agent.id,
		agent_version: null,
		environment_id: environment.id,
		mcp_server_credentials: "[]",
		title: null,
		resources: [],
	}
	expect(() => encodeInitialMessages([content])).toThrow()
	expect(
		() => new AdmitSessionWithMessages({ ...admission, initial_messages: { count: 1, messages } }),
	).toThrow()
	expect(
		() =>
			new AdmitMountedSession({
				...admission,
				initial: { type: "queue", plan: { count: 1, messages } },
			}),
	).toThrow()
	expect(() => new OpenAutomationSession({ ...admission, text: `${full}\n` })).toThrow()
	expect(
		() => new AdmitMountedSession({ ...admission, initial: { type: "start", content } }),
	).toThrow()
	const bounded = [
		{ type: "text", text: full.slice(1) },
		{ type: "text", text: "" },
	] as const
	const encoded = encodeInitialMessages([bounded])
	expect(
		() =>
			new AdmitSessionWithMessages({
				...admission,
				initial_messages: { count: 1, messages: encoded },
			}),
	).not.toThrow()
	expect(
		() =>
			new AdmitSessionWithMessages({
				...admission,
				initial_messages: { count: 2, messages: encoded },
			}),
	).toThrow()
})

it("checks the file and artifact predicates against the production decision in every admission mode", () => {
	const files = [fileMount("file_a", 7), fileMount("file_b", 11)] as const
	const artifacts = [artifactMount("art_a", 2), artifactMount("art_b", 3)] as const
	let checked = 0
	for (const initial of initialModes) {
		const command = new AdmitMountedSession({
			session_id: session.id,
			agent_id: agent.id,
			agent_version: null,
			environment_id: environment.id,
			mcp_server_credentials: "[]",
			title: null,
			resources: [artifacts[0], files[0], files[1], artifacts[1]],
			initial,
		})
		expect(decision.keyOf(command)).toEqual({
			session: session.id,
			agent: agent.id,
			environment: environment.id,
			files: ["file_a", "file_b"],
			artifacts: ["art_a", "art_b"],
			memoryStores: [],
		})
		for (const [fileA, first] of fileCases("file_a", 7).entries()) {
			for (const [fileB, second] of fileCases("file_b", 11).entries()) {
				for (const [artifactA, left] of artifactCases(2).entries()) {
					for (const [artifactB, right] of artifactCases(3).entries()) {
						const before = {
							session: session.state,
							agent: agent.state,
							environment: environment.state,
							files: [first, second],
							artifacts: [left, right],
							memoryStores: [],
						}
						const result = decision.decide(
							{
								session,
								agent,
								environment,
								files: [
									{ id: "file_a", state: first },
									{ id: "file_b", state: second },
								],
								artifacts: [
									{ id: "art_a", state: left },
									{ id: "art_b", state: right },
								],
								memoryStores: [],
							},
							command,
							context,
						)
						const filesValid = fileA === 0 && fileB === 0
						const artifactsValid = artifactA < 2 && artifactB < 2
						const step = { before, command, events: [], after: before }
						expect(decision.transitions?.EveryMountedFileIsReadyAndMatchesItsContent?.(step)).toBe(
							filesValid,
						)
						expect(
							decision.transitions?.EveryMountedArtifactIsActiveAtThePinnedVersion?.(step),
						).toBe(artifactsValid)
						if (filesValid && artifactsValid) {
							expect(result).toEqual(
								expect.arrayContaining([
									expect.objectContaining({
										_tag: "session.created",
										resources: command.resources,
									}),
								]),
							)
						} else {
							const missing = [artifactA, artifactB].some((index) => index === 2 || index === 3)
							expect(result).toMatchObject({
								_tag: !filesValid
									? "FileNotFound"
									: missing
										? "ArtifactNotFound"
										: "ArtifactVersionNotFound",
							})
						}
						checked += 1
					}
				}
			}
		}
	}
	expect(checked).toBe(1875)
})

it("checks two memory owners among file and artifact mounts in every admission mode", () => {
	const names = ["memory_a", "memory_b"] as const
	const mounts = names.map((id) => ({
		id: SessionResourceId.make(id),
		type: "memory_store" as const,
		memory_store_id: id,
		access: "read_write" as const,
		instructions: null,
		name: id,
		description: "",
		mount_path: memoryMountPath(id, id),
	}))
	const statuses = ["", "active", "archived", "deleted"] as const
	const file = fileMount("file_a", 7)
	const artifact = artifactMount("art_a", 2)
	const ownerStates = {
		files: [
			{
				id: "file_a",
				state: {
					status: "ready",
					workspace_id: "ws_default",
					sha256: file.sha256,
					size: file.size,
				},
			},
		],
		artifacts: [
			{
				id: "art_a",
				state: { status: "active", workspace_id: "ws_default", version: artifact.version },
			},
		],
	}
	for (const initial of initialModes) {
		const command = new AdmitMountedSession({
			session_id: session.id,
			agent_id: agent.id,
			agent_version: null,
			environment_id: environment.id,
			mcp_server_credentials: "[]",
			title: null,
			resources: [file, ...mounts, artifact],
			initial,
		})
		expect(decision.keyOf(command).memoryStores).toEqual(names)
		for (const left of statuses) {
			for (const right of statuses) {
				const memoryStores = [
					{
						id: MemoryStoreId.make(names[0]),
						state: { status: left, workspace_id: left === "" ? "" : "ws_default" },
					},
					{
						id: MemoryStoreId.make(names[1]),
						state: { status: right, workspace_id: right === "" ? "" : "ws_default" },
					},
				]
				const before = {
					session: session.state,
					agent: agent.state,
					environment: environment.state,
					files: ownerStates.files.map(({ state }) => state),
					artifacts: ownerStates.artifacts.map(({ state }) => state),
					memoryStores: memoryStores.map(({ state }) => state),
				}
				const step = { before, command, events: [], after: before }
				const refused = memoryStores.find(({ state }) => state.status !== "active")
				expect(decision.transitions?.EveryMountedMemoryStoreIsActive?.(step)).toBe(
					refused === undefined,
				)
				const result = decision.decide(
					{ session, agent, environment, ...ownerStates, memoryStores },
					command,
					context,
				)
				if (refused === undefined) {
					expect(result).toMatchObject([
						{ _tag: "session.created" },
						...(initial.type === "start"
							? [{ _tag: "user.message" }, { _tag: "session.status_running" }]
							: []),
					])
					const missingRead = decision.decide(
						{ session, agent, environment, ...ownerStates, memoryStores: memoryStores.slice(0, 1) },
						command,
						context,
					)
					expect(missingRead).toMatchObject({
						_tag: "MemoryStoreNotFound",
						memory_store_id: names[1],
					})
					expect(
						decision.transitions?.EveryMountedMemoryStoreIsActive?.({
							...step,
							before: { ...before, memoryStores: before.memoryStores.slice(0, 1) },
						}),
					).toBe(false)
				} else {
					expect(result).toMatchObject({
						_tag:
							refused.state.status === "archived" ? "MemoryStoreArchived" : "MemoryStoreNotFound",
						memory_store_id: refused.id,
					})
				}
			}
		}
	}
})

it(
	"checks every guarded owner at mixed mount capacity in all admission modes",
	{ tags: ["acceptance"] },
	() => {
		const files = Array.from({ length: MAX_SESSION_FILES }, (_, index) => {
			const content = Math.floor(index / 2)
			return { ...fileMount(`file-${index}`, content + 1), sha256: `digest-${content}` }
		})
		const artifacts = Array.from({ length: MAX_SESSION_ARTIFACTS }, (_, index) =>
			artifactMount(`artifact-${index}`, 2),
		)
		const skills = Array.from({ length: MAX_SESSION_SKILLS }, (_, index) => {
			const name = `skill-${index}`
			return {
				...artifactMount(name, 2),
				type: "skill" as const,
				description: "A mounted skill",
				mount_path: skillMountPath(name),
			}
		})
		const memory = Array.from({ length: MAX_SESSION_MEMORY_STORES }, (_, index) => {
			const name = `memory-${index}`
			return {
				id: SessionResourceId.make(name),
				type: "memory_store" as const,
				memory_store_id: name,
				access: "read_write" as const,
				instructions: null,
				name,
				description: "",
				mount_path: memoryMountPath(name, name),
			}
		})
		const resources = [...files, ...artifacts, ...skills, ...memory]
		const owners = {
			files: files.map(({ file_id, sha256, size }) => ({
				id: file_id,
				state: { status: "ready", workspace_id: "ws_default", sha256, size },
			})),
			artifacts: [...artifacts, ...skills].map(({ artifact_id, version }) => ({
				id: artifact_id,
				state: { status: "active", workspace_id: "ws_default", version: version + 1 },
			})),
			memoryStores: memory.map(({ memory_store_id }) => ({
				id: MemoryStoreId.make(memory_store_id),
				state: { status: "active", workspace_id: "ws_default" },
			})),
		}
		const writes: Array<unknown> = []
		const record = (event: unknown) => {
			writes.push(event)
			return event
		}
		const target = { ...session, record }
		for (const initial of initialModes) {
			const command = new AdmitMountedSession({
				session_id: session.id,
				agent_id: agent.id,
				agent_version: null,
				environment_id: environment.id,
				mcp_server_credentials: "[]",
				title: null,
				resources,
				initial,
			})
			expect(decision.keyOf(command)).toEqual({
				session: session.id,
				agent: agent.id,
				environment: environment.id,
				files: owners.files.map(({ id }) => id),
				artifacts: owners.artifacts.map(({ id }) => id),
				memoryStores: owners.memoryStores.map(({ id }) => id),
			})
			const admit = (reads: typeof owners) =>
				decision.decide({ session: target, agent, environment, ...reads }, command, context)
			expect(admit(owners)).toMatchObject([
				{
					_tag: "session.created",
					resources,
					...(initial.type === "queue" ? { initial_messages: initial.plan } : {}),
				},
				...(initial.type === "start"
					? [
							{ _tag: "user.message", content: initial.content },
							{ _tag: "session.status_running", turn: 1 },
						]
					: []),
			])
			writes.length = 0
			for (const { id, state } of owners.files) {
				for (const faulty of [
					{ ...state, size: state.size + 1 },
					{ ...state, sha256: "wrong" },
					{ ...state, status: "deleted" },
				]) {
					const files = owners.files.map((owner) =>
						owner.id === id ? { id, state: faulty } : owner,
					)
					expect(admit({ ...owners, files }), id).toMatchObject({
						_tag: "FileNotFound",
						file_id: id,
					})
				}
				const unrelated = owners.files.map((owner) =>
					owner.id === id ? { id: `unrelated-${id}`, state } : owner,
				)
				expect(admit({ ...owners, files: unrelated }), id).toMatchObject({
					_tag: "FileNotFound",
					file_id: id,
				})
			}
			for (const { id } of owners.artifacts) {
				const stale = owners.artifacts.map((owner) =>
					owner.id === id
						? { id, state: { status: "active", workspace_id: "ws_default", version: 1 } }
						: owner,
				)
				expect(admit({ ...owners, artifacts: stale }), id).toMatchObject({
					_tag: "ArtifactVersionNotFound",
					artifact_id: id,
					version: 2,
				})
			}
			for (const { id } of owners.memoryStores) {
				const memoryStores = owners.memoryStores.filter((owner) => owner.id !== id)
				expect(admit({ ...owners, memoryStores }), id).toMatchObject({
					_tag: "MemoryStoreNotFound",
					memory_store_id: id,
				})
			}
			expect(writes).toEqual([])
		}
	},
)
