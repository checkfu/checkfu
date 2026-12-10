// @vitest-environment happy-dom
import { grantAt } from "@checkfu/sdk/ArtifactAccess"
import type { JsonArtifact } from "@checkfu/sdk/client"
import { fireEvent, waitFor } from "@testing-library/dom"
import { isDeepStrictEqual } from "node:util"
import { afterEach, expect, it, vi } from "vitest"
// Load lazy components before running against the fixture's fake timers.
import "../src/pages/Artifact.ts"
import "../src/pages/ArtifactViewingLink.ts"
import { button, click, flush, mountRoute, refreshFromVisibility, stubApi } from "./native-dom.ts"

const artifactPath = "/v1/artifacts/art_1"
const publicationPath = `${artifactPath}/publication`
const linkPath = `${artifactPath}/versions/3/links`
const address = `a1-${"a".repeat(25)}`
const url = `https://example.test/p/${address}/`
const listed = { address, version: 1, access: "view", grants: {} } as const
const samePost = { version: 3, publication: listed }
const responses = (visitors: "add" | "write") => ({
	database: { collections: { responses: { visitors } } },
})
const at = "2026-11-27T00:00:00.000Z"

const open = async ({
	refuse = false,
	failRefresh = false,
	initiallyPublished = true,
	visibility,
	followingWithSavedGrant = false,
	currentVersion = 3,
	initialSearch = "",
	onVersionRead,
	database = { bytes: 0, collections: [] },
	linkExpiresAt = () => new Date(Date.now() + 3_600_000).toISOString(),
}: {
	readonly refuse?: boolean
	readonly failRefresh?: boolean
	readonly initiallyPublished?: boolean
	readonly visibility?: "private" | "public"
	readonly followingWithSavedGrant?: boolean
	readonly currentVersion?: number
	readonly initialSearch?: string
	readonly onVersionRead?: (version: number) => Promise<void>
	readonly database?:
		| {
				readonly bytes: number
				readonly collections: ReadonlyArray<{
					name: string
					documents: number
					bytes: number
				} | null>
		  }
		| "unavailable"
	readonly linkExpiresAt?: () => string
} = {}) => {
	const file = {
		type: "artifact_file",
		path: "report.txt",
		sha256: "0".repeat(64),
		size: 4,
		content_type: "text/plain",
	} as const
	const files = initialSearch.includes("path=") ? [file] : []
	let artifact: JsonArtifact = {
		id: "art_1",
		type: "artifact",
		name: "Public report",
		version: currentVersion,
		capabilities: responses(followingWithSavedGrant ? "write" : "add"),
		made_from: null,
		file_count: 0,
		total_bytes: 0,
		files,
		publication: initiallyPublished
			? followingWithSavedGrant
				? {
						...listed,
						url,
						version: null,
						access: "write",
						grants: { responses: "add" },
						published_at: at,
					}
				: { ...listed, url, published_at: at, ...(visibility === undefined ? {} : { visibility }) }
			: null,
		created_at: at,
		updated_at: at,
	}
	const completePublish = Promise.withResolvers<void>()
	const completeUnpublish = Promise.withResolvers<void>()
	const started: Array<string> = []
	let deleted = false
	const sent = stubApi(async ({ path, method, body }) => {
		if (path === "/auth/session") {
			return { body: {} }
		}
		if (path === artifactPath && method === "DELETE") {
			deleted = true
			return { body: { id: artifact.id, type: "artifact_deleted" } }
		}
		if (path === `${artifactPath}/data` && method === "GET") {
			return database === "unavailable"
				? { status: 503, body: { error: { type: "api_error", message: "Summary failed." } } }
				: { body: { type: "artifact_database", artifact_id: artifact.id, ...database } }
		}
		if (path === artifactPath && method === "GET") {
			return failRefresh && artifact.publication === null
				? { status: 503, body: { error: { type: "api_error", message: "Refresh failed." } } }
				: { body: artifact }
		}
		if (path.startsWith("/v1/artifacts?") && method === "GET") {
			return {
				body: { data: deleted ? [] : [artifact], next_page: null },
			}
		}
		if (path === linkPath && method === "POST") {
			return {
				status: 201,
				body: {
					type: "artifact_link",
					artifact_id: "art_1",
					version: 3,
					url: "https://example.test/a/share/",
					access: "read",
					expires_at: linkExpiresAt(),
				},
			}
		}
		const versions = `${artifactPath}/versions/`
		const requestedVersion = path.startsWith(versions) ? path.slice(versions.length) : ""
		if (/^\d+$/u.test(requestedVersion) && method === "GET") {
			await onVersionRead?.(Number(requestedVersion))
			return {
				body: {
					type: "artifact_version",
					made_from: null,
					artifact_id: "art_1",
					version: Number(requestedVersion),
					capabilities: responses("add"),
					file_count: 0,
					total_bytes: 0,
					files,
					created_at: at,
				},
			}
		}
		if (
			method === "GET" &&
			path.startsWith(`${artifactPath}/versions/`) &&
			path.endsWith("/file?file=report.txt")
		) {
			return { body: { ...file, encoding: "utf8", content: "Test" } }
		}
		if (path === publicationPath && method === "POST") {
			const current = artifact.publication
			const expected = {
				version: artifact.version,
				publication:
					current === null
						? null
						: {
								address: current.address,
								version: current.version,
								access: current.access,
								grants: current.grants,
								...(current.visibility === undefined ? {} : { visibility: current.visibility }),
							},
			}
			const condition =
				typeof body === "object" && body !== null && "if_current" in body
					? body.if_current
					: undefined
			if (refuse || !isDeepStrictEqual(condition, expected)) {
				return {
					status: 409,
					body: { error: { type: "conflict_error", message: "Publication changed." } },
				}
			}
			const target =
				typeof body === "object" && body !== null && "version" in body ? body.version : undefined
			const version = target === "latest" ? null : target
			if (version !== null && typeof version !== "number") {
				throw new Error("Expected a publication target")
			}
			const access =
				typeof body === "object" && body !== null && "access" in body ? body.access : undefined
			const publication = artifact.publication ?? {
				address,
				url,
				published_at: at,
				access: "view" as const,
				grants: {},
			}
			const approved: Pick<
				NonNullable<JsonArtifact["publication"]>,
				"access" | "grants"
			> = access === "view" || access === "read" || access === "write"
				? {
						access,
						grants: grantAt(access, version === 1 ? responses("add") : artifact.capabilities),
					}
				: { access: publication.access, grants: publication.grants }
			artifact = { ...artifact, publication: { ...publication, version, ...approved } }
			return { body: artifact }
		}
		if (path.startsWith(`${publicationPath}?`) && method === "DELETE") {
			const expected = new URL(path, "https://example.test").searchParams.get("if_current")
			if (expected !== artifact.publication?.address) {
				return {
					status: 409,
					body: { error: { type: "conflict_error", message: "The publication changed." } },
				}
			}
			artifact = { ...artifact, publication: null }
			return { body: artifact }
		}
		throw new Error(`Unexpected ${method} ${path}`)
	})
	const respond = globalThis.fetch
	vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
		if (typeof input === "string" && input.split("?")[0] === publicationPath) {
			const method = init?.method ?? "GET"
			started.push(method)
			await (method === "POST" ? completePublish.promise : completeUnpublish.promise)
		}
		return respond(input, init)
	})
	const page = await mountRoute("/artifacts/art_1" + initialSearch)
	await page.findByRole("heading", { level: 1 })
	const search = () => {
		const params = new URL(page.location().url, "https://dashboard.test").searchParams
		return Object.fromEntries(
			Array.from(params, ([key, value]) => [key, key === "version" ? Number(value) : value]),
		)
	}
	return {
		...page,
		search,
		sent,
		started,
		completePublish: completePublish.resolve,
		completeUnpublish: completeUnpublish.resolve,
		setServerPublication: (publication: JsonArtifact["publication"]) => {
			artifact = { ...artifact, publication }
		},
		advanceVersion: () => {
			artifact = { ...artifact, version: artifact.version + 1 }
		},
		refresh: refreshFromVisibility,
		deletions: () =>
			sent.filter(({ path, method }) => path === artifactPath && method === "DELETE").length,
		changes: () =>
			sent
				.filter(({ path }) => path.split("?")[0] === publicationPath)
				.map(({ method, body }) => ({ method, body })),
	}
}

