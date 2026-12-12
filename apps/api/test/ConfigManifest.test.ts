import fs from "node:fs"
import path from "node:path"
import {
	API_KEY_SECRET_NAME,
	DEPLOY_CONFIG_REQUIREMENTS,
	WORKER_CONFIG_BY_NAME,
	WORKER_CONFIG_MANIFEST,
} from "@checkfu/pi/config-manifest"
import {
	allProviders,
	providerRequiredConfigEnvs,
	providerRequiredSecretEnvs,
} from "@checkfu/pi/providers"
import { describe, expect, it } from "vitest"
import { deploymentKeyedProviders } from "../src/Pi/PiCatalog.ts"

const REPO_ROOT = path.resolve(import.meta.dirname, "../../..")

const stripComments = (source: string): string => {
	let out = ""
	let i = 0
	const len = source.length
	while (i < len) {
		const ch = source[i]
		const next = source[i + 1]
		if (ch === "'" || ch === '"' || ch === "`") {
			const quote = ch
			out += ch
			i += 1
			while (i < len) {
				const c = source[i]
				out += c
				if (c === "\\" && i + 1 < len) {
					out += source[i + 1]
					i += 2
					continue
				}
				i += 1
				if (c === quote) {
					break
				}
			}
			continue
		}
		if (ch === "/" && next === "/") {
			i += 2
			while (i < len && source[i] !== "\n") {
				i += 1
			}
			continue
		}
		if (ch === "/" && next === "*") {
			i += 2
			while (i < len && !(source[i] === "*" && source[i + 1] === "/")) {
				i += 1
			}
			i += 2
			out += " "
			continue
		}
		out += ch
		i += 1
	}
	return out
}

const walkTsFiles = (dir: string): ReadonlyArray<string> => {
	const files: Array<string> = []
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name)
		if (entry.isDirectory()) {
			files.push(...walkTsFiles(full))
		} else if (entry.isFile() && entry.name.endsWith(".ts")) {
			files.push(full)
		}
	}
	return files.toSorted()
}

const collectStringConstants = (files: ReadonlyArray<string>): ReadonlyMap<string, string> => {
	const constants = new Map<string, string>()
	const CONST_STRING_RE = /\bconst\s+([A-Z][A-Z0-9_]*)\s*(?::[^=]+)?=\s*["']([^"']+)["']/gu
	for (const file of files) {
		const cleaned = stripComments(fs.readFileSync(file, "utf8"))
		for (const match of cleaned.matchAll(CONST_STRING_RE)) {
			const ident = match[1]
			const value = match[2]
			if (ident !== undefined && value !== undefined) {
				constants.set(ident, value)
			}
		}
	}
	return constants
}

const resolveNameArg = (raw: string, constants: ReadonlyMap<string, string>): string | null => {
	const trimmed = raw.trim()
	const literal = /^["']([^"']+)["']$/u.exec(trimmed)
	if (literal?.[1] !== undefined) {
		return literal[1]
	}
	if (/^[A-Z][A-Z0-9_]*$/u.test(trimmed)) {
		return constants.get(trimmed) ?? null
	}
	return null
}

