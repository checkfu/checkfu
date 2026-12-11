import type { HarnessTurnOutcome } from "@checkfu/harnesses"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import * as Schema from "effect/Schema"

const MAX_DIAGNOSTIC_DETAIL_LENGTH = 240
const MAX_PROVIDER_BODY_CHARS = 4096

const SECRET_TOKEN_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
	[/\bBearer\s+[A-Za-z0-9._~+/-]+=*/giu, "Bearer [redacted]"],
	[/\b(sk-[A-Za-z0-9_-]{8,})\b/gu, "[redacted]"],
	[/([?&][^=\s&#]+=)[^&\s#)"'\]}]+/gu, "$1[redacted]"],
]

export const sanitizeDiagnosticDetail = (
	value: string,
	maxLength = MAX_DIAGNOSTIC_DETAIL_LENGTH,
): string => {
	let sanitized = value.replaceAll(/\s+/gu, " ").trim()
	for (const [pattern, replacement] of SECRET_TOKEN_PATTERNS) {
		sanitized = sanitized.replaceAll(pattern, replacement)
	}
	if (sanitized.length <= maxLength) {
		return sanitized
	}
	return `${sanitized.slice(0, Math.max(0, maxLength - 1)).trimEnd()}…`
}

const ProviderErrorDetail = Schema.Struct({
	type: Schema.optionalKey(Schema.String),
	code: Schema.optionalKey(Schema.String),
	message: Schema.optionalKey(Schema.String),
})
const ProviderErrorPayload = Schema.fromJsonString(
	Schema.Struct({
		error: Schema.optionalKey(ProviderErrorDetail),
		type: Schema.optionalKey(Schema.String),
		code: Schema.optionalKey(Schema.String),
		message: Schema.optionalKey(Schema.String),
	}),
)
const decodeProviderErrorPayload = Schema.decodeUnknownOption(ProviderErrorPayload)

const nonEmptyString = (value: string | undefined): string | undefined =>
	value !== undefined && value.trim() !== "" ? value.trim() : undefined

export const extractProviderErrorSummary = (
	provider: string,
	status: number,
	bodyText: string,
): string => {
	const trimmed = bodyText.slice(0, MAX_PROVIDER_BODY_CHARS).trim()
	const parsed = Option.getOrUndefined(decodeProviderErrorPayload(trimmed))
	const detail = parsed?.error ?? parsed
	const errorType = nonEmptyString(detail?.type) ?? nonEmptyString(detail?.code)
	const errorMessage = nonEmptyString(detail?.message)
	const typePart = errorType === undefined ? "" : ` (${sanitizeDiagnosticDetail(errorType, 64)})`
	const messagePart =
		errorMessage === undefined ? "" : `: ${sanitizeDiagnosticDetail(errorMessage, 200)}`
	return `${provider} returned HTTP ${status}${typePart}${messagePart}`
}

const KNOWN_REASON_RE = /\bstatus\s+(\d{3})\s*\(([a-z0-9_.-]+)\)/iu
const KNOWN_STATUS_RE = /\bstatus\s+(\d{3})\b/iu
const CAPABILITIES_RE =
	/capabilities status (\d+)(?:,\s*(runner exited with code \d+|timed out waiting for startup))?/iu
const TIMED_OUT_RE = /Timed out after (\d+)\s*ms/iu

/**
 * Classifies a colocated native step error into a safe, redacted diagnostic phrase
 * without forwarding arbitrary container stdout/stderr text.
 */
export const classifyNativeStepError = (error: unknown): string => {
	const raw =
		error instanceof Error
			? error.message
			: Predicate.isObject(error) && "message" in error && typeof error.message === "string"
				? error.message
				: String(error)
	if (raw.includes("is not installed in this sandbox image")) {
		return "sandbox image is missing the colocated native harness runtime"
	}
	if (raw.includes("Missing CHECKFU_NATIVE_CONTROL_TOKEN")) {
		return "missing native harness control token"
	}
	const capabilities = CAPABILITIES_RE.exec(raw)
	if (capabilities !== null) {
		const detail = capabilities[2] === undefined ? "" : `, ${capabilities[2]}`
		return `colocated native harness server unavailable (capabilities status ${capabilities[1]}${detail})`
	}
	const withReason = KNOWN_REASON_RE.exec(raw)
	if (withReason !== null) {
		return `native runner failed with HTTP ${withReason[1]} (${withReason[2]})`
	}
	const withStatus = KNOWN_STATUS_RE.exec(raw)
	if (withStatus !== null) {
		return `native runner failed with HTTP ${withStatus[1]}`
	}
	const timedOut = TIMED_OUT_RE.exec(raw)
	if (timedOut !== null) {
		return `colocated native step timed out after ${timedOut[1]} ms`
	}
	if (raw.includes("The machine could not be set up")) {
		return "sandbox container setup failed"
	}
	if (raw.includes("The machine is not running")) {
		return "sandbox container is not running"
	}
	if (raw.includes("returned an invalid step result")) {
		return "colocated native harness returned an invalid step result"
	}
	if (raw.includes("This turn has ended")) {
		return "turn ended before the colocated native step finished"
	}
	return "colocated native step failed"
}

export interface NativeTurnDiagnostics {
	readonly beginTurn: (operationId: string) => void
	readonly currentOperationId: () => string | undefined
	readonly noteUpstreamFailure: (provider: string, status: number, bodyText: string) => string
	readonly noteRelayFailure: (method: string, pathname: string, status: number) => string
	readonly noteStepFailure: (error: unknown) => string
	readonly enrichOutcome: <T extends HarnessTurnOutcome | null>(
		operationId: string,
		outcome: T,
	) => T
}

interface TurnBreadcrumbs {
	upstream?: string
	relay?: string
	step?: string
}

export const makeNativeTurnDiagnostics = (): NativeTurnDiagnostics => {
	let activeOperationId: string | undefined
	const byOperation = new Map<string, TurnBreadcrumbs>()

	const entry = (operationId: string | undefined): TurnBreadcrumbs | undefined => {
		if (operationId === undefined) {
			return undefined
		}
		let current = byOperation.get(operationId)
		if (current === undefined) {
			// Keep bounded memory if an operation never settles.
			if (byOperation.size >= 8) {
				const oldest = byOperation.keys().next().value
				if (oldest !== undefined) {
					byOperation.delete(oldest)
				}
			}
			current = {}
			byOperation.set(operationId, current)
		}
		return current
	}

	return {
		beginTurn: (operationId) => {
			activeOperationId = operationId
			byOperation.set(operationId, {})
		},
		currentOperationId: () => activeOperationId,
		noteUpstreamFailure: (provider, status, bodyText) => {
			const summary = extractProviderErrorSummary(provider, status, bodyText)
			const current = entry(activeOperationId)
			if (current !== undefined) {
				current.upstream = summary
			}
			return summary
		},
		noteRelayFailure: (method, pathname, status) => {
			const summary = `native relay ${method.toUpperCase()} ${pathname} returned HTTP ${status}`
			const current = entry(activeOperationId)
			if (current !== undefined) {
				current.relay = summary
			}
			return summary
		},
		noteStepFailure: (error) => {
			const summary = classifyNativeStepError(error)
			const current = entry(activeOperationId)
			if (current !== undefined) {
				current.step = summary
			}
			return summary
		},
		enrichOutcome: <T extends HarnessTurnOutcome | null>(operationId: string, outcome: T): T => {
			const recorded = byOperation.get(operationId)
			if (outcome !== null && outcome.ok !== "paused") {
				byOperation.delete(operationId)
				if (activeOperationId === operationId) {
					activeOperationId = undefined
				}
			}
			if (
				outcome === null ||
				outcome.ok !== false ||
				outcome.error._tag !== "TurnFailed" ||
				outcome.error.error_type !== "native_harness_unavailable"
			) {
				return outcome
			}
			const reasons: Array<string> = []
			if (recorded?.upstream !== undefined) {
				reasons.push(recorded.upstream)
			} else {
				if (recorded?.relay !== undefined) {
					reasons.push(recorded.relay)
				}
				if (recorded?.step !== undefined) {
					reasons.push(recorded.step)
				}
			}
			const detail = reasons.length === 0 ? "" : `: ${reasons.join("; ")}`
			const base = outcome.error.message.replace(/\.+$/u, "")
			return {
				...outcome,
				error: {
					...outcome.error,
					message: `${base}${detail} [operation_id: ${operationId}].`,
				},
			}
		},
	}
}

export const readBoundedErrorBody = async (response: Response): Promise<string> => {
	try {
		const text = await response.clone().text()
		return text.slice(0, MAX_PROVIDER_BODY_CHARS)
	} catch {
		return ""
	}
}