afterEach(() => {
	vi.unstubAllGlobals()
})

it.each([5, 1000])(
	"keeps the version control bounded at v%i and preserves the selected file",
	async (latest) => {
		const page = await open({ currentVersion: latest, initialSearch: "?path=report.txt&version=1" })
		const version = await page.findByRole("spinbutton", { name: "Version" })
		const form = version.closest("form")
		if (form === null) {
			throw new Error("Version input must be in its navigation form.")
		}
		const versionRequests = () =>
			page.sent
				.filter(
					({ path, method }) => method === "GET" && path.startsWith(`${artifactPath}/versions/`),
				)
				.map(({ path }) => path)
		expect(form.querySelectorAll("input, select, option, button, a")).toHaveLength(2)
		expect(page.getByRole("spinbutton", { name: "Version" })).toHaveProperty("value", "1")
		await page.findByText("Test")
		expect(versionRequests()).toEqual([
			`${artifactPath}/versions/1`,
			`${artifactPath}/versions/1/file?file=report.txt`,
		])
		const intermediate = latest === 5 ? 3 : 421
		for (const invalid of ["0", String(latest + 1)]) {
			await flush(async () => fireEvent.input(version, { target: { value: invalid } }))
			await flush(async () => fireEvent.submit(form))
			expect(page.search()).toEqual({ path: "report.txt", version: 1 })
		}
		await flush(async () => fireEvent.input(version, { target: { value: String(intermediate) } }))
		expect(versionRequests()).toHaveLength(2)
		await flush(async () => fireEvent.submit(form))
		await waitFor(() =>
			expect(page.search()).toEqual({
				path: "report.txt",
				version: intermediate,
			}),
		)
		await waitFor(() =>
			expect(versionRequests()).toContain(
				`${artifactPath}/versions/${intermediate}/file?file=report.txt`,
			),
		)
		await flush(async () => page.back())
		await waitFor(() =>
			expect(page.getByRole("spinbutton", { name: "Version" })).toHaveProperty("value", "1"),
		)
		const following = page.getByRole("link", { name: `Follow latest (v${latest})` })
		await flush(async () => following.click())
		await waitFor(() => expect(page.search()).toEqual({ path: "report.txt" }))
		await waitFor(() =>
			expect(page.getByRole("spinbutton", { name: "Version" })).toHaveProperty(
				"value",
				String(latest),
			),
		)
		page.advanceVersion()
		await page.refresh()
		await waitFor(() =>
			expect(page.getByRole("spinbutton", { name: "Version" })).toHaveProperty(
				"value",
				String(latest + 1),
			),
		)
		expect(page.changes()).toEqual([])
	},
)

