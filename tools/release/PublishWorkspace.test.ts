import { describe, expect, it } from "vitest"
import { buildSignedR2Put, encodeS3Key, toPublicWorkspaceManifest } from "./PublishWorkspace.ts"

describe("PublishWorkspace", () => {
	it("strips local runner file paths when formatting the public commit manifest", () => {
		const publicManifest = toPublicWorkspaceManifest({
			commit: "a".repeat(40),
			packages: {
				"@checkfu/sdk": {
					name: "@checkfu/sdk",
					version: "0.0.0-oss.aaaaaaaaaaaa",
					filename: "checkfu-sdk-1234.tgz",
					key: "@checkfu/sdk/-/1234.tgz",
					file: "/tmp/runner/checkfu-sdk-1234.tgz",
					sha256: "1234",
					integrity: "sha512-abc==",
					url: "https://pkg.checkfu.com/@checkfu/sdk/-/1234.tgz",
				},
			},
		})
		expect(publicManifest).toEqual({
			commit: "a".repeat(40),
			packages: {
				"@checkfu/sdk": {
					name: "@checkfu/sdk",
					version: "0.0.0-oss.aaaaaaaaaaaa",
					filename: "checkfu-sdk-1234.tgz",
					key: "@checkfu/sdk/-/1234.tgz",
					sha256: "1234",
					integrity: "sha512-abc==",
					url: "https://pkg.checkfu.com/@checkfu/sdk/-/1234.tgz",
				},
			},
		})
		expect("file" in (publicManifest.packages["@checkfu/sdk"] ?? {})).toBe(false)
	})

	it("percent-encodes scoped package object keys while preserving path slashes", () => {
		expect(encodeS3Key("@checkfu/sdk/-/abcd.tgz")).toBe("%40checkfu/sdk/-/abcd.tgz")
		expect(encodeS3Key("manifests/0123456789abcdef.json")).toBe("manifests/0123456789abcdef.json")
	})

	it("signs deterministic AWS4-HMAC-SHA256 PUT requests for R2 object uploads", () => {
		const signed = buildSignedR2Put({
			accountId: "0123456789abcdef0123456789abcdef",
			accessKeyId: "test-access-key",
			secretAccessKey: "test-secret-key",
			bucket: "checkfu-packages",
			key: "@checkfu/sdk/-/deadbeef.tgz",
			body: new Uint8Array([1, 2, 3]),
			contentType: "application/gzip",
			cacheControl: "public, max-age=31536000, immutable",
			now: new Date("2026-12-05T12:00:00.000Z"),
		})
		expect(signed.url).toBe(
			"https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com/checkfu-packages/%40checkfu/sdk/-/deadbeef.tgz",
		)
		expect(signed.headers["x-amz-date"]).toBe("20261205T120000Z")
		expect(signed.headers["cache-control"]).toBe("public, max-age=31536000, immutable")
		expect(signed.headers.authorization).toMatch(
			/^AWS4-HMAC-SHA256 Credential=test-access-key\/20261205\/auto\/s3\/aws4_request, SignedHeaders=cache-control;content-type;host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/u,
		)
	})
})
