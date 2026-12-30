import { describe, expect, it } from "@effect/vitest"
import { DEFAULT_WORKSPACE_ID, MAX_SKILL_FILE_BYTES } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import type * as Layer from "effect/Layer"
import type * as Scope from "effect/Scope"
import { makeApiHandler } from "../src/Http/Router.ts"
import { TenantClient } from "../src/Tenant/TenantClient.ts"
import {
	AUTH_HEADERS,
	extractSystemText,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendAndSettle,
	sendRequest,
} from "./helpers/ApiHarness.ts"

type ApiFetch = Parameters<typeof sendRequest>[0]

interface SkillBody {
	readonly id: string
	readonly type: string
	readonly artifact_id: string
	readonly version: number
	readonly name: string
	readonly description: string
	readonly mount_path: string
}

interface SessionBody {
	readonly id: string
	readonly resources: ReadonlyArray<SkillBody>
}

interface FileInput {
	readonly path: string
	readonly content: string
	readonly encoding?: "base64"
}

const request = (apiFetch: ApiFetch, method: string, path: string, body?: unknown) =>
	sendRequest(apiFetch, {
		method,
		path,
		headers: AUTH_HEADERS,
		...(body === undefined ? {} : { body }),
	})

const json = <A>(response: Response) => Effect.promise(() => response.json() as Promise<A>)

const skillFile = (name: string, description: string, body = "# Steps\n1. Do the thing.\n") =>
	`---\nname: ${name}\ndescription: ${description}\n---\n${body}`

const PDF_DESCRIPTION = "Fill in PDF forms. Use when the user has a PDF form."
const PDF_SKILL = skillFile("pdf-forms", PDF_DESCRIPTION)

const withSessions = async (
	run: (
		apiFetch: ApiFetch,
		world: {
			readonly artifactFiles: ReturnType<typeof makePiDurableTestLayer>["artifactFiles"]
			readonly artifactStore: ReturnType<typeof makePiDurableTestLayer>["artifactStore"]
			readonly systems: Array<string>
			readonly onTurn: (look: () => Promise<void>) => void
			readonly createSession: (resources: ReadonlyArray<unknown>) => Effect.Effect<Response>
			readonly createArtifact: (
				name: string,
				files: ReadonlyArray<FileInput>,
			) => Effect.Effect<{ readonly id: string }>
		},
	) => Effect.Effect<
		void,
		never,
		Layer.Success<ReturnType<typeof makePiDurableTestLayer>["layer"]> | Scope.Scope
	>,
) => {
	const systems: Array<string> = []
	let look: () => Promise<void> = () => Promise.resolve()
	const { layer, closeAll, artifactFiles, artifactStore } = makePiDurableTestLayer(
		async (model, context) => {
			systems.push(extractSystemText(context))
			await look()
			return makeAssistantReply(model, null, "ok", 1, 1)
		},
	)
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch: apiFetch } = yield* makeApiHandler
				const agent = yield* json<{ id: string }>(
					yield* request(apiFetch, "POST", "/v1/agents", {
						name: "Agent",
						model: "gpt-4o-mini",
						system: "Be brief.",
					}),
				)
				const environment = yield* json<{ id: string }>(
					yield* request(apiFetch, "POST", "/v1/environments", { name: "Env" }),
				)
				yield* run(apiFetch, {
					artifactFiles,
					artifactStore,
					systems,
					onTurn: (next) => {
						look = next
					},
					createSession: (resources) =>
						request(apiFetch, "POST", "/v1/sessions", {
							agent: agent.id,
							environment_id: environment.id,
							resources,
						}),
					createArtifact: (name, files) =>
						Effect.flatMap(request(apiFetch, "POST", "/v1/artifacts", { name, files }), (res) =>
							json<{ id: string }>(res),
						),
				})
			}).pipe(Effect.scoped, Effect.provide(layer)),
		)
	} finally {
		await closeAll()
	}
}