it("resets a drafted version when selecting Latest at the current head", async () => {
	const page = await open({ currentVersion: 5, initialSearch: "?version=5" })
	const input = () => page.getByRole("spinbutton", { name: "Version" })
	const link = () => page.getByRole("link", { name: "Follow latest (v5)" })
	for (const draft of ["2", "3"]) {
		await flush(async () => fireEvent.input(input(), { target: { value: draft } }))
		expect(input()).toHaveProperty("value", draft)
		await flush(async () => link().click())
		await waitFor(() => expect(page.search()).toEqual({}))
		expect(input()).toHaveProperty("value", "5")
	}
	await flush(async () => fireEvent.input(input(), { target: { value: "4" } }))
	page.advanceVersion()
	await page.refresh()
	const updated = await page.findByRole("link", { name: "Follow latest (v6)" })
	expect(input()).toHaveProperty("value", "4")
	await flush(async () => updated.click())
	expect(input()).toHaveProperty("value", "6")
})

it("keeps the requested version visible while its owner read is pending", async () => {
	const requested = Promise.withResolvers<number>()
	const available = Promise.withResolvers<void>()
	const page = await open({
		onVersionRead: (version) => {
			requested.resolve(version)
			return available.promise
		},
	})
	const input = await page.findByRole("spinbutton", { name: "Version" })
	const submit = () => page.getByRole("button", { name: "Go" }).click()
	await flush(async () => fireEvent.input(input, { target: { value: "2" } }))
	try {
		await flush(async () => submit())
		expect(await requested.promise).toBe(2)
		expect(input).toHaveProperty("value", "2")
		await flush(async () => submit())
		expect(input).toHaveProperty("value", "2")
	} finally {
		available.resolve()
	}
	await waitFor(() => expect(page.search()).toEqual({ version: 2 }))
	expect(input).toHaveProperty("value", "2")
})

