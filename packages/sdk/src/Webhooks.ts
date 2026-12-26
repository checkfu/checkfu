import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import { CheckfuConfigError } from "./Errors.ts"
import { EffectWebhooksResource } from "./generated/Resources.ts"
import { missingWebhookSecret, resolveWebhookOptions } from "./PromiseContent.ts"
import type { WebhookReceiveOptions } from "./PromiseContent.ts"
import type { EffectSdkRuntime } from "./Runtime.ts"
import {
	WebhookVerificationError,
	unwrapWebhookEvent,
	verifyWebhookSignature,
} from "./WebhookVerification.ts"
import type { WebhookEvent, WebhookHeaderBag } from "./WebhookVerification.ts"

export type { WebhookReceiveOptions }

const resolveOptions = (
	configured: Option.Option<Redacted.Redacted<string>>,
	options: WebhookReceiveOptions | undefined,
) =>
	Option.fromUndefinedOr(
		resolveWebhookOptions(Option.getOrUndefined(Option.map(configured, Redacted.value)), options),
	)

const missingSecret = missingWebhookSecret

export class EffectWebhooks extends EffectWebhooksResource {
	readonly #secret: Option.Option<Redacted.Redacted<string>>

	constructor(runtime: EffectSdkRuntime, secret: Option.Option<Redacted.Redacted<string>>) {
		super(runtime)
		this.#secret = secret
	}

	/** Checks the signature and replay window of a delivery's raw body. */
	verifySignature(
		body: string | Uint8Array,
		headers: WebhookHeaderBag,
		options?: WebhookReceiveOptions,
	): Effect.Effect<boolean, CheckfuConfigError> {
		const resolved = resolveOptions(this.#secret, options)
		if (Option.isNone(resolved)) {
			return Effect.fail(missingSecret())
		}
		return Effect.promise(() => verifyWebhookSignature(body, headers, resolved.value)).pipe(
			Effect.catchDefect((defect) =>
				defect instanceof CheckfuConfigError ? Effect.fail(defect) : Effect.die(defect),
			),
		)
	}

	/** Verifies a delivery's raw body and returns the event, including types newer than this SDK. */
	unwrap(
		body: string | Uint8Array,
		headers: WebhookHeaderBag,
		options?: WebhookReceiveOptions,
	): Effect.Effect<WebhookEvent, CheckfuConfigError | WebhookVerificationError> {
		const resolved = resolveOptions(this.#secret, options)
		if (Option.isNone(resolved)) {
			return Effect.fail(missingSecret())
		}
		return Effect.tryPromise({
			try: () => unwrapWebhookEvent(body, headers, resolved.value),
			catch: (cause) =>
				cause instanceof WebhookVerificationError || cause instanceof CheckfuConfigError
					? cause
					: new WebhookVerificationError({ message: "Could not verify webhook.", cause }),
		})
	}
}
