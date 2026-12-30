import { ProviderCredentialRegistry } from "@checkfu/api/Connection/ProviderCredentialRegistry"
import { IsSupportedAgentModel } from "@checkfu/api/Http/AgentsHandlers"
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem"
import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import * as Path from "effect/Path"
import { makeProviderCredentialTestStore } from "../../api/test/helpers/ProviderCredentialTestStore.ts"
import { USAGE_EXIT_CODE } from "../src/Errors.ts"
import { ProjectFilesystem } from "../src/Project/Filesystem.ts"
import { makeTestServer } from "./helpers/CliHarness.ts"

const file = "./agents/one.yaml"
const model = "openrouter/openai/gpt-4o-mini"
const unnamed = `name: One\nmodel: ${model}\n`
const naming = (credential: string) =>
	`name: One\nmodel:\n  id: ${model}\n  provider_credential_id: ${credential}\n`

interface Row {
	readonly file: string
	readonly action: string
	readonly id?: string
	readonly reason?: string
	readonly changes?: unknown
}

const project = Effect.gen(function* () {
	const fs = yield* FileSystem.FileSystem
	const path = yield* Path.Path
	const root = yield* fs.makeTempDirectoryScoped()
	const store = yield* Effect.acquireRelease(
		Effect.sync(() =>
			makeProviderCredentialTestStore(() => Promise.resolve(Response.json({ data: [] }))),
		),
		({ close }) => Effect.sync(close),
	)
	const cli = yield* makeTestServer(undefined, { typesafeKey: "decide-fixture" }).pipe(
		Effect.provideService(IsSupportedAgentModel, () => true),
		Effect.provideService(ProviderCredentialRegistry, store.registry),
	)
	yield* fs.makeDirectory(path.join(root, "agents"))
	const json = (args: ReadonlyArray<string>, body?: unknown) =>
		Effect.gen(function* () {
			const result = yield* cli.run(
				args,
				body === undefined ? undefined : { stdin: JSON.stringify(body) },
			)
			if (result.exitCode !== 0) {
				throw new Error(`${args.join(" ")}: ${result.stderr}${result.errorMessage ?? ""}`)
			}
			return JSON.parse(result.stdout) as {
				readonly id: string
				readonly version: number
				readonly model: { readonly provider_credential_id?: string }
			}
		})
	const run = (source: string, ...flags: ReadonlyArray<string>) =>
		fs.writeFileString(path.join(root, file), source).pipe(
			Effect.andThen(
				cli.run(["apply", root, "--lock-file", path.join(root, "checkfu-lock.json"), ...flags], {
					fileSystem: ProjectFilesystem.pipe(Layer.provide(NodeFileSystem.layer)),
				}),
			),
		)
	const row = (source: string, ...flags: ReadonlyArray<string>) =>
		Effect.gen(function* () {
			const result = yield* run(source, ...flags)
			if (result.exitCode !== 0) {
				throw new Error(result.stderr)
			}
			const found = (JSON.parse(result.stdout) as ReadonlyArray<Row>).find(
				(candidate) => candidate.file === file,
			)
			if (found === undefined) {
				throw new Error(`No row for ${file}.`)
			}
			return found
		})
	const save = (display_name: string, provider = "openrouter") =>
		json(["provider-credentials", "create"], {
			provider,
			display_name,
			key: "model-credential-fixture",
		}).pipe(Effect.map(({ id }) => id))
	const agent = (id: string) => json(["agents", "retrieve", "--agent-id", id])
	/** Chooses another credential for the Agent, as a person does in the Dashboard. */
	const choose = (id: string, provider_credential_id: string | null) =>
		agent(id).pipe(
			Effect.flatMap(({ version }) =>
				json(["agents", "update", "--agent-id", id], {
					version,
					model: { id: model, provider_credential_id },
				}),
			),
		)
	return { cli, fs, path, root, json, run, row, save, agent, choose }
})

const inProject = <E>(body: (fixture: Effect.Success<typeof project>) => Effect.Effect<void, E>) =>
	Effect.runPromise(
		Effect.scoped(
			project.pipe(
				Effect.flatMap(body),
				Effect.provide(Layer.merge(NodeFileSystem.layer, Path.layer)),
			),
		),
	)

const credentialOf = ({
	model: saved,
}: {
	readonly model: { readonly provider_credential_id?: string }
}) => saved.provider_credential_id

