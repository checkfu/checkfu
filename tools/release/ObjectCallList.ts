/** Differences between the previous release and this one that need no repair, each group with its reason. */
export const acceptedCallChanges: ReadonlyArray<{
	readonly reason: string
	readonly changes: ReadonlyArray<string>
}> = [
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
