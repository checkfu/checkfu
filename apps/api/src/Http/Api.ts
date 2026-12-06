import { CheckfuApi } from "@checkfu/sdk/Api"
import * as HttpApi from "effect/http-api/HttpApi"
import * as Struct from "effect/Struct"

export * from "@checkfu/sdk/Api"
export { makeCheckfuHttpApiClientWith as makeCheckfuClientWith } from "@checkfu/sdk/Api"

const standaloneGroups = [
	"workspaces",
	"api_keys",
	"budgets",
	"usage",
	"audit",
	"erasure_jobs",
] as const
const { health, ...projectGroups } = Struct.omit(CheckfuApi.groups, standaloneGroups)
type HostedGroup = (typeof CheckfuApi.groups)[Exclude<
	keyof typeof CheckfuApi.groups,
	(typeof standaloneGroups)[number]
>]
/** Workspace-scoped API for hosts that manage their own workspaces and API keys. */
export const HostedCheckfuApi: HttpApi.HttpApi<typeof CheckfuApi.identifier, HostedGroup> =
	HttpApi.make(CheckfuApi.identifier)
		.add(health, ...Object.values(projectGroups))
		.annotateMerge(CheckfuApi.annotations)
