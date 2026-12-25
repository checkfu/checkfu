/**
 * Plain requests and the endpoints that answer each. `found` is how many requests of a set have one among the
 * first five results. Raise it when a text gets better. The newcomer set was written from the endpoint names
 * alone, so do not reword a text to suit one of its requests.
 */
export const SEARCH_REQUESTS: ReadonlyArray<{
	readonly set: string
	readonly found: number
	readonly requests: ReadonlyArray<readonly [query: string, endpoints: ReadonlyArray<string>]>
}> = [
	{
		set: "first hour",
		found: 20,
		requests: [
			["run an agent every weekday morning", ["automations_createAutomation"]],
			["schedule an agent every day at 9", ["automations_createAutomation"]],
			["run a prompt every hour", ["automations_createAutomation"]],
			[
				"notify my server when a session finishes",
				["webhooks_createWebhook", "webhooks_updateWebhook"],
			],
			["tell me when a run fails", ["webhooks_createWebhook", "webhooks_updateWebhook"]],
			["approve a tool call that is waiting", ["sessions_sendSessionEvents"]],
			["allow the tool call", ["sessions_sendSessionEvents"]],
			["deny a tool call", ["sessions_sendSessionEvents"]],
			["create an agent", ["agents_createAgent"]],
			["make a new agent with a system prompt", ["agents_createAgent"]],
			["change the system prompt of my agent", ["agents_updateAgent"]],
			["send a message to a session", ["sessions_sendSessionEvents"]],
			["ask an agent a question", ["agents_message", "sessions_createRun"]],
			["why did my run fail", ["sessions_getRun", "sessions_listRuns"]],
			["see what the agent did", ["sessions_listEvents", "sessions_getTurnTrace"]],
			["stop a running session", ["sessions_sendSessionEvents"]],
			["test my webhook", ["webhooks_testWebhook"]],
			["pause a schedule", ["automations_pauseAutomation"]],
			["which models can I use", ["models_listModels"]],
			["upload a file", ["files_createUpload"]],
			["list failed runs", ["automationRuns_list", "runs_list", "sessions_listRuns"]],
		],
	},
	{
		set: "everyday work",
		found: 12,
		requests: [
			["give my agent access to a github repo", ["sessions_createSession", "sessions_addResource"]],
			[
				"store an api key for an outside service",
				["vaults_createConnectSession", "vaults_createVault"],
			],
			[
				"let my agent remember things between conversations",
				["memoryStores_createMemoryStore", "memoryStores_createMemory"],
			],
			["see how much money I spent this month", ["usage_listUsage", "usage_getUsageSeries"]],
			["set a spending cap for one agent", ["budgets_listBudgets", "agents_updateAgent"]],
			["cancel a workflow that is running", ["automationRuns_cancel"]],
			[
				"get the files my agent made",
				[
					"sessions_getOutputs",
					"sessions_listOutputHistory",
					"files_listFiles",
					"artifacts_listArtifacts",
					"sessions_listWorkspaceFiles",
				],
			],
			["show me the conversation so far", ["sessions_listEvents"]],
			[
				"install extra packages where the agent works",
				["environments_createEnvironment", "environments_updateEnvironment"],
			],
			["connect my agent to slack", ["inboundChannels_listInboundChannels"]],
			["undo the last change to my agent", ["agents_rollbackAgent"]],
			["move a conversation to a stronger model", ["sessions_selectRuntime"]],
			["continue a run that failed halfway", ["automationRuns_recover"]],
			["turn off a webhook for a while", ["webhooks_pauseWebhook", "webhooks_updateWebhook"]],
			["keep a finished report so others can open it", ["artifacts_createArtifact"]],
		],
	},
	{
		set: "newcomer",
		found: 8,
		requests: [
			["set up a new assistant with my instructions", ["agents_createAgent"]],
			["show me every bot I have built", ["agents_listAgents"]],
			["change which model my agent uses", ["agents_updateAgent"]],
			["get rid of an agent I don't need", ["agents_archiveAgent"]],
			["start a conversation with my agent", ["sessions_createSession", "agents_message"]],
			[
				"say something to a chat already going",
				["sessions_sendSessionEvents", "sessions_createRun"],
			],
			["read back everything that was said", ["sessions_listEvents"]],
			["stop it while it is still working", ["sessions_sendSessionEvents"]],
			[
				"see past jobs and whether they failed",
				["automationRuns_list", "runs_list", "sessions_listRuns"],
			],
			["make something happen every morning at 9", ["automations_createAutomation"]],
			["pause my daily job for a while", ["automations_pauseAutomation"]],
			["kick off my scheduled task right now", ["automations_runAutomation"]],
			["notify my server when work finishes", ["webhooks_createWebhook"]],
			[
				"check why my callback URL got nothing",
				["webhooks_listDeliveries", "webhooks_listWebhooks"],
			],
			["give my agent somewhere to remember things", ["memoryStores_createMemoryStore"]],
			[
				"look up what it remembered about a customer",
				["memoryStores_listMemories", "memoryStores_getMemory"],
			],
			["fix a wrong fact it saved", ["memoryStores_updateMemory"]],
			["safely store my GitHub token", ["vaults_createConnectSession", "vaults_createVault"]],
			["replace a password that has expired", ["vaults_createConnectSession"]],
			[
				"choose which packages are installed for the agent",
				["environments_createEnvironment", "environments_updateEnvironment"],
			],
			["test how good my agent's answers are", ["evalRuns_create", "evalSets_create"]],
			["how much have I spent this month", ["usage_listUsage", "usage_getUsageSeries"]],
		],
	},
]
