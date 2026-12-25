const values = new WeakMap<object, string>()

const REDACTED = "<redacted>"

/** A secret request value that prints as `<redacted>`. The client sends the real value. */
export class Secret {
	constructor(value: string) {
		if (typeof value !== "string") {
			throw new TypeError(
				`secret() needs a string and got ${value === null ? "null" : typeof value}. Check that the environment variable it reads is set.`,
			)
		}
		values.set(this, value)
	}

	toString(): string {
		return REDACTED
	}

	toJSON(): string {
		return REDACTED
	}

	[Symbol.for("nodejs.util.inspect.custom")](): string {
		return REDACTED
	}
}

/** Wrap a secret for a request field such as a vault credential's `auth.token`. Optional: a plain string works too. */
export const secret = (value: string): Secret => new Secret(value)

/** The value a `secret()` wraps, or undefined for anything else. */
export const revealSecret = (value: unknown): string | undefined =>
	typeof value === "object" && value !== null ? values.get(value) : undefined