describe("Skills in a session", () => {
	it("mounts a skill under its own name and tells the model when to read it", () =>
		withSessions((apiFetch, { artifactFiles, systems, onTurn, createSession, createArtifact }) =>
			Effect.gen(function* () {
				const artifact = yield* createArtifact("Anything At All", [
					{ path: "SKILL.md", content: PDF_SKILL },
					{ path: "scripts/fill.py", content: "print('fill')\n" },
				])
				const created = yield* createSession([{ type: "skill", artifact_id: artifact.id }])
				expect(created.status).toBe(201)
				const session = yield* json<SessionBody>(created)
				expect(session.resources).toMatchObject([
					{
						id: expect.stringMatching(/^sesrsc_/),
						type: "skill",
						artifact_id: artifact.id,
						version: 1,
						name: "pdf-forms",
						description: "Fill in PDF forms. Use when the user has a PDF form.",
						mount_path: "/mnt/skills/pdf-forms",
					},
				])

				let seen: ReadonlyArray<string> = []
				let read: string | null = null
				const look = async () => {
					const files = artifactFiles(session.id, "/mnt/skills")
					seen = await files.list()
					read = await files.read("/mnt/skills/pdf-forms/SKILL.md")
				}
				onTurn(look)
				yield* sendAndSettle(apiFetch, session.id, ["Fill this form."], 1)
				expect(seen).toEqual([
					"/mnt/skills/pdf-forms/SKILL.md",
					"/mnt/skills/pdf-forms/scripts/fill.py",
				])
				expect(read).toBe(PDF_SKILL)
				expect(systems[0]).toContain("Be brief.")
				expect(systems[0]).toContain(
					"Skills in your workspace. Each is a directory of instructions for one kind of task. When a task matches a skill's description, read its SKILL.md before you start:\n- /mnt/skills/pdf-forms/SKILL.md: pdf-forms. Fill in PDF forms. Use when the user has a PDF form.",
				)

				yield* request(apiFetch, "POST", `/v1/artifacts/${artifact.id}/versions`, {
					version: 1,
					files: [{ path: "SKILL.md", content: skillFile("pdf-forms", "Changed.") }],
				})
				yield* sendAndSettle(apiFetch, session.id, ["Again."], 2)
				expect(systems[1]).toBe(systems[0])
				expect(read).toBe(PDF_SKILL)
				const next = yield* json<SessionBody>(
					yield* createSession([{ type: "skill", artifact_id: artifact.id }]),
				)
				expect(next.resources[0]).toMatchObject({ version: 2, description: "Changed." })

				expect((yield* request(apiFetch, "DELETE", `/v1/artifacts/${artifact.id}`)).status).toBe(
					200,
				)
				yield* sendAndSettle(apiFetch, session.id, ["Continue without the skill."], 3)
				expect(systems[2]).toContain("Be brief.")
				expect(systems[2]).not.toContain("/mnt/skills/pdf-forms")
				expect(systems[2]).not.toContain("Fill in PDF forms")
				expect(seen).toEqual([])
				expect(read).toBeNull()
			}),
		))

	it("answers a store failure, not that it is no skill, when a SKILL.md's bytes are missing", () =>
		withSessions((_apiFetch, { artifactStore, createSession, createArtifact }) =>
			Effect.gen(function* () {
				const artifact = yield* createArtifact("Lost", [{ path: "SKILL.md", content: PDF_SKILL }])
				for (const key of artifactStore.objects.keys()) {
					if (key.includes(artifact.id) && key.includes("/blobs/")) {
						artifactStore.objects.delete(key)
					}
				}
				const res = yield* createSession([{ type: "skill", artifact_id: artifact.id }])
				const body = yield* json<{ error: { message: string } }>(res)
				expect([res.status, body.error.message]).toEqual([500, "Failed to load artifact files."])
			}),
		))

	it("answers 503 when skill storage is temporarily unavailable", () =>
		withSessions((apiFetch, { artifactStore, createSession, createArtifact }) =>
			Effect.gen(function* () {
				const artifact = yield* createArtifact("Skill", [{ path: "SKILL.md", content: PDF_SKILL }])
				const resources = [{ type: "skill", artifact_id: artifact.id }]
				expect((yield* createSession(resources)).status).toBe(201)

				artifactStore.setFailing(true)
				expect((yield* request(apiFetch, "GET", `/v1/artifacts/${artifact.id}/skill`)).status).toBe(
					503,
				)
				const unavailable = yield* createSession(resources)
				const body = yield* json<{ error: { message: string } }>(unavailable)
				expect([unavailable.status, body.error.message]).toEqual([
					503,
					"Artifact storage is unavailable. Retry the request.",
				])

				artifactStore.setFailing(false)
				expect((yield* createSession(resources)).status).toBe(201)
			}),
		))

	it("refuses an artifact that is not a skill, and two skills with one name", () =>
		withSessions((apiFetch, { createSession, createArtifact }) =>
			Effect.gen(function* () {
				const refusal = (files: ReadonlyArray<FileInput>) =>
					Effect.gen(function* () {
						const artifact = yield* createArtifact("Candidate", files)
						const inspection = yield* request(apiFetch, "GET", `/v1/artifacts/${artifact.id}/skill`)
						expect(inspection.status).toBe(200)
						const failure = yield* json<{ message: string }>(inspection)
						expect(failure).toMatchObject({ version: 1, ok: false, message: expect.any(String) })
						const res = yield* createSession([{ type: "skill", artifact_id: artifact.id }])
						const body = yield* json<{ error: { message: string } }>(res)
						expect(body.error.message).toBe(
							`Artifact ${artifact.id} is not a skill: ${failure.message}.`,
						)
						return [res.status, body.error.message.replace(artifact.id, "<id>")]
					})

				expect(yield* refusal([{ path: "README.md", content: "# Hi" }])).toEqual([
					400,
					"Artifact <id> is not a skill: it has no SKILL.md at its root.",
				])
				expect(yield* refusal([{ path: "docs/SKILL.md", content: PDF_SKILL }])).toEqual([
					400,
					"Artifact <id> is not a skill: it has no SKILL.md at its root.",
				])
				for (const content of [
					"# No frontmatter",
					"---\nname: pdf-forms\n---\nNo description.",
					skillFile("../etc", "Escapes its directory."),
					skillFile("PDF Forms", "Name is not a directory name."),
					skillFile("pdf-forms", "x".repeat(1025)),
				]) {
					const [status, message] = yield* refusal([{ path: "SKILL.md", content }])
					expect([content.slice(0, 40), status]).toEqual([content.slice(0, 40), 400])
					expect(message).toMatch(/^Artifact <id> is not a skill: .+[^.]\.$/)
				}

				const manual = yield* refusal([
					{
						path: "SKILL.md",
						content:
							"---\nname: deploy\ndescription: Deploy the app.\ndisable-model-invocation: true\n---\nSteps.",
					},
				])
				expect(manual[0]).toBe(400)
				expect(manual[1]).toContain("disable-model-invocation")
				const frontmatter = new TextEncoder().encode(skillFile("binary", "Has a binary body."))
				const binary = Uint8Array.from([...frontmatter, 0xff, 0xfe, 0x00])
				expect(
					yield* refusal([
						{
							path: "SKILL.md",
							content: Buffer.from(binary).toString("base64"),
							encoding: "base64",
						},
					]),
				).toEqual([400, "Artifact <id> is not a skill: its SKILL.md is not UTF-8 text."])
				const long = skillFile("long", "Too long to load.")
				const oversized = long + "x".repeat(MAX_SKILL_FILE_BYTES + 1 - long.length)
				expect(yield* refusal([{ path: "SKILL.md", content: oversized }])).toEqual([
					400,
					`Artifact <id> is not a skill: its SKILL.md is ${MAX_SKILL_FILE_BYTES + 1} bytes; the limit is ${MAX_SKILL_FILE_BYTES}.`,
				])
				const longest = long + "x".repeat(MAX_SKILL_FILE_BYTES - long.length)
				const fits = yield* createArtifact("Fits", [{ path: "SKILL.md", content: longest }])
				expect((yield* createSession([{ type: "skill", artifact_id: fits.id }])).status).toBe(201)

				const one = yield* createArtifact("One", [{ path: "SKILL.md", content: PDF_SKILL }])
				const two = yield* createArtifact("Two", [{ path: "SKILL.md", content: PDF_SKILL }])
				const other = yield* createArtifact("Other", [
					{ path: "SKILL.md", content: skillFile("code-review", "Review a change.") },
				])
				const skill = (artifact: { readonly id: string }) => ({
					type: "skill",
					artifact_id: artifact.id,
				})
				expect((yield* createSession([skill(one), skill(two)])).status).toBe(400)
				expect((yield* createSession([skill({ id: "art_nope" })])).status).toBe(404)
				expect((yield* createSession([{ ...skill(one), version: 2 }])).status).toBe(404)

				const both = yield* json<SessionBody>(
					yield* createSession([
						skill(one),
						skill(other),
						{ type: "artifact", artifact_id: one.id },
					]),
				)
				expect(both.resources.map((resource) => resource.mount_path)).toEqual([
					"/mnt/skills/pdf-forms",
					"/mnt/skills/code-review",
					"/mnt/artifacts/one",
				])
			}),
		))

	it("takes every skill the Agent Skills parser takes, whatever its script", () =>
		withSessions((_apiFetch, { createSession, createArtifact }) =>
			Effect.gen(function* () {
				const longDescription = "🧾".repeat(600)
				const resume = yield* createArtifact("Resume", [
					{ path: "SKILL.md", content: skillFile("résumé", "Write a résumé.") },
				])
				const emoji = yield* createArtifact("Emoji", [
					{ path: "SKILL.md", content: skillFile("receipts", longDescription) },
				])
				const created = yield* createSession([
					{ type: "skill", artifact_id: resume.id },
					{ type: "skill", artifact_id: emoji.id },
				])
				expect(created.status).toBe(201)
				const session = yield* json<SessionBody>(created)
				expect(session.resources).toMatchObject([
					{ name: "résumé", mount_path: "/mnt/skills/résumé" },
					{ name: "receipts", description: longDescription },
				])
			}),
		))
})

