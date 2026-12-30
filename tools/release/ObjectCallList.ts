/** Differences between the previous release and this one that need no repair, each group with its reason. */
export const acceptedCallChanges: ReadonlyArray<{
	readonly reason: string
	readonly changes: ReadonlyArray<string>
}> = [
	{
		reason:
			"Previous callers ignore the optional debit awaiting workspace delivery. A new caller with a previous run object checks the workspace for settled overspend and leaves delivery to its alarm as before. A current object also supplies the original debit for an immediate check while delivery is pending.",
		changes: ["RecordedModelRequest.pending_delivery is new and optional"],
	},
	{
		reason:
			"Previous callers check all unpriced requests and ignore the optional delivery state. With a previous AutomationRun object the new caller keeps that conservative check. With a current one it asks the workspace about the active window after accounting for any unconfirmed price.",
		changes: ["RunModelSpend.pending_unpriced is new and optional"],
	},
	{
		reason:
			"Only the consolidation precommit check asks for a deleted memory's version. Deletion clears its text. Previous callers omit the flag and see only present memories. Previous Tenants ignore it, so a lost acknowledgement after recreating a deleted path still fails closed if its version cannot be confirmed.",
		changes: ["TenantDO.getMemoryByPathV2 argument 3 (includeDeleted) is new and optional"],
	},
	{
		reason:
			"Earlier callers omit the Session cursor. Earlier Tenants ignore it and scan the remaining unmarked Sessions from the beginning as before. Both use the same marks. New callers check from the beginning again before reporting caught up.",
		changes: ["TenantDO.consolidationSources argument 1.after_session_id is new and optional"],
	},
	{
		reason:
			"Previous callers request the ordinary queue and receive the same rows. Previous Session objects ignore the steering hint request. Callers treat missing hints as unavailable and the action checks eligibility independently.",
		changes: [
			"PendingInputRow.canSteer is new and optional",
			"SessionDO.listPendingInputs argument 1 (hints) is new and optional",
		],
	},
	{
		reason:
			"Previous callers ignore the optional request totals returned on a duplicate usage record. A new caller with a previous run object gets no request totals and stops if the run has spent money and it cannot confirm the interrupted request's price.",
		changes: ["RecordedModelRequest.previous is new and optional"],
	},
	{
		reason:
			"Inline branches still send the complete run position. A previous AutomationRun ignores the optional expected position and writes as before. Previous callers omit it. Concurrent updates retry from the returned position once both caller and storage support the check.",
		changes: ["RunDetailsPatch.expectedPosition is new and optional"],
	},
	{
		reason:
			"The Automation that fires a poll or schedule supplies its own revision. Only callers that send the optional revision can receive changed, and they retry the slot. Previous callers omit it and keep their existing behavior. Previous objects ignore the extra arguments. New callers also check the revision against the graph snapshot before admission.",
		changes: [
			'AdmitRunResult.reason may now be "changed"',
			"AutomationDO.admitRun argument 1.expectedRevision is new and optional",
			"AutomationDO.setPollingCursor argument 3 (expectedRevision) is new and optional",
		],
	},
	{
		reason:
			"Previous callers send no session cursor moves. New callers release the run slot first and retry settlement from the run alarm while the Automation lacks commitSessionCursor. The previous run object stores the supplied alarm payload. If its older driver handles a lost reply and ignores the optional moves, the next read may repeat sessions without skipping any.",
		changes: [
			"AutomationDO.commitSessionCursor is new",
			"AutomationRunSettlement.session_cursors is new and optional",
		],
	},
	{
		reason:
			"Only a Tenant that returns a pending event can receive confirmResourceEvent. The previous Tenant ignores the optional write fields and its row decoders return no marker, so a new caller publishes once on creation and skips confirmation and replay. A previous caller requests no marker from a new Tenant and publishes as before. Existing rows start without markers. A previous caller appending a version cannot revive an older event because the pending version must match the current version.",
		changes: [
			"TenantDO.addArtifactVersionV2 argument 1.publish_version is new and optional",
			"TenantDO.confirmResourceEvent is new",
			"TenantDO.createArtifactV2 argument 1.pending_creation is new and optional",
			"TenantDO.createFile argument 1.pending_creation_origin is new and optional",
			"TenantDO.getArtifactV2 answer.pending_creation is new and optional",
			"TenantDO.getArtifactV2 answer.pending_version_at is new and optional",
			"TenantDO.getFile answer.pending_creation_origin is new and optional",
		],
	},
	{
		reason:
			"Only the new guarded delete endpoint calls this method. A previous Worker has no such route. A previous Tenant lacks the method, so the Worker answers 503 without falling back to unconditional deletion. Previous callers keep using deleteUnusedArtifact.",
		changes: ["TenantDO.deleteUnusedArtifactIfVersion is new"],
	},
]
