import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import {
	MAX_OAUTH_EPOCH,
	OAuthLifecycle,
	initialOAuthGrant,
	oauthAuthorizationCommitted,
	oauthAuthorizationStarted,
	oauthGrantErased,
	oauthGrantLost,
	oauthGrantReplaced,
	oauthReconnected,
	oauthRefreshCommitted,
	oauthRefreshStarted,
} from "../src/Vault/OAuthLifecycle.ts"
import { ChangeGrant, GrantChanged } from "./ChangeOAuthGrant.command.ts"

// This adapter proves the exact lifecycle functions used by the SQL writer.
// SQL atomicity, token erasure, HTTP and browser behavior are exercised separately.
export class OAuthGrant extends Domain.Aggregate("OAuthGrant", {
	id: Schema.String,
	state: OAuthLifecycle,
	initial: initialOAuthGrant,
	commands: [ChangeGrant],
	keyOf: (command) => command.id,
	transitions: {
		EpochNeverDecreases: ({ before, after }) => after.epoch >= before.epoch,
		ErasureIsTerminal: ({ before, after }) => before.phase !== "erased" || after.phase === "erased",
		LateRepliesCannotChangeTheGrant: ({ before, after, command }) =>
			![
				command.operation === "code",
				command.operation === "refreshed",
				command.operation === "lose",
			].some((ok) => ok) ||
			command.epoch === before.epoch ||
			(after.phase === before.phase && after.epoch === before.epoch),
		OnlyTheCurrentCodeExchangeCanComplete: ({ before, after, command }) =>
			command.operation !== "code" ||
			(before.phase === "authorizing" && before.epoch === command.epoch
				? after.phase === "ready" && after.epoch === before.epoch
				: after.phase === before.phase && after.epoch === before.epoch),
		OnlyTheCurrentRefreshCanComplete: ({ before, after, command }) =>
			command.operation !== "refreshed" ||
			(before.phase === "refreshing" && before.epoch === command.epoch
				? after.phase === "ready" && after.epoch === before.epoch
				: after.phase === before.phase && after.epoch === before.epoch),
		AuthorizationAdvancesTheFence: ({ before, after, command }) =>
			command.operation !== "authorize" ||
			before.phase === "erased" ||
			before.epoch === MAX_OAUTH_EPOCH ||
			(after.phase === "authorizing" && after.epoch === before.epoch + 1),
		RefreshRequiresTheCurrentReadyGrant: ({ before, after, command }) =>
			command.operation !== "refresh" ||
			(before.phase === "ready" && before.epoch === command.epoch && before.epoch < MAX_OAUTH_EPOCH
				? after.phase === "refreshing" && after.epoch === before.epoch + 1
				: after.phase === before.phase && after.epoch === before.epoch),
		ReplacementInvalidatesTheGrant: ({ before, after, command }) =>
			command.operation !== "replace" ||
			before.phase === "erased" ||
			(before.epoch === MAX_OAUTH_EPOCH
				? after.phase === "erased" && after.epoch === before.epoch
				: after.phase === "static" && after.epoch === before.epoch + 1),
		EraseAlwaysEndsTheGrant: ({ after, command }) =>
			command.operation !== "erase" || after.phase === "erased",
		SettlingARefreshKeepsTheGrant: ({ before, after, command }) =>
			command.operation !== "refreshed" ||
			before.phase === "reauthorize" ||
			after.phase !== "reauthorize",
		OnlyARefusalEndsARefresh: ({ before, after, command }) =>
			before.phase !== "refreshing" ||
			after.phase !== "reauthorize" ||
			command.operation === "lose" ||
			command.operation === "replace" ||
			command.operation === "erase",
		ReconnectAdvancesTheFence: ({ before, after, command }) =>
			command.operation !== "reconnect" ||
			((before.phase === "ready" ||
				before.phase === "refreshing" ||
				before.phase === "reauthorize") &&
			before.epoch < MAX_OAUTH_EPOCH
				? after.phase === "ready" && after.epoch === before.epoch + 1
				: after.phase === before.phase && after.epoch === before.epoch),
	},
	decide: {
		ChangeOAuthGrant: (state, command) => {
			const next =
				command.operation === "authorize"
					? oauthAuthorizationStarted(state)
					: command.operation === "code"
						? oauthAuthorizationCommitted(state, command.epoch)
						: command.operation === "reconnect"
							? oauthReconnected(state)
							: command.operation === "refresh"
								? oauthRefreshStarted(state, command.epoch)
								: command.operation === "refreshed"
									? oauthRefreshCommitted(state, command.epoch)
									: command.operation === "lose"
										? oauthGrantLost(state, command.epoch)
										: command.operation === "replace"
											? oauthGrantReplaced(state)
											: oauthGrantErased(state)
			return [new GrantChanged(next)]
		},
	},
	evolve: {
		"oauth_grant.changed": (_state, event) => ({ phase: event.phase, epoch: event.epoch }),
	},
}) {}