const extractReadsFromSource = (
	cleaned: string,
	constants: ReadonlyMap<string, string>,
): ReadonlySet<string> => {
	const names = new Set<string>()
	const record = (raw: string | undefined) => {
		if (raw === undefined) {
			return
		}
		const resolved = resolveNameArg(raw, constants)
		if (resolved !== null) {
			names.add(resolved)
		}
	}

	// Direct Effect Config.* readers: Config.String("..."), Config.Redacted(CONST), etc.
	for (const match of cleaned.matchAll(
		/\bConfig\.(?:String|Redacted|Boolean|NonEmptyString|Duration|Number|Int)\s*\(\s*([^),]+)\s*\)/gu,
	)) {
		record(match[1])
	}

	// Config.schema(schema, NAME)
	for (const match of cleaned.matchAll(
		/\bConfig\.schema\s*\(\s*[^;]+?,\s*([A-Z][A-Z0-9_]*|["'][^"']+["'])\s*\)/gu,
	)) {
		record(match[1])
	}

	// Config.schema(Settings) struct keys (e.g. CustomDomain.ts)
	if (/\bConfig\.schema\s*\(\s*Settings\s*\)/u.test(cleaned)) {
		for (const match of cleaned.matchAll(/\[([A-Z][A-Z0-9_]*)\]\s*:\s*Schema\./gu)) {
			record(match[1])
		}
	}

	// Named config wrapper helpers
	for (const match of cleaned.matchAll(
		/\b(?:optionalSecret|optionalConfigString|optionalRawConfigString|optionalTrimmedString|optionalTrimmedSecret|optionalString|localDevBaseUrl)\s*\(\s*([^),]+)\s*\)/gu,
	)) {
		record(match[1])
	}

	// Alchemy Random secrets
	for (const match of cleaned.matchAll(/\bRandom\s*\(\s*([^),]+)\s*\)/gu)) {
		record(match[1])
	}

	// Cloudflare R2 buckets & Analytics Engine datasets
	for (const match of cleaned.matchAll(
		/\bCloudflare\.(?:R2\.Bucket|AnalyticsEngine\.Dataset)\s*\(\s*([^),]+)/gu,
	)) {
		record(match[1])
	}

	// Cloudflare Workers AI binding
	if (/\bCloudflare\.Workers\.AI\s*\(/u.test(cleaned)) {
		names.add("AI")
	}

	// Durable Object class bindings (class Foo extends Cloudflare.DurableObject<...>()("Name", ...))
	for (const match of cleaned.matchAll(
		/\bCloudflare\.DurableObject\s*<[^>]+>\s*\(\s*\)\s*\(\s*([^),]+)\s*[,)]/gu,
	)) {
		record(match[1])
	}

	// Placed DO host declarations (host.declare("Name", ...) / Cloudflare.DurableObject("Name"))
	for (const match of cleaned.matchAll(/\bhost\.declare\s*\(\s*([^),]+)/gu)) {
		record(match[1])
	}
	for (const match of cleaned.matchAll(/\bCloudflare\.DurableObject\s*\(\s*([^),]+)\s*\)/gu)) {
		record(match[1])
	}
	for (const match of cleaned.matchAll(
		/\b(?:WEBHOOK_DELIVERER_CLASS|WEBHOOK_FANOUT_CLASS)\s*=\s*["']([^"']+)["']/gu,
	)) {
		if (match[1] !== undefined) {
			names.add(match[1])
		}
	}

	// Worker service bindings
	for (const match of cleaned.matchAll(/\benv\s*:\s*\{\s*API\s*:/gu)) {
		if (match[0] !== undefined) {
			names.add("API")
		}
	}
	for (const match of cleaned.matchAll(
		/\bCloudflare\.Worker\s*<[\s\S]*?>\s*\(\s*\)\s*\(\s*([^),]+)\s*\)/gu,
	)) {
		const resolved = resolveNameArg(match[1] ?? "", constants)
		if (resolved === "ApiWorker" || resolved === "PiHarnessWorker") {
			names.add(resolved)
		}
	}

	// Dynamic provider env reads through loadProviderEnv(allProviders(...))
	if (/\bloadProviderEnv\s*\(/u.test(cleaned)) {
		const deployed = deploymentKeyedProviders(allProviders())
		for (const secretEnv of providerRequiredSecretEnvs(deployed)) {
			names.add(secretEnv)
		}
		for (const configEnv of providerRequiredConfigEnvs(deployed)) {
			names.add(configEnv)
		}
	}

	return names
}

