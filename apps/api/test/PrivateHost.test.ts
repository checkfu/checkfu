import { isLocalOrPrivateHost } from "@checkfu/sdk/WebhookUrl"
import { expect, it } from "vitest"

const PRIVATE = [
	"",
	"localhost",
	"LOCALHOST.",
	"app.localhost",
	"printer.local",
	"host.localdomain",
	"host.localdomain.",
	"metadata.internal",
	"home.arpa",
	"metadata",
	"127.0.0.1",
	"10.0.0.1",
	"169.254.169.254",
	"100.64.0.1",
	"::1",
	"[::1]",
	"fe80::1",
	"::ffff:127.0.0.1",
	"[::ffff:7f00:1]",
	"2001:db8::1",
]
const PUBLIC = ["example.com", "EXAMPLE.com.", "8.8.8.8", "[2606:4700::1111]", "2606:4700::1111"]

it("refuses local and private hosts and takes public ones", () => {
	for (const [hosts, refused] of [
		[PRIVATE, true],
		[PUBLIC, false],
	] as const) {
		for (const host of hosts) {
			expect({ host, refused: isLocalOrPrivateHost(host) }).toEqual({ host, refused })
		}
	}
})