it("sends the reviewed visibility when editing a private publication", async () => {
	const page = await open({ visibility: "private" })
	await flush(async () => button(page.container, "Follow latest").click())
	await waitFor(() => expect(page.started).toEqual(["POST"]))
	page.completePublish()
	await waitFor(() =>
		expect(page.changes()).toEqual([
			{
				method: "POST",
				body: {
					version: "latest",
					if_current: {
						version: 3,
						publication: { ...listed, visibility: "private" },
					},
				},
			},
		]),
	)
	await page.findByText("The latest version, now v3")
	await page.findByText("Workspace API key required")
})

it.each([
	{ label: "Pin to v3", target: 3, result: "v3, pinned" },
	{ label: "Follow latest", target: "latest", result: "The latest version, now v3" },
])("waits for $label before it can confirm an unpublish", async ({ label, target, result }) => {
	const page = await open()
	const unpublish = () => button(page.container, "Unpublish")
	await flush(async () => {
		button(page.container, label).click()
		unpublish().click()
	})
	await waitFor(() => expect(page.started).toEqual(["POST"]))
	for (const name of ["Pin to v3", "Follow latest", "Unpublish"]) {
		const control = button(page.container, name)
		expect(control.disabled).toBe(true)
		await flush(async () => {
			fireEvent.keyDown(control, { key: "Enter" })
			control.click()
		})
	}
	expect(page.started).toEqual(["POST"])
	expect(page.container.textContent).not.toContain("Its address stops working")
	await flush(async () => page.completePublish())
	await waitFor(() => expect(page.container.textContent).toContain(result))
	await click(unpublish())
	await flush(async () => {
		const confirm = unpublish()
		button(page.container, "Cancel").click()
		confirm.click()
	})
	expect(page.started).toEqual(["POST"])
	await click(unpublish())
	await flush(async () => {
		unpublish().click()
		button(page.container, "Cancel").click()
	})
	await waitFor(() => expect(page.started).toEqual(["POST", "DELETE"]))
	expect(unpublish().disabled).toBe(true)
	expect(button(page.container, "Cancel").disabled).toBe(true)
	await flush(async () => page.completeUnpublish())
	await waitFor(() => expect(page.container.textContent).toContain("Not published."))
	expect(page.container.textContent).not.toContain(url)
	expect(page.changes()).toEqual([
		{ method: "POST", body: { version: target, if_current: samePost } },
		{ method: "DELETE", body: undefined },
	])
})

