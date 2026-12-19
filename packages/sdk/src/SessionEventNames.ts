import * as Schema from "effect/Schema"
import * as SchemaGetter from "effect/SchemaGetter"

const streamName = <const Stream extends string, const Reported extends string>(
	stream: Stream,
	reported: Reported,
) =>
	Schema.Literal(stream).pipe(
		Schema.decodeTo(Schema.Literal(reported), {
			decode: SchemaGetter.transform(() => reported),
			encode: SchemaGetter.transform(() => stream),
		}),
	)

/** The event stream's name for the moment webhooks report as session.status_idled; decodes to it. */
export const SessionStatusIdle = streamName("session.status_idle", "session.status_idled")

/** The event stream's name for the moment webhooks report as session.status_run_started; decodes to it. */
export const SessionStatusRunning = streamName(
	"session.status_running",
	"session.status_run_started",
)
