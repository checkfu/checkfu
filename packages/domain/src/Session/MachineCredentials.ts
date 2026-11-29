import { MachineCredentials } from "@checkfu/sdk/Schemas"
import type { MachineCredential } from "@checkfu/sdk/Schemas"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"

export { MachineCredential, MachineCredentials } from "@checkfu/sdk/Schemas"

export const MAX_MACHINE_CREDENTIALS_TEXT_LENGTH = 8192

export const MachineCredentialsText = Schema.String.check(
	Schema.isMaxLength(MAX_MACHINE_CREDENTIALS_TEXT_LENGTH),
)

const machineJson = Schema.fromJsonString(MachineCredentials)
const encode = Schema.encodeUnknownOption(machineJson)
const read = Schema.decodeOption(machineJson)
const fits = Schema.is(MachineCredentialsText)

export const encodeMachineCredentials = (
	credentials: ReadonlyArray<MachineCredential>,
): string | undefined => Option.getOrUndefined(Option.filter(encode(credentials), fits))

export const decodeMachineCredentials = (
	text: string | undefined,
): ReadonlyArray<MachineCredential> =>
	text === undefined ? [] : Option.getOrElse(read(text), () => [])
