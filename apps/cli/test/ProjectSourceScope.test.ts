import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem"
import { expect, it } from "@effect/vitest"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import * as Path from "effect/Path"
import { ProjectFilesystem } from "../src/Project/Filesystem.ts"
import { loadProject } from "../src/Project/Source.ts"

const filesystem = ProjectFilesystem.pipe(Layer.provide(NodeFileSystem.layer))
const source = "name: Reporter\nmodel: fixture-model\n"

it.effect(
	"loads only selected project sources when unrelated tracked paths are absent or present",
	() =>
		Effect.gen(function* () {
			const fs = Context.get(yield* Layer.build(filesystem), FileSystem.FileSystem)
			const path = yield* Path.Path
			const root = yield* fs.makeTempDirectoryScoped()
			const selected = path.join(root, "agents", "reporter.yaml")
			const unrelated = path.join(root, "other")
			const lock = path.join(root, "checkfu-lock.json")
			yield* fs.makeDirectory(path.dirname(selected))
			yield* fs.makeDirectory(unrelated)
			yield* fs.writeFileString(selected, source)
			yield* fs.writeFileString(lock, "{}")
			const peers = Array.from({ length: 400 }, (_, index) => `other/agent-${index}.yaml`)
			const observe = (trackedPaths: ReadonlyArray<string>, inputs: ReadonlyArray<string>) =>
				Effect.gen(function* () {
					let resolutions = 0
					const reads: Array<string> = []
					const instrumented = FileSystem.FileSystem.of({
						...fs,
						realPath: (file) =>
							Effect.suspend(() => {
								resolutions += 1
								return fs.realPath(file)
							}),
						stream: (file, options) => {
							reads.push(file)
							return fs.stream(file, options)
						},
					})
					const tracked = new Map([
						["./agents/reporter.yaml", "agent"] as const,
						...trackedPaths.map((file) => [`./${file}`, "agent"] as const),
					])
					const result = yield* loadProject(root, lock, inputs, tracked, false).pipe(
						Effect.provideService(FileSystem.FileSystem, instrumented),
					)
					return { ...result, resolutions, reads }
				})

			const base = yield* observe([], [selected])
			expect(base.resolutions).toBeLessThanOrEqual(5)
			expect(base.reads).toEqual([selected])
			for (const count of [50, 400]) {
				const subset = peers.slice(0, count)
				const absent = yield* observe(subset, [selected])
				expect(absent.resources).toEqual(base.resources)
				expect(absent.missing.size).toBe(0)
				expect(absent.reads).toEqual([selected])
				expect(absent.resolutions).toBeLessThanOrEqual(5 + 2 * count)
			}
			yield* Effect.forEach(peers, (peer) => fs.writeFileString(path.join(root, peer), source), {
				concurrency: 16,
				discard: true,
			})
			for (const count of [50, 400]) {
				const present = yield* observe(peers.slice(0, count), [selected])
				expect(present.resources).toEqual(base.resources)
				expect(present.missing.size).toBe(0)
				expect(present.reads).toEqual([selected])
				expect(present.resolutions).toBeLessThanOrEqual(5 + count)
			}
			const subtree = yield* observe(peers, [path.dirname(selected)])
			expect(subtree.resources).toEqual(base.resources)
			expect(subtree.reads).toEqual([selected])
			const whole = yield* observe(peers.slice(0, 2), [])
			expect(whole.reads).toEqual([
				selected,
				...peers.slice(0, 2).map((peer) => path.join(root, peer)),
			])
			yield* fs.remove(selected)
			const missing = yield* observe(peers, [selected])
			expect(missing.resources).toEqual([])
			expect([...missing.missing]).toEqual(["./agents/reporter.yaml"])
			expect(missing.reads).toEqual([])
		}).pipe(Effect.provide(Path.layer)),
	60_000,
)

it.effect("names a misspelled field and a file from another project", () =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem
		const path = yield* Path.Path
		const parent = yield* fs.makeTempDirectoryScoped()
		const root = path.join(parent, "project")
		const lock = path.join(root, "checkfu-lock.json")
		const typo = path.join(root, "reporter.yaml")
		const outside = path.join(parent, "agent.yaml")
		yield* fs.makeDirectory(root)
		yield* fs.writeFileString(typo, "type: agent\nname: Reporter\nmodle: fixture-model\n")
		yield* fs.writeFileString(outside, `type: agent\n${source}`)
		const failure = (file: string) =>
			loadProject(root, lock, [file], new Map(), false).pipe(Effect.flip)
		expect((yield* failure(typo)).message).toContain(
			'reporter.yaml: Unknown field "modle". Did you mean "model"?',
		)
		expect((yield* failure(outside)).message).toContain(`is outside the project at ${root}.`)
	}).pipe(Effect.provide([filesystem, Path.layer]), Effect.scoped),
)

it.effect("finds what a first automation file lacks before anything is created", () =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem
		const path = yield* Path.Path
		const root = yield* fs.makeTempDirectoryScoped()
		const file = path.join(root, "automations", "report.yaml")
		for (const folder of ["agents", "automations", "environments"]) {
			yield* fs.makeDirectory(path.join(root, folder))
		}
		yield* fs.writeFileString(path.join(root, "agents", "reporter.yaml"), source)
		yield* fs.writeFileString(path.join(root, "environments", "cloud.yaml"), "name: Cloud\n")
		const load = (...lines: ReadonlyArray<string>) =>
			fs
				.writeFileString(file, ["name: Report", ...lines, ""].join("\n"))
				.pipe(
					Effect.andThen(
						loadProject(root, path.join(root, "checkfu-lock.json"), [file], new Map(), false),
					),
				)
		const problem = (...lines: ReadonlyArray<string>) =>
			load(...lines).pipe(
				Effect.flip,
				Effect.map(({ message }) => message),
			)
		const agent = "agent: ../agents/reporter.yaml"
		const environment = "environment_id: ../environments/cloud.yaml"
		const prompt =
			"initial_events: [{type: user.message, content: [{type: text, text: Write it.}]}]"

		expect(yield* problem("agent: agents/reporter.yaml", environment, prompt)).toContain(
			"Did you mean ../agents/reporter.yaml?",
		)
		expect(yield* problem(agent, prompt)).toMatch(
			/choose an Environment .*\n.*environment_id: \.\.\/environments\/cloud\.yaml\.$/u,
		)
		expect(yield* problem(agent, environment)).toContain("write a prompt")
		yield* load(agent, environment, prompt)
	}).pipe(Effect.provide([filesystem, Path.layer]), Effect.scoped),
)