const scanWorkerConfigReads = () => {
	const apiFiles = walkTsFiles(path.join(REPO_ROOT, "apps/api/src"))
	const mcpFiles = walkTsFiles(path.join(REPO_ROOT, "apps/mcp/src"))
	const piFiles = walkTsFiles(path.join(REPO_ROOT, "packages/pi/src"))
	const stackFile = path.join(REPO_ROOT, "alchemy.run.ts")

	const constants = collectStringConstants([...apiFiles, ...mcpFiles, ...piFiles, stackFile])
	const workerFiles = [...apiFiles, ...mcpFiles, stackFile]
	const readsByName = new Map<string, Array<string>>()

	for (const file of workerFiles) {
		const rel = path.relative(REPO_ROOT, file).replaceAll("\\", "/")
		const cleaned = stripComments(fs.readFileSync(file, "utf8"))
		for (const name of extractReadsFromSource(cleaned, constants)) {
			const existing = readsByName.get(name)
			if (existing === undefined) {
				readsByName.set(name, [rel])
			} else {
				existing.push(rel)
			}
		}
	}
	return { readsByName }
}

describe("Worker config manifest guard", () => {
	it("contains unique, well-typed entries and matches every secret, var, and binding read by Workers", () => {
		const seenNames = new Set<string>()
		const duplicates: Array<string> = []
		for (const entry of WORKER_CONFIG_MANIFEST) {
			if (seenNames.has(entry.name)) {
				duplicates.push(entry.name)
			}
			seenNames.add(entry.name)
			expect(entry.workers.length, `${entry.name} must list owning Workers`).toBeGreaterThan(0)
			expect(
				entry.description.trim().length,
				`${entry.name} must have a description`,
			).toBeGreaterThan(0)
		}
		expect(duplicates).toEqual([])

		const { readsByName } = scanWorkerConfigReads()

		const unlisted: Array<string> = []
		for (const [name, files] of [...readsByName.entries()].toSorted(([a], [b]) =>
			a.localeCompare(b),
		)) {
			if (!WORKER_CONFIG_BY_NAME.has(name)) {
				unlisted.push(`${name} (read in ${files.join(", ")})`)
			}
		}
		expect(
			unlisted,
			"Worker code reads config/secret/binding names missing from packages/pi/src/ConfigManifest.ts",
		).toEqual([])

		const unread: Array<string> = []
		for (const entry of WORKER_CONFIG_MANIFEST) {
			if (!readsByName.has(entry.name)) {
				unread.push(`${entry.name} (${entry.kind})`)
			}
		}
		expect(
			unread,
			"packages/pi/src/ConfigManifest.ts lists config/secret/binding names that no Worker reads",
		).toEqual([])
	})

	it("catches synthetic unlisted reads and synthetic unread manifest entries", () => {
		const constants = new Map<string, string>([["EXTRA_SECRET_ENV", "CHECKFU_EXTRA_SECRET"]])
		const found = extractReadsFromSource(
			'const a = Config.String("CHECKFU_UNLISTED_FLAG"); const b = optionalSecret(EXTRA_SECRET_ENV);',
			constants,
		)
		expect(found.has("CHECKFU_UNLISTED_FLAG")).toBe(true)
		expect(found.has("CHECKFU_EXTRA_SECRET")).toBe(true)
		expect(WORKER_CONFIG_BY_NAME.has("CHECKFU_UNLISTED_FLAG")).toBe(false)
		expect(WORKER_CONFIG_BY_NAME.has("CHECKFU_EXTRA_SECRET")).toBe(false)
	})

	it("is consumed directly by both checkfu deploy and checkfu doctor", () => {
		const deploySrc = fs.readFileSync(
			path.join(REPO_ROOT, "apps/cli/src/Commands/Deploy.ts"),
			"utf8",
		)
		const doctorSrc = fs.readFileSync(
			path.join(REPO_ROOT, "apps/cli/src/Commands/Doctor.ts"),
			"utf8",
		)
		expect(deploySrc).toContain("@checkfu/pi/config-manifest")
		expect(doctorSrc).toContain("@checkfu/pi/config-manifest")
		expect(DEPLOY_CONFIG_REQUIREMENTS.required_secrets).toContain(API_KEY_SECRET_NAME)
	})
})
