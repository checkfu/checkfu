import { exchange, revokeBrowserLogin } from "./BrowserLogin.ts"
import * as Clock from "effect/Clock"
import * as Config from "effect/Config"
import type * as SecureRandom from "effect/crypto/SecureRandom"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Option from "effect/Option"
import * as Path from "effect/Path"
import * as Schema from "effect/Schema"
import { configError } from "./Errors.ts"
import type { CliFailure } from "./Errors.ts"
import { readIfPresent, removeIfPresent, writePrivate } from "./PrivateFile.ts"
import { LOGIN_COMMAND } from "./Invocation.ts"

export const SavedConnection = Schema.Struct({
	url: Schema.String,
	api_key: Schema.String,
	oauth: Schema.optionalKey(
		Schema.Struct({ issuer: Schema.String, refresh: Schema.String, expires: Schema.Int }),
	),
})
export type SavedConnection = typeof SavedConnection.Type

const envDirectory = (name: string): Effect.Effect<Option.Option<string>> =>
	Config.option(Config.String(name)).pipe(
		Effect.map(Option.filter((value) => value.trim().length > 0)),
		Effect.orElseSucceed(() => Option.none()),
	)

export const configDirectory: Effect.Effect<
	Option.Option<string>,
	CliFailure,
	Path.Path
> = Effect.gen(function* () {
	const path = yield* Path.Path
	const explicit = yield* envDirectory("CHECKFU_CONFIG_DIR")
	if (Option.isSome(explicit)) {
		if (!path.isAbsolute(explicit.value)) {
			return yield* configError("CHECKFU_CONFIG_DIR must be an absolute path.")
		}
		return explicit
	}
	for (const [name, ...segments] of [
		["XDG_CONFIG_HOME", "checkfu"],
		["APPDATA", "checkfu"],
		["HOME", ".config", "checkfu"],
		["USERPROFILE", ".config", "checkfu"],
	] as const) {
		const base = yield* envDirectory(name)
		if (Option.isSome(base) && path.isAbsolute(base.value)) {
			return Option.some(path.join(base.value, ...segments))
		}
	}
	return Option.none()
})

const store = <A>(fileName: string, schema: Schema.Codec<A, unknown>) => {
	const json = Schema.fromJsonString(schema, { space: "\t" })
	const file = Effect.gen(function* () {
		const path = yield* Path.Path
		return Option.map(yield* configDirectory, (directory) => path.join(directory, fileName))
	})
	const read: Effect.Effect<
		Option.Option<A>,
		CliFailure,
		FileSystem.FileSystem | Path.Path
	> = Effect.gen(function* () {
		const location = yield* file
		const contents = Option.isSome(location)
			? yield* readIfPresent(location.value)
			: Option.none<string>()
		if (Option.isNone(location) || Option.isNone(contents)) {
			return Option.none()
		}
		return yield* Schema.decodeEffect(json)(contents.value).pipe(
			Effect.mapBoth({
				onSuccess: Option.some,
				onFailure: () =>
					configError(
						`${location.value} is not valid. Fix or delete it, then run \`${LOGIN_COMMAND}\`.`,
					),
			}),
		)
	})
	const write = (
		value: A,
	): Effect.Effect<
		string,
		CliFailure,
		FileSystem.FileSystem | Path.Path | SecureRandom.SecureRandom
	> =>
		Effect.gen(function* () {
			const location = yield* file
			if (Option.isNone(location)) {
				return yield* configError(
					"Cannot locate a config directory. Set CHECKFU_CONFIG_DIR to an absolute path.",
				)
			}
			const contents = yield* Schema.encodeEffect(json)(value).pipe(Effect.orDie)
			yield* writePrivate(location.value, `${contents}\n`)
			return location.value
		})
	const remove: Effect.Effect<
		Option.Option<string>,
		CliFailure,
		FileSystem.FileSystem | Path.Path
	> = Effect.gen(function* () {
		const location = yield* file
		return Option.isSome(location) && (yield* removeIfPresent(location.value))
			? location
			: Option.none()
	})
	return { read, write, remove }
}

