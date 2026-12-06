import * as Schema from "effect/Schema"
import { createHash, createHmac } from "node:crypto"
import { readFile } from "node:fs/promises"
import { resolve } from "node:path"

const PackedArtifactSchema = Schema.Struct({
	name: Schema.String,
	version: Schema.String,
	filename: Schema.String,
	key: Schema.String,
	file: Schema.String,
	sha256: Schema.String,
	integrity: Schema.String,
	url: Schema.String,
})

const PackedManifestSchema = Schema.fromJsonString(
	Schema.Struct({
		commit: Schema.String,
		packages: Schema.Record(Schema.String, PackedArtifactSchema),
	}),
)

export interface PublicWorkspaceArtifact {
	readonly name: string
	readonly version: string
	readonly filename: string
	readonly key: string
	readonly sha256: string
	readonly integrity: string
	readonly url: string
}

export interface PublicWorkspaceManifest {
	readonly commit: string
	readonly packages: Readonly<Record<string, PublicWorkspaceArtifact>>
}

const IMMUTABLE_CACHE_CONTROL = "public, max-age=31536000, immutable"

const sha256Hex = (data: Uint8Array | string): string =>
	createHash("sha256").update(data).digest("hex")

const hmacSha256 = (key: Uint8Array | string, data: string): Uint8Array =>
	new Uint8Array(createHmac("sha256", key).update(data).digest())

