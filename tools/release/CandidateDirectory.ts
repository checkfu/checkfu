import { constants, lstatSync } from "node:fs"
import { copyFile, mkdir, mkdtemp, open, readdir, rm, unlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { validateOutputDirectory } from "./VerifyDirectory.ts"

const RESERVATION = ".checkfu-candidate.lock"
const unsafe = (path: string) =>
	new Error(
		`Unsafe package candidate output ${path}. Choose an empty ignored directory such as dist/release-candidate, or a directory outside the checkout.`,
	)

export const validateCandidateDestination = (
	root: string,
	destination: string,
	outputNames: ReadonlyArray<string>,
) => validateOutputDirectory(root, destination, outputNames, unsafe)

export const prepareCandidateDirectory = async (
	{
		root,
		destination,
		artifacts,
		record,
		qualificationRecord,
	}: {
		readonly root: string
		readonly destination: string
		readonly artifacts: ReadonlyArray<string>
		readonly record: string
		readonly qualificationRecord?: string
	},
	pack: (directory: string) => Promise<{ readonly integrity: string }>,
	checkSource: () => void,
) => {
	const outputs = [
		...artifacts,
		record,
		RESERVATION,
		...(qualificationRecord === undefined ? [] : [qualificationRecord]),
	]
	if (
		new Set(outputs).size !== outputs.length ||
		outputs.some((name) => name === "" || name === "." || name === ".." || basename(name) !== name)
	) {
		throw new Error("Package outputs must have distinct basenames.")
	}
	const directory = validateCandidateDestination(root, destination, outputs)
	await mkdir(directory, { recursive: true })
	const lock = join(directory, RESERVATION)
	const reservation = await open(lock, "wx", 0o600).catch((error: unknown) => {
		if (error instanceof Error && "code" in error && error.code === "EEXIST") {
			throw new Error(
				`Package preparation holds ${lock}. Wait for it to finish or choose a fresh empty directory.`,
				{ cause: error },
			)
		}
		throw error
	})
	const owner = await reservation.stat({ bigint: true })
	const ownsReservation = () => {
		const current = lstatSync(lock, { bigint: true, throwIfNoEntry: false })
		return current?.dev === owner.dev && current.ino === owner.ino
	}
	const requireOwner = () => {
		if (!ownsReservation()) {
			throw new Error(`Package preparation no longer owns ${lock}. Choose a fresh empty directory.`)
		}
	}
	const requireEmpty = async () => {
		requireOwner()
		if ((await readdir(directory)).some((file) => file !== RESERVATION)) {
			throw new Error(`Choose an empty candidate directory. ${directory} already contains files.`)
		}
	}
	try {
		await requireEmpty()
		const staging = await mkdtemp(join(tmpdir(), "checkfu-package-candidate-"))
		try {
			const { integrity } = await pack(staging)
			checkSource()
			await requireEmpty()
			for (const name of artifacts) {
				await copyFile(join(staging, name), join(directory, name), constants.COPYFILE_EXCL)
			}
			checkSource()
			requireOwner()
			const recordPath = join(directory, record)
			await copyFile(join(staging, record), recordPath, constants.COPYFILE_EXCL)
			return { recordPath, integrity }
		} catch (error) {
			throw new Error(
				`Package preparation did not finish in ${directory}. Use a fresh empty directory if any outputs remain.`,
				{ cause: error },
			)
		} finally {
			await rm(staging, { recursive: true, force: true })
		}
	} finally {
		try {
			if (ownsReservation()) {
				await unlink(lock)
			}
		} finally {
			await reservation.close()
		}
	}
}
