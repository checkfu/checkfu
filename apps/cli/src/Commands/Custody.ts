import type { RewrapCustodyBody } from "@checkfu/sdk/Api"
import * as Effect from "effect/Effect"
import type { CheckfuClient } from "../Client.ts"
import { CliFailure, failure, formatClientError } from "../Errors.ts"
import { renderOutput } from "../RootCommand.ts"

/** Rewraps every page from the given cursor to the end, and fails when a secret stayed locked. */
export const sweepCustody = (client: CheckfuClient, { direction, cursor }: RewrapCustodyBody) =>
	Effect.gen(function* () {
		const totals = { updated: 0, skipped: 0, locked: 0 }
		let next = cursor
		do {
			const resume = next
			const page = yield* client.api.custody
				.rewrap({ payload: { direction, ...(next === undefined ? {} : { cursor: next }) } })
				.pipe(
					Effect.mapError((error) => {
						const { message, exitCode } = formatClientError(error, client.baseUrl)
						return new CliFailure({
							message:
								resume === undefined
									? message
									: `${message}\nThe sweep stopped after ${totals.updated} updated, ${totals.skipped} skipped and ${totals.locked} locked. Continue it with --cursor '${resume}'. Keep the old key until a whole sweep reports 0 updated and 0 locked.`,
							exitCode,
						})
					}),
				)
			totals.updated += page.updated
			totals.skipped += page.skipped
			totals.locked += page.locked
			next = page.next_cursor ?? undefined
		} while (next !== undefined)
		yield* renderOutput({ type: "custody_rewrap", ...totals, next_cursor: null })
		if (totals.locked > 0) {
			return yield* failure(
				`${totals.locked} stored secret(s) are locked. Do not remove a key. For up to 24 hours after a deploy, parts of the stage still run the previous one and count as locked: sweep again later. If they stay locked, no key in CHECKFU_VAULT_ENCRYPTION_KEYS opens them: add the one that sealed them, deploy and sweep again.`,
			)
		}
	})