it("leaves the credential of a file that names none to the API, and shows which one is in use", () =>
	inProject(({ row, save, agent, choose }) =>
		Effect.gen(function* () {
			const first = yield* save("Review models")
			const created = yield* row(unnamed, "--yes")
			expect(created.action).toBe("create")
			const id = created.id ?? ""
			expect(credentialOf(yield* agent(id))).toBe(first)
			expect(yield* row(unnamed, "--dry-run")).toMatchObject({
				action: "unchanged",
				reason: `The file does not set model.provider_credential_id. The Agent uses the saved credential "Review models" (${first}).`,
			})

			const second = yield* save("Other key")
			yield* choose(id, second)
			expect((yield* row(unnamed, "--yes")).action).toBe("unchanged")
			yield* choose(id, first)
			const described = `${unnamed}description: Reviews\n`
			expect((yield* row(described, "--yes")).action).toBe("update")
			expect(credentialOf(yield* agent(id))).toBe(first)

			yield* choose(id, null)
			expect((yield* row(`${unnamed}description: Again\n`, "--yes")).action).toBe("update")
			expect(credentialOf(yield* agent(id))).toBeUndefined()
			yield* choose(id, second)
			const effort = `name: One\nmodel:\n  id: ${model}\n  effort: high\n`
			const planned = yield* row(effort, "--dry-run")
			expect(planned.action).toBe("update")
			expect(JSON.stringify(planned.changes)).not.toContain(second)
			expect((yield* row(effort, "--yes")).action).toBe("update")
			expect(credentialOf(yield* agent(id))).toBe(second)
		}),
	))

it("keeps the credential when its line is taken out, and removes it with null", () =>
	inProject(({ row, save, agent }) =>
		Effect.gen(function* () {
			const credential = yield* save("Review models")
			const { id = "" } = yield* row(naming(credential), "--yes")
			const { version } = yield* agent(id)
			expect((yield* row(unnamed, "--yes")).action).toBe("unchanged")
			expect(yield* agent(id)).toMatchObject({
				version,
				model: { provider_credential_id: credential },
			})
			expect((yield* row(naming("null"), "--yes")).action).toBe("update")
			expect(credentialOf(yield* agent(id))).toBeUndefined()
			const kept = yield* row(naming("null"), "--yes")
			expect(kept.action).toBe("unchanged")
			expect(kept.reason).toBeUndefined()
			expect((yield* row(naming(credential), "--yes")).action).toBe("update")
			expect(credentialOf(yield* agent(id))).toBe(credential)
		}),
	))

it("names what else changed remotely, and not a credential the file leaves out", () =>
	inProject(({ cli, run, row, save, agent, choose }) =>
		Effect.gen(function* () {
			yield* save("Review models")
			const { id = "" } = yield* row(unnamed, "--yes")
			yield* choose(id, yield* save("Other key"))
			const { version } = yield* agent(id)
			const edited = yield* cli.run(["agents", "update", "--agent-id", id], {
				stdin: JSON.stringify({ version, system: "Start with the numbers." }),
			})
			expect(edited.exitCode, edited.stderr).toBe(0)
			const stopped = yield* run(`${unnamed}description: Reviews\n`, "--yes")
			expect(stopped.exitCode, stopped.stdout).toBe(USAGE_EXIT_CODE)
			expect(stopped.stderr).toContain("Since the last apply, system changed remotely.")
		}),
	))

it.each(["an ID", "null"])("stops when the credential of a file that says %s was changed", (says) =>
	inProject(({ run, row, save, agent, choose }) =>
		Effect.gen(function* () {
			const first = yield* save("Review models")
			const second = yield* save("Other key")
			const source = naming(says === "null" ? "null" : first)
			const { id = "" } = yield* row(source, "--yes")
			yield* choose(id, second)
			const stopped = yield* run(source, "--yes")
			expect(stopped.exitCode, stopped.stdout).toBe(USAGE_EXIT_CODE)
			expect(stopped.stderr).toContain(
				"Remote configuration changed. This file differs from it in model.",
			)
			expect(credentialOf(yield* agent(id))).toBe(second)
		}),
	),
)

it("names the credential in use when a removed line comes with another change", () =>
	inProject(({ cli, path, root, run, row, save, choose }) =>
		Effect.gen(function* () {
			const first = yield* save("Review models")
			const second = yield* save("Other key")
			const { id = "" } = yield* row(naming(first), "--yes")
			yield* choose(id, second)
			const source = `${unnamed}description: Reviews\n`
			const inUse = `The Agent uses the saved credential "Other key" (${second}).`
			const stopped = yield* run(source, "--yes")
			expect(stopped.exitCode, stopped.stdout).toBe(USAGE_EXIT_CODE)
			expect(stopped.stderr).toContain("This file differs from it in description.")
			expect(stopped.stderr).toContain(inUse)
			const planned = yield* cli.run(
				["apply", root, "--lock-file", path.join(root, "checkfu-lock.json"), "--dry-run"],
				{ fileSystem: ProjectFilesystem.pipe(Layer.provide(NodeFileSystem.layer)) },
			)
			expect(planned.stdout + planned.stderr).toContain("Other key")
		}),
	))

