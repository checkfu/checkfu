import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import { CheckfuConfigError } from "./Errors.ts"
import { EffectWebhooksResource, WebhooksResource } from "./generated/Resources.ts"
import type { PromiseSdkRuntime } from "./PromiseRuntime.ts"
import type { EffectSdkRuntime } from "./Runtime.ts"
import {
	WebhookVerificationError,
	unwrapWebhookEvent,
	verifyWebhookSignature,
} from "./WebhookVerification.ts"
import type { WebhookEvent, WebhookHeaderBag } from "./WebhookVerification.ts"

export interface WebhookReceiveOptions {
	/** Overrides the client's `webhookSecret` (or `CHECKFU_WEBHOOK_SECRET`). */
	readonly secret?: string | undefined
	readonly toleranceSeconds?: number | undefined
	readonly nowSeconds?: number | undefined
}

const missingSecret = () =>
	new CheckfuConfigError({
		message:
			"Missing webhook signing secret. Pass { webhookSecret } to the client, export CHECKFU_WEBHOOK_SECRET, or pass { secret }.",
	})

const resolveOptions = (
	configured: Option.Option<Redacted.Redacted<string>>,
	options: WebhookReceiveOptions | undefined,
) => {
	const secret = (
		options?.secret ?? Option.getOrUndefined(Option.map(configured, Redacted.value))
	)?.trim()
	if (secret === undefined || secret.length === 0) {
		return Option.none()
	}
	return Option.some({
		secret,
		...(options?.toleranceSeconds === undefined
			? {}
			: { toleranceSeconds: options.toleranceSeconds }),
		...(options?.nowSeconds === undefined ? {} : { nowSeconds: options.nowSeconds }),
	})
}

/** Effect client webhook methods: generated endpoint management plus delivery verification. */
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
		return Effect.promise(() => verifyWebhookSignature(body, headers, resolved.value))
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
				cause instanceof WebhookVerificationError
					? cause
					: new WebhookVerificationError({ message: "Could not verify webhook.", cause }),
		})
	}
}

/** Promise client webhook methods: generated endpoint management plus delivery verification. */
export class Webhooks extends WebhooksResource {
	readonly #secret: Option.Option<Redacted.Redacted<string>>

	constructor(runtime: PromiseSdkRuntime, secret: Option.Option<Redacted.Redacted<string>>) {
		super(runtime)
		this.#secret = secret
	}

	/** Checks the signature and replay window of a delivery's raw body. */
	async verifySignature(
		body: string | Uint8Array,
		headers: WebhookHeaderBag,
		options?: WebhookReceiveOptions,
	): Promise<boolean> {
		const resolved = resolveOptions(this.#secret, options)
		if (Option.isNone(resolved)) {
			throw missingSecret()
		}
		return verifyWebhookSignature(body, headers, resolved.value)
	}

	/** Verifies a delivery's raw body and returns the event, including types newer than this SDK. */
	async unwrap(
		body: string | Uint8Array,
		headers: WebhookHeaderBag,
		options?: WebhookReceiveOptions,
	): Promise<WebhookEvent> {
		const resolved = resolveOptions(this.#secret, options)
		if (Option.isNone(resolved)) {
			throw missingSecret()
		}
		return unwrapWebhookEvent(body, headers, resolved.value)
	}
}
