import { execFile } from "node:child_process"
import { setTimeout as sleep } from "node:timers/promises"
import { promisify } from "node:util"

const run = promisify(execFile)

const docker = async (...args: ReadonlyArray<string>) =>
	(await run("docker", args, { encoding: "utf8" })).stdout.trim()

export interface Postgres {
	readonly url: string
	readonly stop: () => Promise<void>
}

const waitUntilReady = async (container: string, deadline: number): Promise<void> => {
	try {
		await docker("exec", container, "pg_isready", "-q", "-h", "127.0.0.1", "-U", "postgres")
	} catch (error) {
		if (Date.now() > deadline) {
			throw new Error("Postgres did not accept connections within 60 seconds.", { cause: error })
		}
		await sleep(250)
		return waitUntilReady(container, deadline)
	}
}

export const startDisposablePostgres = async (): Promise<Postgres> => {
	const container = await docker(
		"run",
		"-d",
		"--rm",
		"--label",
		"checkfu.test=postgres",
		"-e",
		"POSTGRES_HOST_AUTH_METHOD=trust",
		"-e",
		"POSTGRES_INITDB_ARGS=--locale-provider=icu --icu-locale=en-US",
		"-p",
		"127.0.0.1::5432",
		"postgres:17-alpine",
	)
	const stop = async () => void (await docker("rm", "-f", container))
	try {
		await waitUntilReady(container, Date.now() + 60_000)
		const address = await docker("port", container, "5432/tcp")
		return { url: `postgres://postgres@${address.split("\n")[0]}/postgres`, stop }
	} catch (error) {
		await stop()
		throw error
	}
}

export const startPostgres = async (): Promise<Postgres> => {
	const given = process.env["CHECKFU_POSTGRES_URL"]
	return given === undefined || given === ""
		? startDisposablePostgres()
		: { url: given, stop: () => Promise.resolve() }
}