it("takes a credential that fits when the file moves the Agent to another provider", () =>
	inProject(({ run, row, save, agent }) =>
		Effect.gen(function* () {
			const first = yield* save("Review models")
			const other = yield* save("Second provider", "deepseek")
			const { id = "" } = yield* row(unnamed, "--yes")
			expect(credentialOf(yield* agent(id))).toBe(first)
			const fallback = `name: One\nmodel:\n  id: ${model}\n  fallbacks: [{ id: deepseek/deepseek-chat }]\n`
			const refused = yield* run(fallback, "--yes")
			expect(refused.exitCode).not.toBe(0)
			expect(refused.stderr).toContain(
				'Fallback model "deepseek/deepseek-chat" must use the provider of the agent\'s credential.',
			)
			expect(credentialOf(yield* agent(id))).toBe(first)
			const moved = "name: One\nmodel: deepseek/deepseek-chat\n"
			expect((yield* row(moved, "--yes")).action).toBe("update")
			expect(credentialOf(yield* agent(id))).toBe(other)
			expect((yield* row(moved, "--yes")).action).toBe("unchanged")
		}),
	))

it.each(["first", "replaced", "explicit ID", "explicit null", "legacy", "reapplied", "other edit"])(
	"prunes only when the lock leaves a changed credential unmanaged (%s)",
	(mode) =>
		inProject(({ cli, fs, path, root, row, save, choose, agent, json }) =>
			Effect.gen(function* () {
				const original =
					mode === "replaced" || mode === "explicit ID" ? yield* save("Review models") : undefined
				// Earlier versions kept the same lock for an unassigned omitted credential and explicit null.
				const source =
					mode === "explicit ID"
						? naming(original ?? "")
						: mode === "explicit null" || mode === "legacy" || mode === "reapplied"
							? naming("null")
							: unnamed
				const { id = "" } = yield* row(source, "--yes")
				expect(credentialOf(yield* agent(id))).toBe(original)
				if (mode === "legacy" || mode === "reapplied") {
					const flag = mode === "reapplied" ? "--yes" : "--dry-run"
					expect((yield* row(unnamed, flag)).action).toBe("unchanged")
				}
				yield* choose(id, yield* save("Other key"))
				if (mode === "other edit") {
					const { version } = yield* agent(id)
					yield* json(["agents", "update", "--agent-id", id], {
						version,
						system: "New instructions.",
					})
				}
				yield* fs.remove(path.join(root, file))
				const pruned = yield* cli.run(
					["apply", root, "--lock-file", path.join(root, "checkfu-lock.json"), "--prune", "--yes"],
					{ fileSystem: ProjectFilesystem.pipe(Layer.provide(NodeFileSystem.layer)) },
				)
				if (mode === "first" || mode === "replaced" || mode === "reapplied") {
					expect(pruned.exitCode, pruned.stderr).toBe(0)
					expect(JSON.parse(pruned.stdout)).toMatchObject([{ file, action: "archive", id }])
				} else {
					expect(pruned.exitCode, pruned.stdout).toBe(USAGE_EXIT_CODE)
					expect(pruned.stderr).toContain("Remote configuration changed")
				}
			}),
		),
)

it("shows only the ID to a key that may not read model credentials", () =>
	inProject(({ cli, path, root, row, save }) =>
		Effect.gen(function* () {
			const credential = yield* save("Review models")
			yield* row(unnamed, "--yes")
			const result = yield* cli.run(
				["apply", root, "--lock-file", path.join(root, "checkfu-lock.json"), "--dry-run"],
				{
					fileSystem: ProjectFilesystem.pipe(Layer.provide(NodeFileSystem.layer)),
					interceptFetch: (next, request) =>
						new URL(request.url).pathname.startsWith("/v1/provider_credentials/")
							? Promise.resolve(
									Response.json(
										{ type: "error", error: { type: "permission_error", message: "No." } },
										{ status: 403 },
									),
								)
							: next(request),
				},
			)
			expect(result.exitCode, result.stderr).toBe(0)
			expect(JSON.parse(result.stdout)).toMatchObject([
				{ action: "unchanged", reason: expect.stringContaining(`saved credential ${credential}.`) },
			])
		}),
	))

