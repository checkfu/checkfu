import { ListingStore } from "@checkfu/domain/Listing/ListingStore"
import { RuntimeContext } from "alchemy/RuntimeContext"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import { expect, it } from "vitest"
import { initializedListing } from "../src/PostgresListing.ts"

const baseStore = (work: Array<string>) =>
	ListingStore.of({
		get: (_kind, id) =>
			Effect.sync(() => {
				work.push(id)
				return null
			}),
		page: () =>
			Effect.sync(() => {
				work.push("page")
				return { entries: [], cursor: null }
			}),
		record: () =>
			Effect.sync(() => {
				work.push("record")
			}),
	})

it("retries listing initialization once without touching rows until it succeeds", () =>
	Effect.runPromise(
		Effect.gen(function* () {
			const work: Array<string> = []
			let attempts = 0
			const lost = new Error("Temporary database disconnect.")
			const listing = yield* initializedListing(
				baseStore(work),
				Effect.suspend(() => (++attempts === 1 ? Effect.fail(lost) : Effect.void)),
			)
			const failed = yield* Effect.exit(listing.get("webhook", "first"))
			expect(failed).toEqual(Exit.die(lost))
			expect(work).toEqual([])
			yield* listing.record([])
			yield* listing.page(
				{ kind: "webhook", include_archived: false, agent_id: null, order: "asc" },
				{ after: undefined, take: 1 },
			)
			yield* listing.get("webhook", "last")
			expect(attempts).toBe(2)
			expect(work).toEqual(["record", "page", "last"])
		}).pipe(Effect.provide(RuntimeContext.phantom)),
	))

it("shares one successful listing initialization after an abandoned attempt", () =>
	Effect.runPromise(
		Effect.gen(function* () {
			const work: Array<string> = []
			let attempts = 0
			const started = yield* Deferred.make<void>()
			const finish = yield* Deferred.make<void>()
			const listing = yield* initializedListing(
				baseStore(work),
				Effect.suspend(() =>
					++attempts === 1
						? Effect.never
						: Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(finish))),
				),
			)
			const abandoned = yield* Effect.forkChild(listing.get("webhook", "abandoned"), {
				startImmediately: true,
			})
			expect(attempts).toBe(1)
			yield* Fiber.interrupt(abandoned)
			const first = yield* Effect.forkChild(listing.get("webhook", "first"), {
				startImmediately: true,
			})
			yield* Deferred.await(started)
			const second = yield* Effect.forkChild(listing.get("webhook", "second"), {
				startImmediately: true,
			})
			expect(attempts).toBe(2)
			expect(work).toEqual([])
			yield* Deferred.succeed(finish, undefined)
			yield* Fiber.join(first)
			yield* Fiber.join(second)
			expect(attempts).toBe(2)
			expect(work.toSorted()).toEqual(["first", "second"])
		}).pipe(Effect.provide(RuntimeContext.phantom)),
	))