describe("Skills on an agent", () => {
	it("mounts the agent's skills into its sessions, and a session's own entry wins", () =>
		withSessions((apiFetch, { systems, createArtifact }) =>
			Effect.gen(function* () {
				const pdf = yield* createArtifact("Pdf", [{ path: "SKILL.md", content: PDF_SKILL }])
				const review = yield* createArtifact("Review", [
					{ path: "SKILL.md", content: skillFile("code-review", "Review a change.") },
				])
				const readme = yield* createArtifact("Readme", [{ path: "README.md", content: "# Hi" }])
				const skill = (artifact: { readonly id: string }, version?: number) => ({
					type: "skill",
					artifact_id: artifact.id,
					...(version === undefined ? {} : { version }),
				})
				const newAgent = (skills: ReadonlyArray<unknown>) =>
					request(apiFetch, "POST", "/v1/agents", { name: "Writer", model: "gpt-4o-mini", skills })
				const notSkill = yield* newAgent([skill(readme)])
				const refusal = yield* json<{ error: { message: string } }>(notSkill)
				expect([notSkill.status, refusal.error.message]).toEqual([
					400,
					`Artifact ${readme.id} is not a skill: it has no SKILL.md at its root.`,
				])
				expect((yield* newAgent([skill(pdf), skill(pdf)])).status).toBe(400)

				const created = yield* newAgent([skill(pdf)])
				expect(created.status).toBe(201)
				const agent = yield* json<{ id: string; skills: ReadonlyArray<unknown> }>(created)
				expect(agent.skills).toEqual([skill(pdf, 1)])
				const environment = yield* json<{ id: string }>(
					yield* request(apiFetch, "POST", "/v1/environments", { name: "Skills" }),
				)
				const open = (agentRef: unknown, resources: ReadonlyArray<unknown> = []) =>
					Effect.gen(function* () {
						const res = yield* request(apiFetch, "POST", "/v1/sessions", {
							agent: agentRef,
							environment_id: environment.id,
							resources,
						})
						expect(res.status).toBe(201)
						return yield* json<SessionBody>(res)
					})

				const first = yield* open(agent.id)
				expect(first.resources).toMatchObject([
					{ type: "skill", artifact_id: pdf.id, version: 1, mount_path: "/mnt/skills/pdf-forms" },
				])
				yield* sendAndSettle(apiFetch, first.id, ["Fill this form."], 1)
				expect(systems.at(-1)).toContain("/mnt/skills/pdf-forms/SKILL.md")

				yield* request(apiFetch, "POST", `/v1/artifacts/${pdf.id}/versions`, {
					version: 1,
					files: [{ path: "SKILL.md", content: skillFile("pdf-forms", "Changed.") }],
				})
				expect((yield* open(agent.id)).resources).toMatchObject([
					{ artifact_id: pdf.id, version: 1, description: PDF_DESCRIPTION },
				])
				const pinned = yield* open(agent.id, [skill(pdf, 2), skill(review)])
				expect(pinned.resources).toMatchObject([
					{ artifact_id: pdf.id, version: 2, description: "Changed." },
					{ artifact_id: review.id, mount_path: "/mnt/skills/code-review" },
				])

				const update = (version: number, skills: ReadonlyArray<unknown>) =>
					Effect.gen(function* () {
						const res = yield* request(apiFetch, "POST", `/v1/agents/${agent.id}`, {
							version,
							skills,
						})
						expect(res.status).toBe(200)
						return yield* json<{ version: number; skills: unknown }>(res)
					})
				expect(yield* update(1, [skill(pdf)])).toMatchObject({
					version: 2,
					skills: [skill(pdf, 2)],
				})
				expect((yield* open(agent.id)).resources).toMatchObject([
					{ artifact_id: pdf.id, version: 2, description: "Changed." },
				])
				expect(yield* update(2, [])).toMatchObject({ version: 3, skills: [] })
				expect((yield* open(agent.id)).resources).toEqual([])
				expect((yield* open({ type: "agent", id: agent.id, version: 1 })).resources).toMatchObject([
					{ artifact_id: pdf.id },
				])
				const kept = yield* json<SessionBody>(
					yield* request(apiFetch, "GET", `/v1/sessions/${first.id}`),
				)
				expect(kept.resources).toMatchObject([{ artifact_id: pdf.id, version: 1 }])
			}),
		))

	it("refuses to delete an artifact an active agent uses as a skill, and deletes it once none does", () =>
		withSessions((apiFetch, { createArtifact }) =>
			Effect.gen(function* () {
				const pdf = yield* createArtifact("Pdf", [{ path: "SKILL.md", content: PDF_SKILL }])
				const agent = yield* json<{ id: string }>(
					yield* request(apiFetch, "POST", "/v1/agents", {
						name: "Filler",
						model: "gpt-4o-mini",
						skills: [{ type: "skill", artifact_id: pdf.id }],
					}),
				)
				const guarded = yield* request(
					apiFetch,
					"DELETE",
					`/v1/artifacts/${pdf.id}/delete_if_version?expected_version=1`,
				)
				expect(guarded.status).toBe(409)
				const refused = yield* request(apiFetch, "DELETE", `/v1/artifacts/${pdf.id}`)
				const refusal = yield* json<{ error: { message: string } }>(refused)
				expect([refused.status, refusal.error.message]).toEqual([
					409,
					`Artifact ${pdf.id} is a skill of Filler (${agent.id}). Remove it from their skills first: their sessions cannot start without it.`,
				])
				expect((yield* request(apiFetch, "GET", `/v1/artifacts/${pdf.id}`)).status).toBe(200)

				yield* request(apiFetch, "POST", `/v1/agents/${agent.id}/archive`)
				expect((yield* request(apiFetch, "DELETE", `/v1/artifacts/${pdf.id}`)).status).toBe(200)
			}),
		))

	const post = (apiFetch: ApiFetch, path: string, body?: unknown) =>
		Effect.gen(function* () {
			const response = yield* request(apiFetch, "POST", path, body)
			const read = yield* json<{ readonly id: string; readonly confirmation: string }>(response)
			expect(response.status, JSON.stringify(read)).toBeLessThan(300)
			return read
		})
	const drop = (apiFetch: ApiFetch, id: string) =>
		Effect.gen(function* () {
			const response = yield* request(apiFetch, "DELETE", `/v1/artifacts/${id}`)
			const { error } = yield* json<{
				readonly error?: { readonly message: string; readonly automation_id?: string }
			}>(response)
			return { status: response.status, error }
		})
	/** An agent whose version 1 has the skill and whose version 2 has none. */
	const formerUser = (apiFetch: ApiFetch, artifact_id: string) =>
		Effect.gen(function* () {
			const { id } = yield* post(apiFetch, "/v1/agents", {
				name: "Filler",
				model: "gpt-4o-mini",
				skills: [{ type: "skill", artifact_id }],
			})
			yield* post(apiFetch, `/v1/agents/${id}`, { skills: [] })
			return id
		})
	const go = [{ type: "user.message", content: [{ type: "text", text: "Go" }] }]

	it("keeps a skill that a profile or a running experiment still uses", () =>
		withSessions((apiFetch, { createArtifact }) =>
			Effect.gen(function* () {
				const pdf = yield* createArtifact("Pdf", [{ path: "SKILL.md", content: PDF_SKILL }])
				const agent = yield* formerUser(apiFetch, pdf.id)
				yield* post(apiFetch, `/v1/agents/${agent}/profiles`, { name: "stable", version: 1 })
				const pinned = yield* drop(apiFetch, pdf.id)
				expect(pinned.status).toBe(409)
				expect(pinned.error?.message).toContain(
					`version 1 of Filler (${agent}), which its profile "stable" uses`,
				)
				expect((yield* request(apiFetch, "GET", `/v1/artifacts/${pdf.id}`)).status).toBe(200)

				const form = yield* createArtifact("Form", [
					{ path: "SKILL.md", content: skillFile("form", "Fill in a form.") },
				])
				const tried = yield* post(apiFetch, "/v1/agents", {
					name: "Tried",
					model: "gpt-4o-mini",
					skills: [{ type: "skill", artifact_id: form.id }],
				})
				yield* post(apiFetch, `/v1/agents/${tried.id}`, { target: "draft", skills: [] })
				const experiment = `/v1/agents/${tried.id}/experiment`
				yield* post(apiFetch, experiment, { type: "plan", share: 10 })
				const { confirmation } = yield* json<{ confirmation: string }>(
					yield* request(apiFetch, "GET", experiment),
				)
				yield* post(apiFetch, experiment, { type: "apply", confirmation })
				const compared = yield* drop(apiFetch, form.id)
				expect(compared.status).toBe(409)
				expect(compared.error?.message).toContain(
					`version 1 of Tried (${tried.id}), which its running experiment uses`,
				)
			}),
		))

	it.each([
		[
			"runs an older agent version that has it as a skill",
			(_: string, agent: string) => ({ agent: { type: "agent", id: agent, version: 1 } }),
		],
		[
			"runs that version in a step",
			(_: string, agent: string) => ({
				start: "worker",
				nodes: { worker: { type: "agent", agent: { type: "agent", id: agent, version: 1 } } },
			}),
		],
		[
			"runs that version for each item of a batch",
			(_: string, agent: string) => ({
				start: "worker",
				nodes: {
					worker: {
						type: "batch",
						items: "[1]",
						prompt: "Go",
						then: { out: null, error: null },
						agent: { type: "agent", id: agent, version: 1 },
					},
				},
			}),
		],
		[
			"mounts it as a skill for every run",
			(artifact_id: string) => ({ resources: [{ type: "skill", artifact_id }] }),
		],
		[
			"mounts its files in a step",
			(artifact_id: string) => ({
				start: "worker",
				nodes: { worker: { type: "agent", resources: [{ type: "artifact", artifact_id }] } },
			}),
		],
		[
			"reads it in a step",
			(artifact_id: string) => ({
				start: "read",
				nodes: {
					read: {
						type: "artifact",
						action: "read",
						artifact_id,
						path: "SKILL.md",
						then: { out: null, error: null, missing: null },
					},
				},
			}),
		],
	] as const)("keeps an artifact while a live automation %s", (_, uses) =>
		withSessions((apiFetch, { createArtifact }) =>
			Effect.gen(function* () {
				const pdf = yield* createArtifact("Pdf", [{ path: "SKILL.md", content: PDF_SKILL }])
				const agent = yield* formerUser(apiFetch, pdf.id)
				const environment = yield* post(apiFetch, "/v1/environments", { name: "Cloud" })
				const automation = yield* post(apiFetch, "/v1/automations", {
					name: "Fills",
					agent,
					environment_id: environment.id,
					initial_events: go,
					...uses(pdf.id, agent),
				})
				const refused = yield* drop(apiFetch, pdf.id)
				expect(refused).toMatchObject({
					status: 409,
					error: { code: "automation_dependency_in_use", automation_id: automation.id },
				})
				expect((yield* request(apiFetch, "GET", `/v1/artifacts/${pdf.id}`)).status).toBe(200)
				yield* post(apiFetch, `/v1/automations/${automation.id}/archive`)
				expect((yield* drop(apiFetch, pdf.id)).status).toBe(200)
			}),
		),
	)

	it("keeps an artifact that an automation starts to use while it is deleted, and refuses one that is gone", () =>
		withSessions((apiFetch, { createArtifact }) =>
			Effect.gen(function* () {
				const tenants = yield* TenantClient
				const pdf = yield* createArtifact("Pdf", [{ path: "SKILL.md", content: PDF_SKILL }])
				const agent = yield* formerUser(apiFetch, pdf.id)
				const environment = yield* post(apiFetch, "/v1/environments", { name: "Cloud" })
				const definition = (name: string) => ({
					name,
					agent,
					environment_id: environment.id,
					initial_events: go,
					resources: [{ type: "skill", artifact_id: pdf.id }],
				})
				const { fetch } = yield* makeApiHandler.pipe(
					Effect.provideService(TenantClient, {
						...tenants,
						forTenant: (workspace) => {
							const tenant = tenants.forTenant(workspace)
							return {
								...tenant,
								deleteUnusedArtifact: (...args) =>
									Effect.andThen(
										Effect.orDie(post(apiFetch, "/v1/automations", definition("Saved meanwhile"))),
										tenant.deleteUnusedArtifact(...args),
									),
							}
						},
					}),
				)
				expect(yield* drop(fetch, pdf.id)).toMatchObject({
					status: 409,
					error: { code: "automation_dependency_in_use" },
				})
				expect((yield* request(apiFetch, "GET", `/v1/artifacts/${pdf.id}`)).status).toBe(200)
				const tenant = tenants.forTenant(DEFAULT_WORKSPACE_ID)
				const claim = (saved: boolean) =>
					tenant.claimAutomationResourceRefs({
						automation_id: "auto_late",
						workspace_id: DEFAULT_WORKSPACE_ID,
						agent_ids: [],
						environment_ids: [],
						artifact_ids: ["art_gone"],
						saved: saved ? ["art_gone"] : [],
					})
				expect(yield* claim(false)).toEqual({ status: "artifact_not_found", id: "art_gone" })
				expect(yield* claim(true)).toEqual({ status: "ok" })
			}),
		))
})