it("compares the credential of an Automation's decide step as its file writes it", () =>
	inProject(({ fs, path, root, row, run, save }) =>
		Effect.gen(function* () {
			const credential = yield* save("Review models")
			yield* fs.makeDirectory(path.join(root, "automations"))
			const applied = (step: {
				readonly model?: string
				readonly provider_credential_id?: string
			}) =>
				Effect.gen(function* () {
					yield* fs.writeFileString(
						path.join(root, "automations/sort.yaml"),
						JSON.stringify({
							name: "Sort",
							start: "sort",
							nodes: {
								sort: {
									type: "decide",
									input: "{{trigger.body.text}}",
									question: { type: "yes_no", ask: "Is it urgent?" },
									...step,
									then: { yes: null, no: null, unsure: null, error: null },
								},
							},
						}),
					)
					const result = yield* run(unnamed, "--yes")
					expect(result.exitCode, result.stderr).toBe(0)
					return (JSON.parse(result.stdout) as ReadonlyArray<Row>).find(
						(candidate) => candidate.file === "./automations/sort.yaml",
					)?.action
				})
			const named = { model: "openai/gpt-4o-mini", provider_credential_id: credential }
			expect(yield* Effect.forEach([{}, {}, named, named, {}, {}], applied)).toEqual([
				"create",
				"unchanged",
				"update",
				"unchanged",
				"update",
				"unchanged",
			])
		}),
	))

it("keeps the Agent whose Sessions a consolidate step of the workspace reads", () =>
	inProject(({ cli, fs, path, root, row, save, json }) =>
		Effect.gen(function* () {
			const credential = yield* save("Notes", "openai")
			const { id: agentId = "" } = yield* row(unnamed, "--yes")
			const store = yield* json(["memory-stores", "create", "--name", "Notes"])
			const automation = yield* json(["automations", "create"], {
				name: "Fold",
				start: "fold",
				nodes: {
					fold: {
						type: "consolidate",
						agent_id: agentId,
						memory_store_id: store.id,
						path: "/notes.md",
						model: "openai/gpt-4o-mini",
						provider_credential_id: credential,
						then: { out: null, none: null, conflict: null, error: null },
					},
				},
			})
			yield* fs.remove(path.join(root, file))
			const planned = yield* cli.run(
				[
					"apply",
					root,
					"--lock-file",
					path.join(root, "checkfu-lock.json"),
					"--prune",
					"--dry-run",
				],
				{ fileSystem: ProjectFilesystem.pipe(Layer.provide(NodeFileSystem.layer)) },
			)
			expect(JSON.parse(planned.stdout), planned.stderr).toEqual([
				expect.objectContaining({
					file,
					action: "blocked",
					reason: `Automation dependencies in ${automation.id} must be resolved before archiving.`,
				}),
			])
		}),
	))

it("applies, exports and prunes a consolidate step that names its Agent and Memory Store by file", () =>
	inProject(({ cli, fs, path, root, save, json }) =>
		Effect.gen(function* () {
			const credential = yield* save("Notes", "openai")
			const fold = "automations/fold.yaml"
			const fileSystem = ProjectFilesystem.pipe(Layer.provide(NodeFileSystem.layer))
			const apply = (...flags: ReadonlyArray<string>) =>
				cli
					.run(["apply", root, "--lock-file", path.join(root, "checkfu-lock.json"), ...flags], {
						fileSystem,
					})
					.pipe(
						Effect.map((result) => {
							expect(result.exitCode, result.stderr).toBe(0)
							return (JSON.parse(result.stdout) as ReadonlyArray<Row>).map(
								({ file, action, id }) => ({
									file,
									action,
									id,
								}),
							)
						}),
					)
			yield* fs.makeDirectory(path.join(root, "memory_stores"))
			yield* fs.makeDirectory(path.join(root, "automations"))
			yield* fs.writeFileString(path.join(root, file), unnamed)
			yield* fs.writeFileString(path.join(root, "memory_stores/notes.yaml"), "name: Notes\n")
			yield* fs.writeFileString(
				path.join(root, fold),
				JSON.stringify({
					name: "Fold",
					start: "fold",
					nodes: {
						fold: {
							type: "consolidate",
							agent_id: "../agents/one.yaml",
							memory_store_id: "../memory_stores/notes.yaml",
							path: "/notes.md",
							model: "openai/gpt-4o-mini",
							provider_credential_id: credential,
							then: { out: null, none: null, conflict: null, error: null },
						},
					},
				}),
			)
			const created = yield* apply("--yes")
			expect(created.map(({ action }) => action)).toEqual(["create", "create", "create"])
			const idOf = (name: string) => created.find((each) => each.file === `./${name}`)?.id ?? ""
			const saved = yield* cli.run(["automations", "retrieve", "--automation-id", idOf(fold)])
			expect(JSON.parse(saved.stdout)).toMatchObject({
				nodes: {
					fold: {
						agent_id: idOf("agents/one.yaml"),
						memory_store_id: idOf("memory_stores/notes.yaml"),
					},
				},
			})
			expect((yield* apply("--dry-run")).map(({ action }) => action)).toEqual([
				"unchanged",
				"unchanged",
				"unchanged",
			])

			const folder = path.join(root, "exported")
			const exported = yield* cli.run(["export", folder], { fileSystem })
			expect(exported.exitCode, exported.stderr).toBe(0)
			expect(exported.stderr).toContain("provider credential IDs")
			expect(exported.stderr).toContain("./automations/fold.yaml")
			expect(exported.stderr).not.toContain(credential)
			const written = yield* fs.readFileString(path.join(folder, "automations/fold.yaml"))
			expect(written).toContain(credential)
			expect(written).toContain("agent_id: ../agents/one.")
			expect(written).toContain("memory_store_id: ../memory_stores/notes.yaml")
			yield* fs.remove(folder, { recursive: true })

			yield* fs.remove(path.join(root, fold))
			yield* fs.remove(path.join(root, file))
			expect(
				(yield* apply("--yes", "--prune")).map((each) => `${each.action} ${each.file}`),
			).toEqual(["unchanged ./memory_stores/notes.yaml", `archive ./${fold}`, `archive ${file}`])
			expect(
				yield* json(["agents", "retrieve", "--agent-id", idOf("agents/one.yaml")]),
			).toMatchObject({ archived_at: expect.any(String) })
		}),
	))

