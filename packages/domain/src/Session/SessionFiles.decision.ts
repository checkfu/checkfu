import * as Domain from "@alchemy.run/domain"
import * as Boolean from "effect/Boolean"
import { File } from "../File/File.aggregate.ts"
import { FileId } from "../File/File.id.ts"
import { FileNotFound } from "../File/FileNotFound.rejection.ts"
import { Session, sessionWasAdmitted } from "./Session.aggregate.ts"
import { SessionNotFound } from "./SessionNotFound.rejection.ts"
import { AddSessionFile, SessionResourceAdded } from "./SessionFiles.command.ts"
import { SessionTerminated } from "./SessionTerminated.rejection.ts"

export class AddSessionFileDecision extends Domain.Decision(AddSessionFile, {
	reads: { session: Session, file: File },
	keyOf: (cmd) => ({ session: cmd.session_id, file: FileId.make(cmd.resource.file_id) }),
	decide: ({ session, file }, cmd) => {
		if (!sessionWasAdmitted(session.state)) {
			return new SessionNotFound({ session_id: session.id })
		}
		if (session.state._tag === "Terminated") {
			return new SessionTerminated({ session_id: session.id })
		}
		if (
			Boolean.some([
				file.state.status !== "ready",
				file.state.workspace_id !== session.state.workspace_id,
				file.state.internal,
				file.state.sha256 !== cmd.resource.sha256,
				file.state.size !== cmd.resource.size,
			])
		) {
			return new FileNotFound({ file_id: file.id })
		}
		return [session.record(new SessionResourceAdded({ resource: cmd.resource }))]
	},
}) {}
