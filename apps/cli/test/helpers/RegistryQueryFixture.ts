import assert from "node:assert/strict"
import { appendFileSync, readFileSync } from "node:fs"
import * as Schema from "effect/Schema"

const Image = Schema.Struct({ content: Schema.String, digest: Schema.String })
const Fixture = Schema.fromJsonString(
	Schema.Struct({
		account: Schema.String,
		manifests: Schema.Struct({ workspace: Image, native: Image }),
		trace: Schema.String,
	}),
)
assert.ok(process.env["CHECKFU_TEST_REGISTRY"])
const { account, manifests, trace } = Schema.decodeSync(Fixture)(
	readFileSync(process.env["CHECKFU_TEST_REGISTRY"], "utf8"),
)

const password = "issued-private-registry-password"
const authorization = "Basic " + Buffer.from("fixture-user:" + password).toString("base64")
const repository = "/v2/" + account + "/checkfu-sandbox/manifests/"

globalThis.fetch = async (input, init) => {
	const request = new Request(input, init)
	const url = new URL(request.url)
	const auth = request.headers.get("authorization")
	if (url.origin === "https://api.cloudflare.com") {
		assert.equal(request.method, "POST")
		assert.equal(
			url.pathname,
			"/client/v4/accounts/" +
				account +
				"/containers/registries/registry.cloudflare.com/credentials",
		)
		assert.equal(auth === "Bearer fixture-cloudflare-token", true)
		assert.deepEqual(await request.json(), {
			expiration_minutes: 60,
			permissions: ["pull", "push"],
		})
		appendFileSync(trace, "issued\n")
		return Response.json(
			{
				success: true,
				errors: [],
				messages: [],
				result: {
					account_id: account,
					registry_host: "registry.cloudflare.com",
					username: "fixture-user",
					password,
				},
			},
			{ status: 201 },
		)
	}
	if (url.origin === "https://ghcr.io") {
		assert.equal(request.method, "GET")
		if (url.pathname === "/token") {
			assert.equal(auth, null)
			return Response.json({ token: "public-pull-token" })
		}
		assert.equal(auth === "Bearer public-pull-token", true)
		const manifest = Object.values(manifests).find(
			({ digest }) => url.pathname === "/v2/checkfu/sandbox/manifests/" + digest,
		)
		assert.ok(manifest)
		return new Response(manifest.content, {
			headers: { "content-type": "application/vnd.oci.image.manifest.v1+json" },
		})
	}
	assert.equal(url.origin, "https://registry.cloudflare.com")
	assert.equal(request.method, "HEAD")
	const image = Object.entries(manifests).find(
		([, { digest }]) => url.pathname === repository + digest,
	)
	assert.ok(image)
	if (auth !== authorization) {
		return new Response(null, { status: 401 })
	}
	appendFileSync(trace, image[0] + "\n")
	return new Response(null, { status: 200 })
}