const connection = store("config.json", SavedConnection)

const withConnectionMutation = <A, E, R>(operation: Effect.Effect<A, E, R>) =>
	Effect.gen(function* () {
		const directory = yield* configDirectory
		if (Option.isNone(directory)) {
			return yield* operation
		}
		const fs = yield* FileSystem.FileSystem
		const path = yield* Path.Path
		const lock = path.join(directory.value, ".connection.lock")
		yield* fs
			.makeDirectory(directory.value, { recursive: true, mode: 0o700 })
			.pipe(
				Effect.mapError((error) =>
					configError(`Could not open the Checkfu configuration directory: ${error.message}`),
				),
			)
		return yield* Effect.acquireUseRelease(
			fs
				.writeFileString(lock, "", { flag: "wx", mode: 0o600 })
				.pipe(
					Effect.mapError((error) =>
						error.reason._tag === "AlreadyExists"
							? configError(
									`Another Checkfu command holds ${lock}. Wait for it to finish. If it was forcibly killed, confirm the command is no longer running before removing that lock file.`,
								)
							: configError(`Could not lock the saved connection at ${lock}: ${error.message}`),
					),
				),
			// Wait for any dispatched rename or unlink before admitting another writer.
			() => Effect.uninterruptible(operation),
			() => Effect.asVoid(removeIfPresent(lock)),
		)
	})

export const readSavedConnection = connection.read
export const activeConnection = Effect.gen(function* () {
	const saved = yield* connection.read
	const now = yield* Clock.currentTimeMillis
	if (Option.isNone(saved) || !saved.value.oauth || saved.value.oauth.expires > now + 30_000) {
		return saved
	}
	return yield* withConnectionMutation(
		Effect.gen(function* () {
			const latest = yield* connection.read
			if (
				Option.isNone(latest) ||
				!latest.value.oauth ||
				latest.value.oauth.expires > now + 30_000
			) {
				return latest
			}
			const updated = yield* exchange(latest.value.oauth.issuer, latest.value.url, {
				grant_type: "refresh_token",
				refresh_token: latest.value.oauth.refresh,
			})
			yield* connection.write(updated)
			return Option.some(updated)
		}),
	)
})
/** Why browser access may outlive the saved connection, or undefined when the dashboard holds none for it. */
const unrevoked = Effect.gen(function* () {
	const read = yield* Effect.result(connection.read)
	if (read._tag === "Failure") {
		return "it could not be read to tell the dashboard"
	}
	const oauth = Option.getOrUndefined(read.success)?.oauth
	if (oauth === undefined || (yield* revokeBrowserLogin(oauth.issuer, oauth.refresh))) {
		return undefined
	}
	return `the dashboard at ${oauth.issuer} did not confirm the revoke`
})

/** Removes the saved connection whatever the dashboard answers: a grant the CLI no longer holds cannot be used from here. */
export const disconnect = withConnectionMutation(
	Effect.gen(function* () {
		const reason = yield* unrevoked
		const removed = yield* connection.remove
		if (reason === undefined || Option.isNone(removed)) {
			return removed
		}
		return yield* configError(
			`Removed ${removed.value}, but ${reason}, so browser access may still be active. To end it, sign out of the dashboard in the browser that approved it, or end that sign-in on the dashboard's Sign-ins page.`,
		)
	}),
)
export const writeSavedConnection = (saved: SavedConnection) =>
	withConnectionMutation(connection.write(saved))
export const removeSavedConnectionIf = (matches: (saved: SavedConnection) => boolean) =>
	withConnectionMutation(
		Effect.flatMap(connection.read, (saved) =>
			Option.isSome(saved) && matches(saved.value) ? connection.remove : Effect.succeedNone,
		),
	)
