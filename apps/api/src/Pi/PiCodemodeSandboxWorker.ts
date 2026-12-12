import { CodemodeSandboxDurableObject } from "@earendil-works/pi-codemode/cloudflare"

export class CodemodeSandbox extends CodemodeSandboxDurableObject {}

export default {
	fetch: () => new Response("Not found", { status: 404 }),
}
