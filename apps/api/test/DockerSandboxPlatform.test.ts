import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import {
	DockerFailed,
	dockerSandboxPlatform,
	removeContainers,
} from "./workerd/DockerSandboxPlatform.ts"

const firstId = "a".repeat(64)
const secondId = "b".repeat(64)

const result = (exitCode: number, stdout = "", stderr = "") => ({ exitCode, stdout, stderr })

it("cleanup leaves the other run alive on the same Docker daemon", async () => {
	const containers = new Map<string, { id: string; labels: ReadonlyArray<string> }>()
	const removed: Array<string> = []
	const argument = (args: ReadonlyArray<string>, flag: string) => {
		const value = args[args.indexOf(flag) + 1]
		if (value === undefined) {
			throw new Error(`Expected a value for ${flag}.`)
		}
		return value
	}
	const run = (args: ReadonlyArray<string>) =>
		Effect.sync(() => {
			switch (args[0]) {
				case "inspect":
					return containers.has(args.at(-1) ?? "")
						? result(0, "true")
						: result(1, "", "error: no such object")
				case "run": {
					const name = argument(args, "--name")
					expect(containers.has(name)).toBe(false)
					containers.set(name, {
						id: containers.size === 0 ? firstId : secondId,
						labels: args.flatMap((arg, index) =>
							arg === "--label" ? [args[index + 1] ?? ""] : [],
						),
					})
					return result(0, name)
				}
				case "exec":
					return containers.has(args[1] ?? "")
						? result(0, "alive\n")
						: result(1, "", "No such container")
				case "ps": {
					expect(args).toContain("--no-trunc")
					const filters = args.flatMap((arg) => (arg.startsWith("label=") ? [arg.slice(6)] : []))
					return result(
						0,
						[...containers]
							.flatMap(([, { id, labels }]) =>
								filters.every((filter) => labels.includes(filter)) ? [id] : [],
							)
							.join("\n"),
					)
				}
				case "rm": {
					const identifier = args.at(-1) ?? ""
					const named = [...containers].find(([, item]) => item.id === identifier)?.[0]
					if (!containers.delete(named ?? identifier)) {
						return result(1, "", "No such container")
					}
					removed.push(identifier)
					return result(0)
				}
				default:
					throw new DockerFailed({ message: "Unexpected Docker command." })
			}
		})
	const first = dockerSandboxPlatform("fixture", "first", run)
	const second = dockerSandboxPlatform("fixture", "second", run)
	await Effect.runPromise(first.open("same"))
	const other = await Effect.runPromise(second.open("same"))
	await Effect.runPromise(removeContainers("setup-failed", run))
	expect(containers.size).toBe(2)
	await Effect.runPromise(removeContainers("first", run))
	await Effect.runPromise(removeContainers("first", run))
	expect(removed).toEqual([firstId])
	expect(await Effect.runPromise(other.exec(["true"]))).toEqual(result(0, "alive\n"))
	await Effect.runPromise(second.remove("same"))
	await Effect.runPromise(second.remove("same"))
	expect(containers.size).toBe(0)
})

it("propagates Docker failures during lookup and cleanup", async () => {
	const offline = () => Effect.succeed(result(1, "", "Cannot connect to the Docker daemon"))
	const platform = dockerSandboxPlatform("fixture", "first", offline)
	await expect(Effect.runPromise(platform.open("same"))).rejects.toThrow("docker inspect")
	await expect(Effect.runPromise(removeContainers("first", offline))).rejects.toThrow("docker ps")
})

it("still sweeps the later owned containers when one removal fails", async () => {
	const removed: Array<string> = []
	const run = (args: ReadonlyArray<string>) => {
		if (args[0] === "ps") {
			return Effect.succeed(result(0, `${firstId}\n${secondId}\n`))
		}
		const id = args.at(-1) ?? ""
		removed.push(id)
		return Effect.succeed(id === firstId ? result(1, "", "permission denied") : result(0))
	}
	await expect(Effect.runPromise(removeContainers("first", run))).rejects.toThrow(
		"permission denied",
	)
	expect(removed).toEqual([firstId, secondId])
})

it("refuses a sweep when Docker returns any abbreviated or malformed ID", async () => {
	const run = (args: ReadonlyArray<string>) => {
		expect(args[0]).toBe("ps")
		return Effect.succeed(result(0, `${firstId}\n${secondId.slice(0, 12)}\n`))
	}
	await expect(Effect.runPromise(removeContainers("first", run))).rejects.toThrow(
		"invalid container ID",
	)
})
