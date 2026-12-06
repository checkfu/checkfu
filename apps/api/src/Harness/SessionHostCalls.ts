import { CredentialAuth, EnvironmentConfig, OpenApiSelection } from "@checkfu/sdk/Schemas"
import { ModelUsage, PositiveInt } from "@checkfu/domain/Session/SessionTypes"
import {
	HarnessActionAnswer,
	HarnessRecoveredTurn,
	HarnessTurnOutcome,
	HarnessTurnRequest,
} from "@checkfu/harnesses/session-protocol"
import * as Schema from "effect/Schema"
import { OutputBytes, OutputRead, OutputsListing } from "../Workspace/SessionOutputs.ts"
import {
	HeldSecret,
	LegacyHeldSecret,
	PutMode,
	PutOutcome,
	RetainedBearerTarget,
	retainedBearer,
	retainedBearerTargetOf,
} from "../Connection/SecretCustody.ts"
import { SuppliedOAuthGrant, SuppliedOAuthSummary } from "../Connection/SuppliedOAuth.ts"
import { ProviderCredentialCalls } from "../Connection/ProviderCredentialRegistry.ts"
import { OAuthHarnessCalls } from "../Connection/OAuthCalls.ts"
import { SkillReading } from "../Skills/SkillReader.ts"
import { OpenApiImportOptions, OpenApiImportOutcome } from "@checkfu/harnesses/openapi"
import { RepositoryMount, TurnToken, WorkspacePreparation } from "../Workspace/WorkspaceShapes.ts"
import { CloudflareDecisionCalls } from "../Judgment/CloudflareDecisionGateway.ts"
import { Heartbeat, ResultReceipt, WorkItem, WorkResult } from "../SelfHosted/WorkQueue.ts"

const ScopedSecretCall = Schema.Tuple([Schema.String, Schema.String, HeldSecret, PutMode])
const PutSecretCall = Schema.Union([
	ScopedSecretCall,
	Schema.Tuple([Schema.String, Schema.String, LegacyHeldSecret, Schema.String, PutMode]),
])
const parseRetainedTarget = Schema.decodeUnknownSync(RetainedBearerTarget)

export const putSecretArguments = (
	vaultId: string,
	credentialId: string,
	secret: HeldSecret,
	mode: PutMode,
): typeof PutSecretCall.Type => {
	const target = retainedBearerTargetOf(secret.auth)
	return target === undefined
		? [vaultId, credentialId, secret, mode]
		: [vaultId, credentialId, { type: "static_bearer", token: secret.token }, target, mode]
}

export const scopedSecretCall = (args: typeof PutSecretCall.Type): typeof ScopedSecretCall.Type => {
	if (args.length === 4) {
		return args
	}
	const [vaultId, credentialId, bearer, target, mode] = args
	return [vaultId, credentialId, retainedBearer(bearer.token, parseRetainedTarget(target)), mode]
}

export const SessionHostCalls = {
	...OAuthHarnessCalls,
	...ProviderCredentialCalls,
	...CloudflareDecisionCalls,
	recoverTurn: {
		args: Schema.Tuple([Schema.String, Schema.String, Schema.optionalKey(PositiveInt)]),
		result: HarnessRecoveredTurn,
	},
	closeUnsubmittedTurn: {
		args: Schema.Tuple([Schema.String, Schema.String]),
		result: Schema.Boolean,
	},
	runTurn: { args: Schema.Tuple([Schema.String, HarnessTurnRequest]), result: HarnessTurnOutcome },
	modelAcceptsImages: {
		args: Schema.Tuple([Schema.String, Schema.String]),
		result: Schema.Boolean,
	},
	abortTurn: { args: Schema.Tuple([Schema.String, Schema.String]), result: Schema.Boolean },
	eraseConversation: { args: Schema.Tuple([Schema.String]), result: Schema.Void },
	listOutputs: {
		args: Schema.Tuple([Schema.String, Schema.Int]),
		result: Schema.NullOr(OutputsListing),
	},
	readOutputs: {
		args: Schema.Tuple([Schema.String, Schema.Int, Schema.Array(OutputRead)]),
		result: Schema.NullOr(Schema.Array(OutputBytes)),
	},
	pauseUsage: {
		args: Schema.Tuple([
			Schema.String,
			Schema.String,
			Schema.String,
			Schema.optionalKey(PositiveInt),
		]),
		result: ModelUsage,
	},
	answerCall: {
		args: Schema.Tuple([Schema.String, Schema.String, HarnessActionAnswer]),
		result: Schema.Literals(["delivered", "gone"]),
	},
	customToolFaults: {
		args: Schema.Tuple([
			Schema.Array(Schema.Struct({ name: Schema.String, input_schema: Schema.JsonObject })),
			Schema.Array(Schema.String),
		]),
		result: Schema.Array(Schema.NullOr(Schema.String)),
	},
	importOpenApi: {
		args: Schema.Tuple([
			Schema.Union([Schema.String, Schema.JsonObject]),
			Schema.UndefinedOr(OpenApiSelection),
			OpenApiImportOptions,
		]),
		result: OpenApiImportOutcome,
	},
	prepareWorkspace: {
		args: Schema.Tuple([
			Schema.String,
			TurnToken,
			Schema.Array(RepositoryMount),
			Schema.NullOr(Schema.Array(Schema.String)),
			Schema.optionalKey(Schema.NullOr(EnvironmentConfig)),
			Schema.optionalKey(Schema.String),
		]),
		result: WorkspacePreparation,
	},
	storeRepositoryToken: {
		args: Schema.Tuple([Schema.String, Schema.String, Schema.String, Schema.Boolean]),
		result: Schema.Void,
	},
	interruptWorkspace: { args: Schema.Tuple([Schema.String, TurnToken]), result: Schema.Void },
	checkpointWorkspace: { args: Schema.Tuple([Schema.String, TurnToken]), result: Schema.Void },
	discardWorkspace: { args: Schema.Tuple([Schema.String]), result: Schema.Void },
	putSecret: {
		args: PutSecretCall,
		result: PutOutcome,
	},
	putOAuthSecret: {
		args: Schema.Tuple([Schema.String, Schema.String, CredentialAuth, SuppliedOAuthGrant, PutMode]),
		result: PutOutcome,
	},
	oauthSummary: {
		args: Schema.Tuple([Schema.String, Schema.String]),
		result: SuppliedOAuthSummary,
	},
	eraseSecret: { args: Schema.Tuple([Schema.String, Schema.String]), result: Schema.Void },
	sealVault: { args: Schema.Tuple([Schema.String]), result: Schema.Void },
	readSkill: { args: Schema.Tuple([Schema.String]), result: SkillReading },
	leaseWork: {
		args: Schema.Tuple([Schema.String, Schema.String, Schema.Int, Schema.Int]),
		result: Schema.Array(WorkItem),
	},
	heartbeatWork: {
		args: Schema.Tuple([Schema.String, Schema.String, Schema.Array(Schema.String)]),
		result: Heartbeat,
	},
	leasedWork: {
		args: Schema.Tuple([Schema.String, Schema.String]),
		result: Schema.NullOr(WorkItem),
	},
	reportWork: {
		args: Schema.Tuple([Schema.String, Schema.String, Schema.String, WorkResult]),
		result: ResultReceipt,
	},
} as const
