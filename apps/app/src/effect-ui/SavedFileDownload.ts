import { Callout } from "@checkfu/ui/controls"
import { Command } from "effect/ui"
import type { Html } from "effect/ui/html"
import { Effect, Schema } from "effect"
import { SignInNewTab } from "./SignInNewTab.ts"

const DownloadIssue = Schema.Struct({
	message: Schema.String,
	signedOut: Schema.Boolean,
	stale: Schema.Boolean,
})
export const DownloadResult = Schema.NullOr(DownloadIssue)

export class DownloadSavedFile extends Command.Service<DownloadSavedFile>()(
	"dashboard/DownloadSavedFile",
	{
		args: { id: Schema.String, filename: Schema.String },
		success: DownloadResult,
		mode: "switch",
	},
) {
	static readonly layer = this.toLayer(({ id, filename }) =>
		Effect.promise(async (signal) => {
			const module = await import("../file-download.ts").catch(() => null)
			return module === null
				? { message: "Could not start the download. Try again.", signedOut: false, stale: false }
				: module.downloadSavedFile(id, filename, signal)
		}),
	)
}

export const downloadProblem = <M>(h: Html.H<M>, issue: typeof DownloadIssue.Type) =>
	Callout(h, "error", [issue.message, ...(issue.signedOut ? [" ", SignInNewTab(h)] : [])])
