import { execFileSync } from "node:child_process"
import { readdirSync, readFileSync } from "node:fs"
import { expect, vi } from "vitest"

// A crashed stack is SIGKILLed, so Alchemy never removes its harness machines and they run until
// the runner ends. The harness files run one stack at a time and CI gives each its own runner, so
// every Alchemy-labelled container left there is a crashed runtime's. Local Docker is shared, so
// skip it.
const docker = (...args: Array<string>) =>
	execFileSync("docker", args, { encoding: "utf8", timeout: 60_000 })
		.split("\n")
		.filter((line) => line.trim() !== "")

// Processes whose command line or environment names one of the file's stages (ALCHEMY_DIR is
// $TMPDIR/checkfu-alchemy/<stage>) outlived their stack. Linux only, read from /proc.
const leftoverStackProcesses = (stages: ReadonlySet<string>): Array<number> =>
	readdirSync("/proc")
		.map(Number)
		.filter(Number.isInteger)
		.filter((pid) => pid !== process.pid && pid !== process.ppid)
		.filter((pid) => {
			try {
				const text = ["cmdline", "environ"]
					.map((file) => readFileSync(`/proc/${pid}/${file}`, "latin1"))
					.join("\0")
				return [...stages].some((stage) => text.includes(stage))
			} catch {
				return false
			}
		})

const report = (title: string) =>
	process.stderr.write(
		`${title}\n${execFileSync("sh", ["-c", "free -m; ps -eo pid,rss,etime,args --sort=-rss | head -15 | cut -c1-240"], { encoding: "utf8" })}`,
	)

const dockerRemove = (args: Array<string>, alreadyRemoved: RegExp) => {
	try {
		docker(...args)
	} catch (error) {
		if (!(error instanceof Error) || !alreadyRemoved.test(error.message)) {
			throw error
		}
	}
}

const runtimeContainers = () =>
	docker("ps", "--all", "--quiet", "--filter", "label=alchemy.runtime")
const runtimeVolumes = () =>
	docker("volume", "ls", "--quiet", "--filter", "label=dev.workerd.session")

export const removeCrashedRuntimes = async (stages: ReadonlySet<string>) => {
	if (process.env["GITHUB_ACTIONS"] !== "true") {
		return
	}
	report("Memory and largest processes after the last stack stopped:")
	const leftovers = leftoverStackProcesses(stages)
	process.stderr.write(
		`Killing ${leftovers.length} processes left by stages ${[...stages].join(", ")}: ${leftovers.join(" ")}\n`,
	)
	for (const pid of leftovers) {
		try {
			process.kill(pid, "SIGKILL")
		} catch {
			// It exited after the scan.
		}
	}
	const containers = runtimeContainers()
	const volumes = runtimeVolumes()
	process.stderr.write(
		`Removing ${containers.length} containers and ${volumes.length} volumes left by crashed stacks.\n${execFileSync("sh", ["-c", "free -m; df -h /"], { encoding: "utf8" })}`,
	)
	for (const container of containers) {
		dockerRemove(
			["rm", "--force", "--volumes", container],
			/No such container|removal of container .* is already in progress/u,
		)
	}
	// Alchemy may already be removing a container after its stack stopped.
	// Wait for it to release the volume before attempting volume cleanup.
	await vi.waitFor(() => expect(runtimeContainers()).toEqual([]), { timeout: 20_000 })
	for (const volume of volumes) {
		dockerRemove(["volume", "rm", "--force", volume], /no such volume/u)
	}
	await vi.waitFor(() => expect(runtimeVolumes()).toEqual([]), { timeout: 20_000 })
	report("Memory after removing leftovers:")
}