it("names only files with workspace provider credentials when exporting models and judgments", () =>
	inProject(({ cli, fs, path, root, save, json }) =>
		Effect.gen(function* () {
			const credential = yield* save("Review models")
			const modelCredential = yield* save("Model", "openai")
			const agent = yield* json(["agents", "create"], {
				name: "Primary",
				model: {
					id: model,
					provider_credential_id: credential,
					fallbacks: [{ id: "openrouter/openai/gpt-4o" }],
				},
			})
			yield* json(["agents", "create"], {
				name: "Plain",
				model: { id: model, provider_credential_id: null },
			})
			const environment = yield* json(["environments", "create"], {
				name: "Office",
				config: { type: "cloud" },
			})
			for (const node of [
				{
					type: "model",
					model: "openai/gpt-4o-mini",
					provider_credential_id: modelCredential,
					prompt: "Report",
					then: { out: null, error: null },
				},
				{
					type: "decide",
					model: "openai/gpt-4o-mini",
					provider_credential_id: credential,
					input: "{{trigger.body.text}}",
					question: { type: "yes_no", ask: "Urgent?" },
					then: { yes: null, no: null, unsure: null, error: null },
				},
				{
					type: "http",
					method: "POST",
					url: "https://example.com/notify",
					guard: { ask: "Ready?", provider_credential_id: credential },
					then: { out: null, refused: null, error: null },
				},
				{
					type: "agent",
					prompt: "Report",
					criteria: {
						checks: [{ name: "ready", ask: "Ready?" }],
						provider_credential_id: credential,
					},
					then: { done: null, not_met: null, needs_action: null, error: null },
				},
			]) {
				yield* json(["automations", "create"], {
					name: node.type,
					agent: agent.id,
					environment_id: environment.id,
					start: "run",
					nodes: { run: node },
				})
			}
			const folder = path.join(root, "exported")
			const exported = yield* cli.run(["export", folder], { fileSystem: NodeFileSystem.layer })
			expect(exported.exitCode, exported.stderr).toBe(0)
			const notes = exported.stderr
				.split("\n")
				.filter((line) => line.includes("provider credential IDs"))
			expect(notes).toHaveLength(1)
			const warning = notes[0] ?? ""
			for (const file of [
				"agents/primary",
				"automations/model",
				"automations/decide",
				"automations/http",
				"automations/agent",
			]) {
				expect(warning.split("./" + file + ".yaml")).toHaveLength(2)
				expect(yield* fs.readFileString(path.join(folder, file + ".yaml"))).toContain(
					file === "automations/model" ? modelCredential : credential,
				)
			}
			expect(warning).not.toContain("plain.yaml")
			expect(exported.stderr).not.toContain(credential)
			expect(exported.stderr).not.toContain(modelCredential)
			expect(exported.stderr).not.toContain("model-credential-fixture")
		}),
	))