it("refreshes a stale unpublish confirmation and leaves the replacement public address", async () => {
	const page = await open()
	await click(button(page.container, "Unpublish"))
	const replacement = `a1-${"b".repeat(25)}`
	const replacementUrl = `https://example.test/p/${replacement}/`
	page.setServerPublication({
		...listed,
		address: replacement,
		url: replacementUrl,
		published_at: at,
	})
	await click(button(page.container, "Unpublish"))
	await waitFor(() => expect(page.started).toEqual(["DELETE"]))
	await flush(async () => page.completeUnpublish())
	await waitFor(() => expect(page.container.textContent).toContain(replacementUrl))
	expect(page.container.textContent).not.toContain("Its address stops working")
	const sent = page.sent.find(
		({ method, path }) => method === "DELETE" && path.startsWith(publicationPath),
	)
	expect(sent?.path).toBe(`${publicationPath}?if_current=${encodeURIComponent(address)}`)
	expect(sent?.headers.get("idempotency-key")).toBeTruthy()
})

it("keeps the prior publication and restores every control after a failed change", async () => {
	const page = await open({ refuse: true })
	await click(button(page.container, "Pin to v3"))
	await waitFor(() => expect(page.started).toEqual(["POST"]))
	expect(button(page.container, "Unpublish").disabled).toBe(true)
	await flush(async () => page.completePublish())
	await waitFor(() =>
		expect(page.container.querySelector('[role="alert"]')?.textContent).toContain(
			"Publication changed.",
		),
	)
	expect(page.container.textContent).toContain("v1, pinned")
	expect(page.container.textContent).toContain(url)
	for (const label of ["Pin to v3", "Follow latest", "Unpublish"]) {
		expect(button(page.container, label).disabled).toBe(false)
	}
	expect(page.started).toEqual(["POST"])
})

it("keeps publication busy when the artifact is reopened in the same dashboard", async () => {
	const page = await open()
	await click(button(page.container, "Pin to v3"))
	await waitFor(() => expect(page.started).toEqual(["POST"]))
	await flush(async () => {
		await page.navigate("/artifacts")
	})
	await page.findByRole("heading", { level: 1, name: "Artifacts" })
	await flush(async () => {
		await page.navigate("/artifacts/art_1")
	})
	const follow = button(page.container, "Follow latest")
	expect(follow.disabled).toBe(true)
	await click(follow)
	expect(page.started).toEqual(["POST"])
	await flush(async () => page.completePublish())
	await waitFor(() => expect(button(page.container, "Follow latest").disabled).toBe(false))
	expect(page.container.textContent).toContain("v3, pinned")
})

it("describes erasure of every version and database document before deletion", async () => {
	const page = await open()
	await flush(async () => {
		await page.navigate("/artifacts")
	})
	await waitFor(() => expect(page.container.textContent).toContain("Public report"))
	await flush(async () => {
		await page.navigate("/artifacts/art_1")
	})
	await click(button(page.container, "Delete"))
	expect(page.container.textContent).toContain(
		"every version of its files, and all documents in its database",
	)
	expect(page.container.textContent).toContain(
		"Its public address and every viewing link stop working",
	)
	await click(button(page.container, "Cancel"))
	expect(page.deletions()).toBe(0)
	await click(button(page.container, "Delete"))
	await click(button(page.container, "Delete artifact"))
	await waitFor(() => expect(page.deletions()).toBe(1))
	await waitFor(() => expect(page.container.textContent).toContain("No artifacts yet."))
})

it.each([
	{
		database: {
			bytes: 1536,
			collections: [
				{ name: "responses", documents: 1, bytes: 1024 },
				{ name: "votes", documents: 1, bytes: 512 },
			],
		},
		summary: "currently has 2 documents (1.5 KB)",
	},
	{ database: { bytes: 0, collections: [] }, summary: "currently has no documents" },
	{ database: "unavailable" as const, summary: "database size is unavailable" },
	{ database: { bytes: 0, collections: [null] }, summary: "database size is unavailable" },
])(
	"shows the whole Artifact database only inside the delete confirmation ($summary)",
	async ({ database, summary }) => {
		const page = await open({ database, initialSearch: "?version=1" })
		const summaryReads = () =>
			page.sent.filter(({ path, method }) => path === `${artifactPath}/data` && method === "GET")
		expect(summaryReads()).toHaveLength(0)
		await click(button(page.container, "Delete"))
		await waitFor(() => expect(page.container.textContent).toContain(summary))
		expect(summaryReads()).toHaveLength(1)
		expect(button(page.container, "Delete artifact").disabled).toBe(false)
		const cancel = button(page.container, "Cancel")
		expect(document.activeElement).toBe(cancel)
		await click(cancel)
		expect(page.deletions()).toBe(0)
	},
)