export const encodeS3Key = (key: string): string =>
	key
		.split("/")
		.map((segment) =>
			encodeURIComponent(segment).replaceAll(
				/[!'()*]/gu,
				(char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
			),
		)
		.join("/")

export const toPublicWorkspaceManifest = (
	manifest: typeof PackedManifestSchema.Type,
): PublicWorkspaceManifest => {
	const packages: Record<string, PublicWorkspaceArtifact> = {}
	for (const [name, artifact] of Object.entries(manifest.packages)) {
		packages[name] = {
			name: artifact.name,
			version: artifact.version,
			filename: artifact.filename,
			key: artifact.key,
			sha256: artifact.sha256,
			integrity: artifact.integrity,
			url: artifact.url,
		}
	}
	return { commit: manifest.commit, packages }
}

interface SignedS3PutOptions {
	readonly accountId: string
	readonly accessKeyId: string
	readonly secretAccessKey: string
	readonly bucket: string
	readonly key: string
	readonly body: Uint8Array<ArrayBuffer>
	readonly contentType: string
	readonly cacheControl: string
	readonly now?: Date
}

export const buildSignedR2Put = (options: SignedS3PutOptions) => {
	const now = options.now ?? new Date()
	const iso = now.toISOString().replaceAll(/[:-]|\.\d{3}/gu, "")
	const amzDate = `${iso.slice(0, 8)}T${iso.slice(9, 15)}Z`
	const dateStamp = iso.slice(0, 8)
	const region = "auto"
	const service = "s3"
	const host = `${options.accountId}.r2.cloudflarestorage.com`
	const canonicalUri = `/${encodeS3Key(options.bucket)}/${encodeS3Key(options.key)}`
	const payloadHash = sha256Hex(options.body)

	const signedHeaderPairs: ReadonlyArray<readonly [string, string]> = [
		["cache-control", options.cacheControl],
		["content-type", options.contentType],
		["host", host],
		["x-amz-content-sha256", payloadHash],
		["x-amz-date", amzDate],
	]
	const canonicalHeaders = `${signedHeaderPairs.map(([k, v]) => `${k}:${v}`).join("\n")}\n`
	const signedHeaders = signedHeaderPairs.map(([k]) => k).join(";")
	const canonicalRequest = [
		"PUT",
		canonicalUri,
		"",
		canonicalHeaders,
		signedHeaders,
		payloadHash,
	].join("\n")

	const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`
	const stringToSign = [
		"AWS4-HMAC-SHA256",
		amzDate,
		credentialScope,
		sha256Hex(canonicalRequest),
	].join("\n")

	const kDate = hmacSha256(`AWS4${options.secretAccessKey}`, dateStamp)
	const kRegion = hmacSha256(kDate, region)
	const kService = hmacSha256(kRegion, service)
	const kSigning = hmacSha256(kService, "aws4_request")
	const signature = Buffer.from(hmacSha256(kSigning, stringToSign)).toString("hex")

	return {
		url: `https://${host}${canonicalUri}`,
		headers: {
			"cache-control": options.cacheControl,
			"content-type": options.contentType,
			"x-amz-content-sha256": payloadHash,
			"x-amz-date": amzDate,
			authorization: `AWS4-HMAC-SHA256 Credential=${options.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
		},
	}
}

const isLive = async (url: string): Promise<boolean> => {
	try {
		const response = await fetch(url, { method: "HEAD" })
		return response.ok
	} catch {
		return false
	}
}

const uploadObject = async (options: SignedS3PutOptions): Promise<void> => {
	const { url, headers } = buildSignedR2Put(options)
	const response = await fetch(url, {
		method: "PUT",
		headers,
		body: options.body,
	})
	if (!response.ok) {
		const detail = await response.text().catch(() => "")
		throw new Error(
			`R2 upload failed for ${options.key} (${response.status} ${response.statusText}): ${detail.slice(0, 300)}`,
		)
	}
}

interface PublishWorkspaceOptions {
	readonly manifestPath: string
	readonly bucket: string
	readonly baseUrl: string
	readonly accountId: string
	readonly accessKeyId: string
	readonly secretAccessKey: string
}

const publishWorkspace = async (options: PublishWorkspaceOptions): Promise<void> => {
	const raw = await readFile(options.manifestPath, "utf8")
	const manifest = Schema.decodeSync(PackedManifestSchema)(raw)
	const base = options.baseUrl.replace(/\/+$/u, "")

	let uploaded = 0
	let skipped = 0
	for (const artifact of Object.values(manifest.packages)) {
		if (await isLive(artifact.url)) {
			skipped += 1
			process.stdout.write(`[publish-workspace] Already live: ${artifact.url}\n`)
			continue
		}
		const body = new Uint8Array(await readFile(artifact.file))
		await uploadObject({
			accountId: options.accountId,
			accessKeyId: options.accessKeyId,
			secretAccessKey: options.secretAccessKey,
			bucket: options.bucket,
			key: artifact.key,
			body,
			contentType: "application/gzip",
			cacheControl: IMMUTABLE_CACHE_CONTROL,
		})
		if (!(await isLive(artifact.url))) {
			throw new Error(`Uploaded ${artifact.key}, but HEAD ${artifact.url} did not return 200.`)
		}
		uploaded += 1
		process.stdout.write(`[publish-workspace] Uploaded: ${artifact.url}\n`)
	}

	const publicManifest = toPublicWorkspaceManifest(manifest)
	const manifestKey = `manifests/${manifest.commit}.json`
	const manifestUrl = `${base}/${manifestKey}`
	const manifestBytes = new TextEncoder().encode(`${JSON.stringify(publicManifest, null, "\t")}\n`)
	await uploadObject({
		accountId: options.accountId,
		accessKeyId: options.accessKeyId,
		secretAccessKey: options.secretAccessKey,
		bucket: options.bucket,
		key: manifestKey,
		body: manifestBytes,
		contentType: "application/json",
		cacheControl: IMMUTABLE_CACHE_CONTROL,
	})
	if (!(await isLive(manifestUrl))) {
		throw new Error(`Uploaded ${manifestKey}, but HEAD ${manifestUrl} did not return 200.`)
	}
	process.stdout.write(
		`[publish-workspace] Published ${manifestUrl} (${uploaded} uploaded, ${skipped} already live).\n`,
	)
}

const requireEnv = (name: string): string => {
	const value = process.env[name]?.trim()
	if (value === undefined || value.length === 0) {
		throw new Error(`Missing required environment variable: ${name}`)
	}
	return value
}

const parseCli = (argv: ReadonlyArray<string>): PublishWorkspaceOptions => {
	let manifestPath: string | undefined
	let bucket = "checkfu-packages"
	let baseUrl = "https://pkg.checkfu.com"
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i]
		const next = argv[i + 1]
		if (arg === "--manifest" && next !== undefined) {
			manifestPath = resolve(next)
			i += 1
		} else if (arg === "--bucket" && next !== undefined) {
			bucket = next
			i += 1
		} else if (arg === "--base-url" && next !== undefined) {
			baseUrl = next
			i += 1
		} else if (arg === "--help" || arg === "-h") {
			process.stdout.write(
				"Usage: bun tools/release/PublishWorkspace.ts --manifest <path> [--bucket checkfu-packages] [--base-url https://pkg.checkfu.com]\n",
			)
			process.exit(0)
		} else {
			throw new Error(`Unknown argument: ${arg}`)
		}
	}
	if (manifestPath === undefined) {
		throw new Error("Missing required --manifest <path> argument.")
	}
	return {
		manifestPath,
		bucket,
		baseUrl,
		accountId: requireEnv("PKG_R2_ACCOUNT_ID"),
		accessKeyId: requireEnv("PKG_R2_ACCESS_KEY_ID"),
		secretAccessKey: requireEnv("PKG_R2_SECRET_ACCESS_KEY"),
	}
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === import.meta.filename) {
	await publishWorkspace(parseCli(process.argv.slice(2)))
}
