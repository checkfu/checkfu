import { execFileSync } from "node:child_process"
import {
	mkdir,
	mkdtemp,
	readFile,
	readdir,
	realpath,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it } from "vitest"
import { integrityOf } from "./Build.ts"
import { prepareCandidateDirectory, validateCandidateDestination } from "./CandidateDirectory.ts"

const record = "candidates.json"
const artifacts = ["checkfu-fixture.tgz", "checkfu-sdk-fixture.tgz"] as const
const withCheckout = async (run: (root: string, parent: string) => Promise<void>) => {
	const scratch = await realpath(await mkdtemp(join(tmpdir(), "checkfu-candidate-directory-")))
	try {
		const root = join(scratch, "checkout")
		await mkdir(root)
		execFileSync("git", ["init", "--quiet"], { cwd: root, timeout: 5000 })
		await writeFile(join(root, ".gitignore"), "dist/\n")
		await run(root, scratch)
	} finally {
		await rm(scratch, { recursive: true, force: true })
	}
}

const packFixture = (value: string) => async (directory: string) => {
	const metadata = JSON.stringify(
		Object.fromEntries(artifacts.map((name) => [name, integrityOf(`${name}:${value}`)])),
	)
	await Promise.all([
		...artifacts.map((name) => writeFile(join(directory, name), `${name}:${value}`)),
		writeFile(join(directory, record), metadata),
	])
	return { integrity: integrityOf(metadata) }
}

it("reserves physical destinations before invoking a single producer", () =>
	withCheckout(async (root, scratch) => {
		const destination = join(root, "dist", "candidate")
		const started = Promise.withResolvers<void>()
		const finish = Promise.withResolvers<void>()
		const arguments_ = { root, destination, artifacts, record }
		const first = prepareCandidateDirectory(
			arguments_,
			async (stage) => {
				started.resolve()
				await finish.promise
				return packFixture("first")(stage)
			},
			() => undefined,
		)
		try {
			await started.promise
			const alias = join(scratch, "alias")
			await symlink(destination, alias, "junction")
			await expect(
				prepareCandidateDirectory(
					{ ...arguments_, destination: alias },
					packFixture("second"),
					() => undefined,
				),
			).rejects.toThrow("Package preparation holds")
		} finally {
			finish.resolve()
		}
		const result = await first
		const metadata = await readFile(result.recordPath, "utf8")
		expect(result.integrity).toBe(integrityOf(metadata))
		for (const name of artifacts) {
			const file = await readFile(join(destination, name), "utf8")
			expect(file).toBe(`${name}:first`)
			expect(metadata).toContain(integrityOf(file))
		}
		expect((await readdir(destination)).sort()).toEqual([...artifacts, record].sort())
	}))

it("validates ignored and external outputs and rejects tracked or visible output before packing", () =>
	withCheckout(async (root, scratch) => {
		let calls = 0
		const pack = (directory: string) => {
			calls += 1
			return packFixture("fixture")(directory)
		}
		const prepare = (destination: string) =>
			prepareCandidateDirectory({ root, destination, artifacts, record }, pack, () => undefined)
		const tracked = join(root, "dist", "tracked")
		await mkdir(tracked, { recursive: true })
		await writeFile(join(tracked, record), "source")
		execFileSync("git", ["add", "--force", "--", join(tracked, record)], {
			cwd: root,
			timeout: 5000,
		})
		await expect(prepare(tracked)).rejects.toThrow("Unsafe package candidate output")
		await expect(prepare(join(root, "visible"))).rejects.toThrow("Unsafe package candidate output")
		expect(calls).toBe(0)
		expect(await readFile(join(tracked, record), "utf8")).toBe("source")
		await expect(readdir(join(root, "visible"))).rejects.toMatchObject({ code: "ENOENT" })
		const external = join(scratch, "outside")
		await mkdir(external)
		await expect(prepare(external)).resolves.toMatchObject({ recordPath: join(external, record) })
		expect(calls).toBe(1)
	}))

it("keeps partial packing and stale source inside staging, then retries an empty destination", () =>
	withCheckout(async (root, scratch) => {
		const destination = join(scratch, "candidate")
		const args = { root, destination, artifacts, record }
		await expect(
			prepareCandidateDirectory(
				args,
				async (stage) => {
					await writeFile(join(stage, artifacts[0]), "first package")
					throw new Error("Second pack did not finish")
				},
				() => undefined,
			),
		).rejects.toThrow("Package preparation did not finish")
		expect(await readdir(destination)).toEqual([])
		await expect(
			prepareCandidateDirectory(args, packFixture("stale"), () => {
				throw new Error("Source changed")
			}),
		).rejects.toThrow("Package preparation did not finish")
		expect(await readdir(destination)).toEqual([])
		await expect(
			prepareCandidateDirectory(args, packFixture("clean"), () => undefined),
		).resolves.toMatchObject({ recordPath: join(destination, record) })
	}))

it("preflights an output written after preparation when the invocation will qualify the candidate", () =>
	withCheckout(async (root) => {
		const destination = join(root, "candidate")
		const qualified = "qualified.json"
		await writeFile(
			join(root, ".gitignore"),
			[...artifacts, record, ".checkfu-candidate.lock"]
				.map((name) => "/candidate/" + name)
				.join("\n") + "\n",
		)
		const pack = packFixture("prepared")
		await expect(
			prepareCandidateDirectory(
				{ root, destination, artifacts, record, qualificationRecord: qualified },
				pack,
				() => undefined,
			),
		).rejects.toThrow(qualified)
		await expect(readdir(destination)).rejects.toMatchObject({ code: "ENOENT" })
		await expect(
			prepareCandidateDirectory({ root, destination, artifacts, record }, pack, () => undefined),
		).resolves.toMatchObject({ recordPath: join(destination, record) })
		expect(() => validateCandidateDestination(root, destination, [qualified])).toThrow(qualified)
		expect((await readdir(destination)).sort()).toEqual([...artifacts, record].sort())
	}))

it("preserves a replacement reservation and publishes nothing on lost ownership", () =>
	withCheckout(async (root, scratch) => {
		const destination = join(scratch, "candidate")
		const reservation = join(destination, ".checkfu-candidate.lock")
		await expect(
			prepareCandidateDirectory(
				{ root, destination, artifacts, record },
				async (stage) => {
					await rm(reservation)
					await writeFile(reservation, "external owner")
					return packFixture("stale")(stage)
				},
				() => undefined,
			),
		).rejects.toMatchObject({ cause: { message: expect.stringContaining("no longer owns") } })
		expect(await readdir(destination)).toEqual([".checkfu-candidate.lock"])
		expect(await readFile(reservation, "utf8")).toBe("external owner")
	}))
