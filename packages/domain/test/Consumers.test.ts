import { describe, expect, it } from "@effect/vitest"
import { Checkfu } from "../src/Checkfu.model.ts"
import { LISTING_VERSION, Listing } from "../src/Listing/Listing.projection.ts"

const SOURCES = [
	{
		name: "Listing",
		version: 2,
		from: ["Agent", "Artifact", "Automation", "Environment", "Session"],
	},
	{ name: "AgentView", version: 0, from: ["Agent"] },
	{ name: "AgentView", version: 2, from: ["Agent"] },
	{ name: "AgentView", version: 3, from: ["Agent"] },
	{ name: "AgentView", version: 4, from: ["Agent"] },
	{ name: "AgentView", version: 5, from: ["Agent"] },
	{ name: "AgentView", version: 6, from: ["Agent"] },
	{ name: "AgentView", version: 7, from: ["Agent"] },
	{ name: "AgentView", version: 8, from: ["Agent"] },
	{ name: "AgentView", version: 9, from: ["Agent"] },
	{ name: "AgentView", version: 10, from: ["Agent"] },
	{ name: "AgentView", version: 11, from: ["Agent"] },
	{ name: "AgentView", version: 12, from: ["Agent"] },
	{ name: "AgentVersionByNumberView", version: 2, from: ["Agent"] },
	{ name: "AgentVersionByNumberView", version: 3, from: ["Agent"] },
	{ name: "AgentVersionByNumberView", version: 4, from: ["Agent"] },
	{ name: "AgentVersionByNumberView", version: 5, from: ["Agent"] },
	{ name: "AgentVersionByNumberView", version: 6, from: ["Agent"] },
	{ name: "AgentVersionByNumberView", version: 7, from: ["Agent"] },
	{ name: "AgentVersionByNumberView", version: 8, from: ["Agent"] },
	{ name: "AgentVersionByNumberView", version: 9, from: ["Agent"] },
	{ name: "AgentVersionByNumberView", version: 10, from: ["Agent"] },
	{ name: "AgentVersionByNumberView", version: 11, from: ["Agent"] },
	{ name: "AgentVersionByNumberView", version: 12, from: ["Agent"] },
	{ name: "AgentVersionByNumberView", version: 13, from: ["Agent"] },
	{ name: "EnvironmentView", version: 0, from: ["Environment"] },
	{ name: "EnvironmentView", version: 1, from: ["Environment"] },
	{ name: "EnvironmentView", version: 2, from: ["Environment"] },
	{ name: "EnvironmentView", version: 3, from: ["Environment"] },
	{ name: "EnvironmentView", version: 4, from: ["Environment"] },
	{ name: "SessionView", version: 2, from: ["Session"] },
	{ name: "SessionView", version: 3, from: ["Session"] },
	{ name: "SessionView", version: 4, from: ["Session"] },
	{ name: "SessionView", version: 5, from: ["Session"] },
	{ name: "SessionView", version: 6, from: ["Session"] },
	{ name: "SessionView", version: 7, from: ["Session"] },
	{ name: "SessionView", version: 8, from: ["Session"] },
	{ name: "SessionView", version: 9, from: ["Session"] },
	{ name: "SessionView", version: 10, from: ["Session"] },
	{ name: "SessionView", version: 11, from: ["Session"] },
	{ name: "SessionView", version: 12, from: ["Session"] },
	{ name: "SessionView", version: 13, from: ["Session"] },
	{ name: "SessionView", version: 14, from: ["Session"] },
	{ name: "SessionView", version: 15, from: ["Session"] },
	{ name: "SessionTurnCompletion", version: 1, from: ["Session"] },
	{ name: "SessionOutputHistory", version: 1, from: ["SessionOutputs"] },
	{ name: "ModelUsageHistory", version: 1, from: ["SessionUsage"] },
	{ name: "TurnInput", version: 3, from: ["Session"] },
	{ name: "TurnInput", version: 4, from: ["Session"] },
	{ name: "TurnInput", version: 5, from: ["Session"] },
	{ name: "TurnInput", version: 6, from: ["Session"] },
	{ name: "TurnInput", version: 7, from: ["Session"] },
	{ name: "TurnInput", version: 8, from: ["Session"] },
	{ name: "TurnInput", version: 9, from: ["Session"] },
	{ name: "TurnInput", version: 10, from: ["Session"] },
	{ name: "TurnInput", version: 11, from: ["Session"] },
	{ name: "TurnInput", version: 12, from: ["Session"] },
	{ name: "TurnInput", version: 13, from: ["Session"] },
	{ name: "TurnInput", version: 14, from: ["Session"] },
	{ name: "TurnInput", version: 15, from: ["Session"] },
	{ name: "AutomationView", version: 5, from: ["Automation"] },
	{ name: "AutomationView", version: 7, from: ["Automation"] },
	{ name: "AutomationView", version: 8, from: ["Automation"] },
	{ name: "AutomationView", version: 9, from: ["Automation"] },
	{ name: "AutomationView", version: 10, from: ["Automation"] },
	{ name: "AutomationView", version: 11, from: ["Automation"] },
	{ name: "AutomationView", version: 12, from: ["Automation"] },
	{ name: "AutomationView", version: 13, from: ["Automation"] },
	{ name: "AutomationView", version: 14, from: ["Automation"] },
	{ name: "AutomationView", version: 15, from: ["Automation"] },
	{ name: "AutomationView", version: 16, from: ["Automation"] },
	{ name: "AutomationRunView", version: 1, from: ["Automation"] },
	{ name: "AutomationRunView", version: 2, from: ["Automation"] },
	{ name: "AutomationRunView", version: 3, from: ["Automation"] },
	{ name: "AutomationRunView", version: 4, from: ["Automation"] },
	{ name: "AutomationRunProgress", version: 1, from: ["AutomationRunControl"] },
	{ name: "ArtifactVersionView", version: 1, from: ["Artifact"] },
	{ name: "ArtifactVersionView", version: 2, from: ["Artifact"] },
	{ name: "ArtifactVersionView", version: 3, from: ["Artifact"] },
	{
		name: "Listing",
		version: 3,
		from: ["Agent", "Artifact", "Automation", "Environment", "MemoryStore", "Session"],
	},
	{
		name: "Listing",
		version: 4,
		from: ["Agent", "Artifact", "Automation", "Environment", "File", "MemoryStore", "Session"],
	},
	{
		name: "Listing",
		version: 5,
		from: ["Agent", "Artifact", "Automation", "Environment", "File", "MemoryStore", "Session"],
	},
	{
		name: "Listing",
		version: 6,
		from: ["Agent", "Artifact", "Automation", "Environment", "File", "MemoryStore", "Session"],
	},
	{
		name: "Listing",
		version: 7,
		from: ["Agent", "Artifact", "Automation", "Environment", "File", "MemoryStore", "Session"],
	},
	{
		name: "Listing",
		version: 8,
		from: ["Agent", "Artifact", "Automation", "Environment", "File", "MemoryStore", "Session"],
	},
	{
		name: "Listing",
		version: 9,
		from: ["Agent", "Artifact", "Automation", "Environment", "File", "MemoryStore", "Session"],
	},
	{
		name: "Listing",
		version: 10,
		from: ["Agent", "Artifact", "Automation", "Environment", "File", "MemoryStore", "Session"],
	},
	{
		name: "Listing",
		version: 11,
		from: ["Agent", "Artifact", "Automation", "Environment", "File", "MemoryStore", "Session"],
	},
	{
		name: "Listing",
		version: 12,
		from: [
			"Agent",
			"Artifact",
			"Automation",
			"AutomationRunControl",
			"Environment",
			"File",
			"MemoryStore",
			"Session",
		],
	},
	{
		name: "Listing",
		version: 13,
		from: [
			"Agent",
			"Artifact",
			"Automation",
			"AutomationRunControl",
			"Environment",
			"File",
			"MemoryStore",
			"Session",
		],
	},
	{
		name: "Listing",
		version: 14,
		from: [
			"Agent",
			"Artifact",
			"Automation",
			"AutomationRunControl",
			"Environment",
			"File",
			"MemoryStore",
			"Session",
		],
	},
	{
		name: "Listing",
		version: 15,
		from: [
			"Agent",
			"Artifact",
			"Automation",
			"AutomationRunControl",
			"Environment",
			"File",
			"MemoryStore",
			"Session",
		],
	},
	{
		name: "Listing",
		version: 16,
		from: [
			"Agent",
			"Artifact",
			"Automation",
			"AutomationRunControl",
			"Environment",
			"File",
			"MemoryStore",
			"Session",
		],
	},
	{ name: "MemoryStoreView", version: 1, from: ["MemoryStore"] },
	{ name: "MemoryStoreView", version: 2, from: ["MemoryStore"] },
	{ name: "MemoryStoreView", version: 3, from: ["MemoryStore"] },
	{ name: "MemoryView", version: 1, from: ["Memory"] },
	{ name: "MemoryIndex", version: 1, from: ["Memory"] },
]

const nameOf = (
	source: { readonly aggregateName: string } | { readonly viewName: string },
): string => ("aggregateName" in source ? source.aggregateName : source.viewName)

const declared = [
	{ name: Listing.projectionName, version: LISTING_VERSION, from: Listing.definition.from },
	...Checkfu.definitions.views.map((view) => ({
		name: view.viewName,
		version: view.definition.version ?? 0,
		from: view.definition.from,
	})),
]

describe("views and projections", () => {
	it("read the sources recorded for their version", () => {
		expect(declared.map((consumer) => consumer.name).toSorted()).toEqual(
			[...new Set(SOURCES.map((entry) => entry.name))].toSorted(),
		)
		for (const consumer of declared) {
			const recorded = SOURCES.find(
				(entry) => entry.name === consumer.name && entry.version === consumer.version,
			)
			expect(
				recorded,
				`${consumer.name} is at version ${consumer.version}, which has no entry: add one with the sources it reads`,
			).toBeDefined()
			expect(
				recorded?.from,
				`${consumer.name} reads different sources than version ${consumer.version} recorded: bump its version and add an entry for the new one, leaving this entry as it is`,
			).toEqual(consumer.from.map(nameOf).toSorted())
		}
	})
})
