import { execFile, execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { lstat, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { isDeepStrictEqual, promisify } from "node:util"

const hash = (value: string) => createHash("sha256").update(value).digest("hex")
const baselinePath = "contracts/baseline.json"
const decisionDirectory = "contracts/decisions/"
const persistedLockPath = "apps/api/test/persisted/Persisted.lock.json"
const retirementDirectory = "contracts/persisted-retirements/"

const digestPattern = /^[0-9a-f]{64}$/u
const isDigest = (value: unknown): value is string =>
	typeof value === "string" && digestPattern.test(value)

interface Baseline {
	readonly format: 1
	readonly entries: Readonly<Record<string, string>>
}

const parseBaseline = (text: string): Baseline => {
	const value: unknown = JSON.parse(text)
	if (
		typeof value !== "object" ||
		value === null ||
		!("format" in value) ||
		value.format !== 1 ||
		!("entries" in value) ||
		typeof value.entries !== "object" ||
		value.entries === null ||
		Array.isArray(value.entries)
	) {
		throw new Error("Invalid contract snapshot.")
	}
	const pairs = Object.entries(value.entries).map(([key, digest]) => {
		if (!isDigest(digest)) {
			throw new Error("Invalid checksum in contract snapshot.")
		}
		return [key, digest] as const
	})
	return { format: 1, entries: Object.fromEntries(pairs) }
}

const parseDecision = (text: string) => {
	const value: unknown = JSON.parse(text)
	if (
		typeof value !== "object" ||
		value === null ||
		!("before" in value) ||
		!("after" in value) ||
		!("change" in value) ||
		!("compatibility" in value) ||
		!("evidence" in value) ||
		!isDigest(value.before) ||
		!isDigest(value.after) ||
		![value.change, value.compatibility, value.evidence].every(
			(field) => typeof field === "string" && field.length > 0,
		)
	) {
		throw new Error("Invalid public contract decision.")
	}
	return { before: value.before, after: value.after }
}

const parsePersistedLock = (text: string) => {
	const value: unknown = JSON.parse(text)
	if (
		typeof value !== "object" ||
		value === null ||
		!("version" in value) ||
		value.version !== 1 ||
		!("baselines" in value) ||
		!Array.isArray(value.baselines) ||
		!("retired" in value) ||
		typeof value.retired !== "object" ||
		value.retired === null ||
		Array.isArray(value.retired)
	) {
		throw new Error("Invalid persisted lock.")
	}
	const baselines: ReadonlyArray<unknown> = value.baselines
	const seen = new Set<string>()
	const labeled = baselines.map((baseline) => {
		if (
			typeof baseline !== "object" ||
			baseline === null ||
			!("label" in baseline) ||
			typeof baseline.label !== "string" ||
			baseline.label.length === 0 ||
			seen.has(baseline.label)
		) {
			throw new Error("Persisted baselines must have distinct labels.")
		}
		seen.add(baseline.label)
		return { label: baseline.label, data: baseline }
	})
	const retired = new Map(
		Object.entries(value.retired).map(([id, reason]) => {
			if (typeof reason !== "string" || reason.trim().length === 0) {
				throw new Error(`Missing retirement reason for ${id}.`)
			}
			return [id, reason]
		}),
	)
	return { baselines: labeled, retired }
}

const parseRetirement = (text: string) => {
	const value: unknown = JSON.parse(text)
	if (
		typeof value !== "object" ||
		value === null ||
		!("id" in value) ||
		!("reason" in value) ||
		!("evidence" in value) ||
		typeof value.id !== "string" ||
		value.id.length === 0 ||
		typeof value.reason !== "string" ||
		value.reason.trim().length === 0 ||
		typeof value.evidence !== "string" ||
		value.evidence.trim().length === 0
	) {
		throw new Error("Invalid persisted retirement decision.")
	}
	return { id: value.id, reason: value.reason }
}

const compareText = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0)
const byKey = ([left]: readonly [string, unknown], [right]: readonly [string, unknown]) =>
	compareText(left, right)
const encode = (baseline: Baseline) =>
	JSON.stringify(
		{
			format: baseline.format,
			entries: Object.fromEntries(Object.entries(baseline.entries).sort(byKey)),
		},
		null,
		"\t",
	) + "\n"
const digest = (baseline: Baseline) => hash(encode(baseline))

const execCandidate = promisify(execFile)

const runCandidate = async (
	root: string,
	source: string,
	arguments_: ReadonlyArray<string>,
	timeout: number,
) => {
	const { stdout } = await execCandidate(
		"bun",
		["--no-env-file", "--config=/dev/null", "--eval", source, ...arguments_],
		{ cwd: root, encoding: "utf8", timeout, maxBuffer: 1024 * 1024 },
	)
	return stdout
}

export const prepareContractSdk = async (root: string, scratch: string) => {
	const build = JSON.stringify(join(root, "tools/release/Build.ts"))
	const source = `import { buildSdkPackage } from ${build}
const [scratch] = process.argv.slice(1)
process.stdout.write(JSON.stringify(await buildSdkPackage(scratch)))`
	const packed = await runCandidate(root, source, [scratch], 120_000)
	const sdk = join(scratch, "sdk")
	if (packed !== JSON.stringify(sdk)) {
		throw new Error("The candidate build did not produce the expected SDK package.")
	}
	const [manifest, index] = await Promise.all([
		lstat(join(sdk, "package.json")),
		lstat(join(sdk, "dist/index.d.ts")),
	])
	if (!manifest.isFile() || !index.isFile()) {
		throw new Error("The candidate SDK is missing its manifest or declarations.")
	}
	return sdk
}

const observeContract = async (checker: string, root: string, packedSdk: string) => {
	const source = `import { collectContract } from ${JSON.stringify(resolve(checker))}
const [root, packedSdk] = process.argv.slice(1)
process.stdout.write(JSON.stringify(await collectContract(root, packedSdk)))`
	const stdout = await runCandidate(root, source, [root, packedSdk], 30_000)
	if (stdout.length === 0) {
		throw new Error(`The collector at ${checker} produced no contract snapshot.`)
	}
	return parseBaseline(stdout)
}

const diffContract = (before: Baseline, after: Baseline) =>
	[...new Set([...Object.keys(before.entries), ...Object.keys(after.entries)])]
		.sort()
		.flatMap((key) => {
			const oldHash = Object.hasOwn(before.entries, key) ? before.entries[key] : undefined
			const newHash = Object.hasOwn(after.entries, key) ? after.entries[key] : undefined
			if (oldHash === newHash) {
				return []
			}
			return [`${oldHash === undefined ? "+" : newHash === undefined ? "-" : "~"} ${key}`]
		})

const git = (root: string, ...arguments_: ReadonlyArray<string>) =>
	execFileSync("git", arguments_, {
		cwd: root,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
		timeout: 10_000,
		maxBuffer: 128 * 1024 * 1024,
	})

const readAddedJson = <T>(
	root: string,
	base: string,
	candidate: string,
	directory: string,
	parse: (text: string) => T,
) =>
	git(
		root,
		"diff",
		"--no-renames",
		"--name-only",
		"-z",
		"--diff-filter=A",
		base,
		candidate,
		"--",
		directory,
	)
		.split("\0")
		.filter((file) => file.endsWith(".json"))
		.map((file) => ({ file, ...parse(git(root, "show", `${candidate}:${file}`)) }))

const requireDecision = (
	decisions: ReadonlyArray<ReturnType<typeof parseDecision> & { readonly file: string }>,
	previous: Baseline,
	candidate: Baseline,
	label: string,
) => {
	const diff = diffContract(previous, candidate)
	if (diff.length === 0) {
		return
	}
	process.stdout.write(`${label}:\n${diff.join("\n")}\n`)
	const before = digest(previous)
	const after = digest(candidate)
	const decision = decisions.find((item) => item.before === before && item.after === after)
	if (decision !== undefined) {
		process.stdout.write(`Decision ${decision.file} covers this contract delta.\n`)
		return
	}
	throw new Error(
		`Add a reviewed decision under ${decisionDirectory} for ${label.toLowerCase()}.\n` +
			`Previous digest: ${before}\nCandidate digest: ${after}`,
	)
}

const checkPersistedTransition = (root: string, base: string, candidate: string) => {
	const previousBlob = git(root, "rev-parse", `${base}:${persistedLockPath}`).trim()
	const nextBlob = git(root, "rev-parse", `${candidate}:${persistedLockPath}`).trim()
	if (nextBlob === previousBlob) {
		return
	}

	const previous = parsePersistedLock(git(root, "cat-file", "blob", previousBlob))
	const next = parsePersistedLock(git(root, "cat-file", "blob", nextBlob))
	for (const [index, baseline] of previous.baselines.entries()) {
		if (!isDeepStrictEqual(next.baselines[index]?.data, baseline.data)) {
			throw new Error(
				`Keep persisted baseline "${baseline.label}" unchanged and append new cuts after the existing history.`,
			)
		}
	}

	const retirements = readAddedJson(root, base, candidate, retirementDirectory, parseRetirement)
	for (const [id, reason] of next.retired) {
		if (
			previous.retired.get(id) !== reason &&
			!retirements.some((decision) => decision.id === id && decision.reason === reason)
		) {
			throw new Error(`Add a reviewed decision under ${retirementDirectory} to retire ${id}.`)
		}
	}
}

const verifyCheckout = (root: string, candidate: string) => {
	if (
		git(root, "rev-parse", "HEAD").trim() !== candidate ||
		git(root, "diff", "--name-only", candidate, "--").length > 0
	) {
		throw new Error("The tracked merge candidate changed during the contract check.")
	}
}

export const checkContractTransition = async ({
	root,
	base,
	baseChecker,
	candidateChecker,
	packSdk,
}: {
	readonly root: string
	readonly base: string
	readonly baseChecker: string
	readonly candidateChecker: string
	readonly packSdk: () => Promise<string>
}) => {
	if (!/^[0-9a-f]{40}$/u.test(base)) {
		throw new Error("The base must be a full commit SHA.")
	}
	const candidate = git(root, "rev-parse", "HEAD").trim()
	const previous = parseBaseline(git(root, "show", `${base}:${baselinePath}`))
	const expected = parseBaseline(git(root, "show", `${candidate}:${baselinePath}`))
	const decisions = readAddedJson(root, base, candidate, decisionDirectory, parseDecision)
	checkPersistedTransition(root, base, candidate)
	verifyCheckout(root, candidate)

	const packedSdk = await packSdk()
	verifyCheckout(root, candidate)
	const product = await observeContract(baseChecker, root, packedSdk)
	verifyCheckout(root, candidate)
	requireDecision(decisions, previous, product, "Public contract changes")

	const actual = await observeContract(candidateChecker, root, packedSdk)
	verifyCheckout(root, candidate)
	const diff = diffContract(expected, actual)
	if (diff.length > 0) {
		throw new Error(
			`Contract baseline differs from the candidate:\n${diff.join("\n")}\nRun bun run contract:write to inspect the proposed baseline.`,
		)
	}
	requireDecision(decisions, product, actual, "Contract measurement changes")
	process.stdout.write(`Contract matches ${Object.keys(actual.entries).length} baseline entries.\n`)
}

if (import.meta.main) {
	const [base, previous, extra] = process.argv.slice(2)
	if (base === undefined || previous === undefined || extra !== undefined) {
		throw new Error("Usage: bun tools/release/ContractTransition.ts base-sha base-checker")
	}
	const root = process.cwd()
	const scratch = await mkdtemp(join(tmpdir(), "checkfu-contract-transition-"))
	try {
		await checkContractTransition({
			root,
			base,
			baseChecker: previous,
			candidateChecker: join(root, "tools/release/Contract.ts"),
			packSdk: () => prepareContractSdk(root, scratch),
		})
	} finally {
		await rm(scratch, { recursive: true, force: true })
	}
}
