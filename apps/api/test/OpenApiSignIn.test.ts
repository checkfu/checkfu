import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import type * as Schema from "effect/Schema"
import { importOpenApi } from "../src/OpenApi/OpenApiImport.ts"
import { signInOf } from "../src/OpenApi/OpenApiSignIn.ts"

const paths = {
	"/items": { get: { operationId: "listItems", responses: { "200": { description: "ok" } } } },
}

const read = async (document: Schema.JsonObject, base_url?: string) => {
	const imported = await Effect.runPromise(
		importOpenApi(document, undefined, base_url === undefined ? {} : { base_url }),
	)
	return imported.security === undefined || imported.base_url === undefined
		? undefined
		: signInOf(imported.security, imported.base_url)
}

describe("the sign-in an OpenAPI document describes", () => {
	it("lists every declared scheme with where it is sent, or why it cannot be saved", async () => {
		const signIn = await read({
			openapi: "3.0.3",
			info: { title: "Items", version: "1" },
			servers: [
				{ url: "https://{region}.items.example.com" },
				{ url: "https://items.example.com/v2" },
			],
			security: [{ bearer: [] }],
			paths,
			components: {
				securitySchemes: {
					bearer: { type: "http", scheme: "bearer" },
					header: { type: "apiKey", in: "header", name: "X-Api-Key" },
					accept: { type: "apiKey", in: "header", name: "Accept" },
					cookie: { type: "apiKey", in: "cookie", name: "sid" },
					openid: {
						type: "openIdConnect",
						openIdConnectUrl: "https://items.example.com/.well-known/openid-configuration",
					},
					machine: {
						type: "oauth2",
						flows: {
							clientCredentials: { tokenUrl: "https://items.example.com/token", scopes: {} },
						},
					},
				},
			},
		})
		expect(signIn).toEqual({
			base_url: "https://items.example.com/v2",
			credentials: [
				{
					id: "bearer",
					label: "Bearer token",
					credential: {
						type: "static_secret",
						scope: { match: "prefix", targets: ["https://items.example.com/v2"] },
						send: { type: "header", name: "Authorization", value: "Bearer {token}" },
					},
					supported: true,
				},
				{
					id: "header",
					label: "API key",
					credential: {
						type: "static_secret",
						scope: { match: "prefix", targets: ["https://items.example.com/v2"] },
						send: { type: "header", name: "X-Api-Key", value: "{token}" },
					},
					supported: true,
				},
				{
					id: "accept",
					label: "API key",
					supported: false,
					reason: "The Accept header cannot carry a credential.",
				},
				{ id: "openid", label: "OpenID Connect", supported: false, reason: "OpenID Connect" },
				{
					id: "machine",
					label: "OAuth client credentials",
					supported: false,
					reason: "OAuth client credentials",
				},
				{ id: "cookie", label: "cookie", supported: false, reason: "an API key in a cookie" },
			],
		})
	})

	it("scopes a Swagger 2 sign-in to the base_url the toolset was given", async () => {
		const signIn = await read(
			{
				swagger: "2.0",
				info: { title: "Items", version: "1" },
				host: "internal.items.example.com",
				paths,
				securityDefinitions: { key: { type: "apiKey", in: "query", name: "key" } },
			},
			"https://items.example.com/api",
		)
		expect(signIn).toEqual({
			base_url: "https://items.example.com/api",
			credentials: [
				{
					id: "key",
					label: "API key",
					credential: {
						type: "static_secret",
						scope: { match: "prefix", targets: ["https://items.example.com/api"] },
						send: { type: "query", name: "key" },
					},
					supported: true,
				},
			],
		})
	})

	it("describes no credentials for a document without security schemes", async () => {
		expect(
			await read({
				openapi: "3.1.0",
				info: { title: "Items", version: "1" },
				servers: [{ url: "https://items.example.com" }],
				paths,
			}),
		).toEqual({ base_url: "https://items.example.com", credentials: [] })
	})

	it("leaves the user name of a Basic sign-in for the caller and takes the token as its password", async () => {
		const signIn = await read({
			openapi: "3.1.0",
			info: { title: "Items", version: "1" },
			servers: [{ url: "https://items.example.com/" }],
			paths,
			components: { securitySchemes: { login: { type: "http", scheme: "basic" } } },
		})
		expect(signIn?.credentials).toEqual([
			{
				id: "login",
				label: "User name and password",
				credential: {
					type: "static_secret",
					scope: { match: "prefix", targets: ["https://items.example.com/"] },
					send: { type: "basic", username: "", password: "{token}" },
				},
				supported: true,
			},
		])
	})
})
