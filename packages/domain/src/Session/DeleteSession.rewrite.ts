import * as Domain from "@alchemy.run/domain"
import type { Definition } from "@alchemy.run/domain/Rewrite"
import { SessionDeleted } from "./ArchiveSession.command.ts"
import { Session } from "./Session.aggregate.ts"

const keepOnlyTheTombstone = Object.fromEntries(
	Session.definition.events.map(({ tag }) => [
		tag,
		tag === "session.archived"
			? () => new SessionDeleted()
			: tag === "session.deleted"
				? (event: SessionDeleted) => event
				: () => null,
	]),
) as NonNullable<Definition<typeof Session, Record<never, never>>["events"]>

/** Replaces an archived Session's history with one session.deleted event, so its ID stays taken. */
export class DeleteSession extends Domain.Rewrite("DeleteSession", {
	of: Session,
	events: keepOnlyTheTombstone,
}) {}
