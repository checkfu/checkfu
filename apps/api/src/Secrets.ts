import * as Config from "effect/Config"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"

export const optionalSecret = (name: string): Config.Config<Redacted.Redacted<string> | null> =>
	Config.option(Config.Redacted(name)).pipe(
		Config.map(Option.filter((secret) => Redacted.value(secret).length > 0)),
		Config.map(Option.getOrNull),
	)

/** A setting without the spaces around it, and null when nothing is left. */
export const optionalConfigString = (name: string): Config.Config<string | null> =>
	Config.option(Config.String(name)).pipe(
		Config.map((value) =>
			value.pipe(
				Option.map((raw) => raw.trim()),
				Option.filter((trimmed) => trimmed.length > 0),
				Option.getOrNull,
			),
		),
	)
