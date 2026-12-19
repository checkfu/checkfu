import { decodeWorkspaceDownloadResponse } from "@checkfu/sdk/WorkspaceFileDownload"
import { SessionId } from "@checkfu/sdk/Schemas"
import { cancelResponseBody, streamResponseBody } from "@checkfu/sdk/Transport"
import * as Command from "effect/cli/Command"
import * as Flag from "effect/cli/Flag"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import { usageError } from "../Errors.ts"
import { getClient, renderOutput } from "../RootCommand.ts"
import { downloadTarget, downloadTo } from "./Download.ts"

const SHA256_ETAG = /^"([0-9a-f]{64})"$/u
const BYTE_COUNT = /^\d+$/u

export const workspaceDownloadCommand = Command.make(
	"download-file",
	{
		sessionId: Flag.String("session-id").pipe(
			Flag.withSchema(SessionId),
			Flag.withMetavar("ID"),
			Flag.withDescription("The session whose saved workspace holds the file"),
		),
		path: Flag.String("path").pipe(
			Flag.withMetavar("PATH"),
			Flag.withDescription("Absolute path of the file in the workspace"),
		),
		atCommit: Flag.String("at-commit").pipe(
			Flag.withMetavar("COMMIT"),
			Flag.withDescription(
				"A commit from sessions:workspace list-commits: the file as it was then (default: the latest save)",
			),
			Flag.optional,
		),
		output: Flag.String("output").pipe(
			Flag.withAlias("o"),
			Flag.withMetavar("PATH"),
			Flag.withDescription("Where to write it (default: the file's name, in this directory)"),
			Flag.optional,
		),
	},
	(input) =>
		Effect.gen(function* () {
			const client = yield* getClient
			const target = downloadTarget(input.output, input.path.slice(input.path.lastIndexOf("/") + 1))
			const atCommit = Option.getOrUndefined(input.atCommit)
			const size = yield* downloadTo(
				target,
				Effect.gen(function* () {
					const response = yield* client.api.sessions.downloadWorkspaceFile({
						params: { session_id: input.sessionId },
						query: { path: input.path, ...(atCommit === undefined ? {} : { at_commit: atCommit }) },
						responseMode: "response-only",
					})
					if (response.status !== 200) {
						if (response.status === 206 || response.status === 304) {
							yield* cancelResponseBody(response)
							return yield* usageError(
								`The server returned HTTP ${response.status} for a full download.`,
							)
						}
						yield* decodeWorkspaceDownloadResponse(response)
						return yield* usageError("Unexpected workspace file download response.")
					}
					const sha256 = SHA256_ETAG.exec(response.headers["etag"] ?? "")?.[1]
					const length = response.headers["content-length"]
					if (sha256 === undefined || length === undefined || !BYTE_COUNT.test(length)) {
						yield* cancelResponseBody(response)
						return yield* usageError(
							"The download did not name the file's sha256 and size, so it cannot be checked.",
						)
					}
					return { body: streamResponseBody(response), file: { size: Number(length), sha256 } }
				}),
			)
			yield* renderOutput({
				session_id: input.sessionId,
				file: input.path,
				...(atCommit === undefined ? {} : { at_commit: atCommit }),
				path: target.path,
				size,
			})
		}),
).pipe(Command.withDescription("Download a file of a session's saved workspace to a local path"))
