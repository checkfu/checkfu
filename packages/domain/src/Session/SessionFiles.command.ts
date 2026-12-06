import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { FileNotFound } from "../File/FileNotFound.rejection.ts"
import { SessionId } from "./Session.id.ts"
import { SessionNotFound } from "./SessionNotFound.rejection.ts"
import { FileMount, SessionResourceId, SessionResources } from "./SessionResource.ts"
import { SessionTerminated } from "./SessionTerminated.rejection.ts"

export class SessionResourceAdded extends Domain.Event("session.resource_added", {
	resource: FileMount,
}) {}

export class SessionResourceRemoved extends Domain.Event("session.resource_removed", {
	resource_id: SessionResourceId,
}) {}

export class AddSessionFile extends Domain.Command("AddSessionFile", {
	input: { session_id: SessionId, resource: FileMount },
	events: [SessionResourceAdded],
	rejects: [SessionNotFound, SessionTerminated, FileNotFound],
}) {}

export class RemoveSessionResource extends Domain.Command("RemoveSessionResource", {
	input: { session_id: SessionId, resource_id: SessionResourceId },
	events: [SessionResourceRemoved],
	rejects: [SessionNotFound, SessionTerminated],
}) {}

const isSessionResources = Schema.is(SessionResources)

export const withAddedResource = (resources: SessionResources, resource: FileMount) => {
	const next = [...resources, resource]
	return isSessionResources(next) ? next : resources
}

export const withoutResource = (resources: SessionResources, resourceId: string) =>
	resources.filter(({ id }) => id !== resourceId)