it("removes a revoked address even if the detail refresh fails", async () => {
	const page = await open({ failRefresh: true })
	await click(button(page.container, "Unpublish"))
	await click(button(page.container, "Unpublish"))
	await waitFor(() => expect(page.started).toEqual(["DELETE"]))
	await flush(async () => page.completeUnpublish())
	await waitFor(() => expect(button(page.container, "Publish").disabled).toBe(false))
	expect(page.container.textContent).toContain("Not published.")
	expect(page.container.textContent).not.toContain(url)
})

it("creates an expiring link with the selected data access", async () => {
	const page = await open()
	fireEvent.change(page.getByLabelText("Link data access"), { target: { value: "read" } })
	await click(button(page.container, "Create link"))
	await waitFor(() =>
		expect(page.getByText(/Link ready for v3/).textContent).toContain("Allow data reads"),
	)
	expect(page.sent.filter(({ path }) => path === linkPath)).toMatchObject([
		{ method: "POST", body: { expires_in: 3600, access: "read" } },
	])
	expect(page.container.textContent).toContain("https://example.test/a/share/")
})

it.each(["timer", "click"] as const)(
	"retires the viewing link at its deadline by %s while leaving the public address available",
	async (trigger) => {
		const start = Date.parse(at)
		const page = await open({ linkExpiresAt: () => new Date(start + 1000).toISOString() })
		const viewingUrl = "https://example.test/a/share/"
		const includesLink = (address: string) =>
			page.container.querySelector(`a[href="${address}"]`) !== null
		vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] })
		vi.setSystemTime(start)
		try {
			await flush(async () => fireEvent.click(button(page.container, "Create link")))
			await flush(async () => vi.advanceTimersByTimeAsync(999))
			expect(includesLink(viewingUrl)).toBe(true)
			if (trigger === "timer") {
				await flush(async () => vi.advanceTimersByTimeAsync(1))
			} else {
				vi.setSystemTime(start + 1000)
				const link = page.container.querySelector(`a[href="${viewingUrl}"]`)
				expect(link).not.toBeNull()
				await flush(async () => expect(fireEvent.click(link!)).toBe(false))
			}
			expect(includesLink(viewingUrl)).toBe(false)
			expect(page.container.textContent).toContain("Viewing link for v3 expired.")
			expect(includesLink(url)).toBe(true)
			expect(page.sent.filter(({ path }) => path === linkPath)).toHaveLength(1)
		} finally {
			vi.useRealTimers()
		}
	},
)

it("rechecks a replacement link when the browser resumes after its expiry", async () => {
	const start = Date.parse(at)
	let deadline = start + 1000
	const page = await open({ linkExpiresAt: () => new Date(deadline).toISOString() })
	vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] })
	vi.setSystemTime(start)
	try {
		await flush(async () => fireEvent.click(button(page.container, "Create link")))
		await flush(async () => vi.advanceTimersByTimeAsync(1))
		expect(page.container.textContent).toContain("Link ready for v3")
		deadline = start + 2000
		await flush(async () => fireEvent.click(button(page.container, "Create link")))
		await flush(async () => vi.advanceTimersByTimeAsync(999))
		expect(page.container.textContent).toContain("Link ready for v3")
		vi.setSystemTime(deadline + 1)
		for (const value of ["hidden", "visible"]) {
			Object.defineProperty(document, "visibilityState", { configurable: true, value })
			await flush(async () => document.dispatchEvent(new Event("visibilitychange")))
		}
		Reflect.deleteProperty(document, "visibilityState")
		expect(page.container.textContent).toContain("Viewing link for v3 expired.")
		expect(page.sent.filter(({ path }) => path === linkPath)).toHaveLength(2)
	} finally {
		vi.useRealTimers()
	}
})

