import { ArtifactMountParams } from "@checkfu/sdk/Api"
import { isArtifactMountName } from "@checkfu/sdk/PathSegment"
import { isRepositoryUrl } from "@checkfu/sdk/Repository"
import * as Schema from "effect/Schema"
import { describe, expect, it } from "vitest"
import { resourceDraftsOf } from "../src/automation-context.ts"
import { editRepositoryUrl } from "../src/repository-url-edit.ts"
import {
	artifactMountError,
	checkoutOf,
	namesResource,
	resourceBody,
	resourceIdentity,
} from "../src/session-resources.ts"
import { emptyDraft } from "../src/new-resource.ts"
import { reusableResources, sessionResourceInput } from "../src/session-resource-input.ts"
import type { ResourceDraft } from "../src/session-resources.ts"
import { describeResource } from "../src/session-resource-summary.ts"

const repository = (fields: Partial<Extract<ResourceDraft, { type: "github_repository" }>>) =>
	({
		type: "github_repository",
		url: "https://github.com/acme/api",
		token: "",
		checkout: "",
		checkoutKind: "default",
		mountPath: "",
		access: "read_write",
		...fields,
	}) satisfies ResourceDraft

describe("session resources", () => {
	it("retains checkout settings only for the same repository", () => {
		const [draft] = resourceDraftsOf([
			{
				type: "github_repository",
				url: "https://github.com/acme/api",
				depth: 2,
				sparse_paths: ["packages/api"],
			},
		])
		if (draft?.type !== "github_repository") {
			throw new Error("Expected a repository draft")
		}
		const same = "https://github.com/Acme/API.git"
		expect(resourceBody({ ...draft, ...editRepositoryUrl(draft, same) })).toEqual({
			type: "github_repository",
			url: "https://github.com/Acme/API",
			depth: 2,
			sparse_paths: ["packages/api"],
		})
		const url = "https://github.com/acme/docs"
		expect(resourceBody({ ...draft, ...editRepositoryUrl(draft, url) })).toEqual({
			type: "github_repository",
			url,
		})
	})

	it("omits the default Artifact directory and includes an explicit directory in the body and identity", () => {
		const draft = { type: "artifact", artifactId: "art_1", version: "3", mountPath: "" } as const
		expect(resourceBody(draft)).toEqual({ type: "artifact", artifact_id: "art_1", version: 3 })
		const today = { ...draft, mountPath: "today's report" }
		const yesterday = { ...draft, artifactId: "art_2", version: "2", mountPath: "yesterday" }
		expect(resourceBody(today)).toEqual({
			type: "artifact",
			artifact_id: "art_1",
			version: 3,
			mount_path: "today's report",
		})
		expect(resourceBody(yesterday)).toEqual({
			type: "artifact",
			artifact_id: "art_2",
			version: 2,
			mount_path: "yesterday",
		})
		expect(resourceIdentity(today)).not.toEqual(resourceIdentity(draft))
	})

	it("keeps an Artifact open for saving, which starts from the current version", () => {
		const draft = {
			type: "artifact",
			artifactId: "art_1",
			version: "",
			mountPath: "notes",
			access: "read_write",
		} as const
		const body = {
			type: "artifact",
			artifact_id: "art_1",
			access: "read_write",
			mount_path: "notes",
		} as const
		expect(resourceBody(draft)).toEqual(body)
		expect(resourceDraftsOf([body])).toMatchObject([draft])
		const mounted = {
			id: "sesrsc_1",
			type: "artifact",
			artifact_id: "art_1",
			version: 4,
			manifest: "a".repeat(64),
			name: "Notes",
			mount_path: "/mnt/artifacts/notes",
			created_at: "2026-01-01T00:00:00.000Z",
			updated_at: "2026-01-01T00:00:00.000Z",
		} as const
		expect(sessionResourceInput({ ...mounted, access: "read_write" })).toEqual(body)
		expect(sessionResourceInput(mounted)).toEqual({
			type: "artifact",
			artifact_id: "art_1",
			version: 4,
			mount_path: "notes",
		})
		expect(describeResource({ ...mounted, access: "read_write" }).detail).toBe("v4 · writable")
	})

	it("checks explicit Artifact directories against the Session create contract", () => {
		expect(artifactMountError("")).toBeUndefined()
		const schemaAccepts = Schema.is(ArtifactMountParams.fields.mount_path)
		for (const valid of [".notes", "Daily report", "é".repeat(504), "🗂".repeat(504)]) {
			expect(isArtifactMountName(valid)).toBe(schemaAccepts(valid))
			expect(artifactMountError(valid)).toBeUndefined()
		}
		for (const invalid of [
			".",
			"..",
			"/mnt/artifacts/today",
			"reports/today",
			String.raw`\today`,
			"x\u0000",
			"é".repeat(505),
			"🗂".repeat(505),
			"\ud800",
		]) {
			expect(isArtifactMountName(invalid)).toBe(schemaAccepts(invalid))
			expect(artifactMountError(invalid)).toContain("single directory name")
		}
	})

	it("sends only what was filled in, so the API applies its defaults", () => {
		expect(resourceBody(repository({ url: " https://github.com/acme/api " }))).toEqual({
			type: "github_repository",
			url: "https://github.com/acme/api",
		})
		expect(
			resourceBody({
				type: "memory_store",
				memoryStoreId: "memstore_1",
				access: "read_write",
				instructions: "",
			}),
		).toEqual({
			type: "memory_store",
			memory_store_id: "memstore_1",
			access: "read_write",
		})
		expect(resourceBody({ type: "skill", artifactId: "art_1", version: " 3 " })).toEqual({
			type: "skill",
			artifact_id: "art_1",
			version: 3,
		})
	})

	it("identifies whether a repository needs a token without recording its value", () => {
		const first = repository({ token: "ghp_old" })
		const replaced = repository({ token: "ghp_new" })
		const missing = repository({ token: "" })
		expect(resourceBody(first)).toMatchObject({ authorization_token: "ghp_old" })
		expect(resourceIdentity(first)).toEqual(resourceIdentity(replaced))
		expect(resourceIdentity(first)).toMatchObject({ requires_token: true })
		expect(resourceIdentity(missing)).not.toHaveProperty("requires_token")
		expect(resourceIdentity(missing)).toEqual(resourceIdentity(repository({ token: "" })))
		expect(resourceIdentity(first)).not.toEqual(resourceIdentity(missing))
		expect(resourceIdentity(first)).not.toHaveProperty("authorization_token")
		expect(JSON.stringify(resourceIdentity(first))).not.toContain("ghp_old")
		const incomplete = repository({ checkoutKind: "commit", checkout: "abc", token: "ghp_old" })
		expect(resourceIdentity(incomplete)).toMatchObject({ checkout: "abc", requires_token: true })
		expect(JSON.stringify(resourceIdentity(incomplete))).not.toContain("ghp_old")
		expect(resourceIdentity(repository({ url: "https://github.com/acme/web" }))).not.toEqual(
			resourceIdentity(first),
		)
	})

	it("uses the selected checkout kind and validates commit IDs independently of branch names", () => {
		const sha = "a".repeat(40)
		expect(checkoutOf("default", "")).toEqual({})
		expect(
			resourceBody(repository({ checkoutKind: "commit", checkout: sha.toUpperCase() })),
		).toMatchObject({
			checkout: { type: "commit", sha },
		})
		expect(checkoutOf("pull_request", " 12 ")).toEqual({
			checkout: { type: "pull_request", number: 12 },
		})
		for (const wrong of ["", "0", "1.5", "#12"]) {
			expect(checkoutOf("pull_request", wrong)).toEqual({
				error: "Enter the pull request's number.",
			})
		}
		for (const abbreviated of ["a1b2", "a1b2c3d", "a".repeat(39)]) {
			expect(checkoutOf("commit", abbreviated)).toEqual({
				error: "Enter the full 40-character commit ID.",
			})
		}
		expect(() => resourceBody(repository({ checkoutKind: "commit", checkout: "a1b2c3d" }))).toThrow(
			"full 40-character",
		)
		for (const name of ["release/1.0", "a1b2c3d", sha]) {
			expect(resourceBody(repository({ checkoutKind: "branch", checkout: name }))).toMatchObject({
				checkout: { type: "branch", name },
			})
		}
	})

	it("keeps unpinned paths invalid and clears the previous checkout and token when replacing a repository", () => {
		const draft = repository({ checkoutKind: "branch", checkout: "release/next", token: "fixture" })
		const sha = "a".repeat(40)
		for (const url of [
			`${draft.url}/tree/release/next`,
			`${draft.url}/blob/main/README.md`,
			`${draft.url}/commit/abcdef0`,
			`https://github.com.invalid/acme/api/commit/${sha}`,
		]) {
			const edited = editRepositoryUrl(draft, url)
			expect(edited.url).toBe(url)
			expect(isRepositoryUrl(edited.url)).toBe(false)
			expect(edited.checkoutKind).not.toBe("commit")
		}
		const typed = editRepositoryUrl(draft, `${draft.url}/comm`)
		expect(typed).toMatchObject({ checkout: "release/next", token: "fixture" })
		const next = editRepositoryUrl(
			{ ...draft, ...typed },
			`${draft.url}/commit/${sha.toUpperCase()}`,
		)
		expect(next).toEqual({
			url: draft.url,
			checkoutKind: "commit",
			checkout: sha,
			token: "fixture",
		})
		for (const link of ["pull/12", "pull/12/files?w=1"]) {
			expect(editRepositoryUrl(draft, `${draft.url}/${link}`)).toEqual({
				url: draft.url,
				checkoutKind: "pull_request",
				checkout: "12",
				token: "fixture",
			})
		}
		expect(editRepositoryUrl({ ...draft, ...next }, "https://github.com/acme/web")).toEqual({
			url: "https://github.com/acme/web",
			checkoutKind: "default",
			checkout: "",
			token: "",
		})
	})

	it("includes read-only access when selected", () => {
		expect(resourceBody(repository({ access: "read_only" }))).toMatchObject({ access: "read_only" })
		expect(resourceBody(repository({ access: "read_write" }))).not.toHaveProperty("access")
	})

	it("says a mounted File is deleted, and leaves it out of a copy of the session", () => {
		const file = (id: string, file_status: "available" | "deleted") =>
			({
				id,
				type: "file",
				file_id: `file_${id}`,
				size: 1200,
				sha256: "ab",
				mount_path: `/mnt/session/uploads/${id}.txt`,
				file_status,
				created_at: "2026-11-24T00:00:00.000Z",
				updated_at: "2026-11-24T00:00:00.000Z",
			}) as const
		expect(describeResource(file("kept", "available"))).toEqual({
			label: "File",
			name: "/mnt/session/uploads/kept.txt",
			detail: "1.2 KB · read-only",
		})
		expect(describeResource(file("gone", "deleted"))).toEqual({
			label: "File",
			name: "/mnt/session/uploads/gone.txt",
			detail: "deleted",
		})
		expect(
			reusableResources([file("kept", "available"), file("gone", "deleted")]).map(({ id }) => id),
		).toEqual(["kept"])
	})

	it("describes a mounted resource in a line", () => {
		expect(
			describeResource({
				id: "sesrsc_1",
				type: "memory_store",
				memory_store_id: "memstore_1",
				access: "read_only",
				instructions: null,
				name: "Notes",
				description: "",
				mount_path: "/mnt/memory/notes",
				created_at: "2026-11-24T00:00:00.000Z",
				updated_at: "2026-11-24T00:00:00.000Z",
			}),
		).toEqual({ label: "Memory store", name: "Notes", detail: "read-only" })
		expect(
			describeResource({
				id: "sesrsc_2",
				type: "github_repository",
				url: "https://github.com/acme/api",
				mount_path: "/workspace/api",
				checkout: null,
				access: "read_only",
				created_at: "2026-11-24T00:00:00.000Z",
				updated_at: "2026-11-24T00:00:00.000Z",
			}),
		).toEqual({
			label: "Repository",
			name: "https://github.com/acme/api",
			detail: "default branch · read-only",
		})
	})

	it("counts a row as ready only once it names what it mounts", () => {
		const types = ["github_repository", "memory_store", "artifact", "skill"] as const
		expect(types.map((type) => namesResource(emptyDraft(type)))).toEqual([
			false,
			false,
			false,
			false,
		])
		expect(namesResource(repository({ url: "  " }))).toBe(false)
		expect(namesResource(repository({}))).toBe(true)
		expect(
			namesResource({
				type: "memory_store",
				memoryStoreId: "memstore_1",
				access: "read_only",
				instructions: "",
			}),
		).toBe(true)
		expect(namesResource({ type: "skill", artifactId: "art_1", version: "" })).toBe(true)
	})
})
