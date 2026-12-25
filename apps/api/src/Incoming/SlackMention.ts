import type { ChannelAdmission } from "@checkfu/integrations/channel-messages"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"

const Coordinate = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/u))
const Absent = Schema.optionalKey(Schema.Null)

const decodeMention = Schema.decodeUnknownOption(
	Schema.fromJsonString(
		Schema.Struct({
			event_id: Coordinate,
			api_app_id: Coordinate,
			team_id: Coordinate,
			is_ext_shared_channel: Schema.Literal(false),
			enterprise_id: Absent,
			context_enterprise_id: Absent,
			context_team_id: Schema.optionalKey(Coordinate),
			authorizations: Schema.Tuple([
				Schema.Struct({
					team_id: Coordinate,
					user_id: Coordinate,
					is_bot: Schema.Literal(true),
					is_enterprise_install: Schema.Literal(false),
					enterprise_id: Absent,
				}),
			]),
			event: Schema.Struct({
				type: Schema.Literal("app_mention"),
				channel: Coordinate,
				user: Coordinate,
				ts: Coordinate,
				thread_ts: Schema.optionalKey(Coordinate),
				bot_id: Absent,
				bot_profile: Absent,
				subtype: Absent,
			}),
		}),
	),
)

/**
 * The app, workspace and bot a verified mention in a room was sent to, held to the rules the
 * catalog sets for a direct message; it states none for a mention.
 */
export const slackMentionAdmission = (body: Uint8Array): ChannelAdmission | undefined => {
	const decoded = Option.getOrUndefined(decodeMention(new TextDecoder().decode(body)))
	if (decoded === undefined) {
		return undefined
	}
	const { event, team_id: team, context_team_id: context = team } = decoded
	const [{ team_id: installed, user_id: botUser }] = decoded.authorizations
	return installed !== team || context !== team || event.user === botUser
		? undefined
		: {
				deliveryId: decoded.event_id,
				appId: decoded.api_app_id,
				installation: { team, botUser },
				reply: { space: event.channel, thread: event.thread_ts ?? event.ts },
			}
}
