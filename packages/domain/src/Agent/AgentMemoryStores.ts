import { AgentMemoryStores } from "@checkfu/sdk/Schemas"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"

export const NO_AGENT_MEMORY_STORES = "[]"

const storesJson = Schema.fromJsonString(AgentMemoryStores)
const decodeStores = Schema.decodeUnknownOption(storesJson)
const encodeStores = Schema.encodeOption(storesJson)

export const decodeAgentMemoryStores = (text: string): AgentMemoryStores =>
	Option.getOrElse(decodeStores(text), () => [])

export const encodeAgentMemoryStores = (stores: AgentMemoryStores): string =>
	Option.getOrElse(encodeStores(stores), () => NO_AGENT_MEMORY_STORES)