it("can publish with write access, repin without widening it, and revoke data access in place", async () => {
	const page = await open({ initiallyPublished: false })
	await flush(async () =>
		fireEvent.change(page.getByLabelText("Public data access"), { target: { value: "write" } }),
	)
	await click(button(page.container, "Publish"))
	await flush(async () => page.completePublish())
	await waitFor(() => expect(page.container.textContent).toContain("responses · Add only"))
	await click(button(page.container, "Pin to v3"))
	await waitFor(() => expect(page.container.textContent).toContain("v3, pinned"))
	expect(page.container.textContent).toContain("responses · Add only")
	await flush(async () =>
		fireEvent.change(page.getByLabelText("Public data access"), { target: { value: "view" } }),
	)
	await click(button(page.container, "Apply access"))
	await flush(async () => page.completePublish())
	await waitFor(() => expect(page.container.textContent).not.toContain("responses · Add only"))
	expect(page.container.textContent).toContain(url)
	expect(page.changes()).toEqual([
		{
			method: "POST",
			body: { version: "latest", access: "write", if_current: { version: 3, publication: null } },
		},
		{
			method: "POST",
			body: {
				version: 3,
				if_current: {
					version: 3,
					publication: { address, version: null, access: "write", grants: { responses: "add" } },
				},
			},
		},
		{
			method: "POST",
			body: {
				version: 3,
				access: "view",
				if_current: {
					version: 3,
					publication: { address, version: 3, access: "write", grants: { responses: "add" } },
				},
			},
		},
	])
})

it("shows expanded grants before approving the same level on the latest version", async () => {
	const page = await open({ followingWithSavedGrant: true })
	expect(page.container.textContent).toContain("responses · Add only")
	expect(page.getByText(/Proposed grants for v3/).textContent).toContain(
		"responses · Read and write",
	)
	expect(page.changes()).toEqual([])
	await click(button(page.container, "Approve updated grants"))
	await flush(async () => page.completePublish())
	await waitFor(() =>
		expect(page.getByText("Public data access updated.").getAttribute("role")).toBe("status"),
	)
	expect(page.container.textContent).not.toContain("responses · Add only")
	expect(button(page.container, "Apply access").disabled).toBe(true)
})

it("keeps a reviewed grant from publishing again if its address is removed concurrently", async () => {
	const page = await open({ followingWithSavedGrant: true })
	await click(button(page.container, "Approve updated grants"))
	await waitFor(() => expect(page.started).toEqual(["POST"]))
	page.setServerPublication(null)
	await flush(async () => page.completePublish())
	await waitFor(() => expect(page.getByRole("alert").textContent).toContain("Publication changed."))
	await page.refresh()
	await waitFor(() => expect(page.container.textContent).toContain("Not published."))
	expect(page.container.textContent).not.toContain(url)
})

it("drops an unsubmitted grant when the publication address changes", async () => {
	const page = await open({ followingWithSavedGrant: true })
	await flush(async () =>
		fireEvent.change(page.getByLabelText("Public data access"), { target: { value: "view" } }),
	)
	expect(button(page.container, "Apply access").disabled).toBe(false)
	const replacement = `a1-${"b".repeat(25)}`
	page.setServerPublication({
		address: replacement,
		url: `https://example.test/p/${replacement}/`,
		version: null,
		access: "write",
		grants: { responses: "write" },
		published_at: at,
	})
	await page.refresh()
	await waitFor(() =>
		expect(page.getByRole("option", { name: "Allow data writes", selected: true })).toBeDefined(),
	)
	expect(button(page.container, "Apply access").disabled).toBe(true)
	expect(page.changes()).toEqual([])
})
