import * as Schema from "effect/Schema"
import * as Option from "effect/Option"
import { hasPublicHost, isLocalOrPrivateHost } from "@checkfu/sdk/WebhookUrl"

const decode = Schema.decodeUnknownOption(
	Schema.Struct({
		url: Schema.String.check(Schema.isMaxLength(4096)),
		expression: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(16_384)),
	}),
)

// The runner's internal network only permits outbound TLS through its authenticated proxy.
const driver = String.raw`
import json, os, sys
from urllib.parse import urlsplit, unquote
import websocket

def drive(endpoint, page, expression):
    proxy = urlsplit(os.environ["HTTPS_PROXY"])
    if proxy.scheme != "http" or not proxy.hostname or not proxy.port:
        raise ValueError()
    auth = (unquote(proxy.username), unquote(proxy.password or "")) if proxy.username else None
    ws = websocket.create_connection(endpoint, timeout=12, redirect_limit=0,
        http_proxy_host=proxy.hostname, http_proxy_port=proxy.port,
        http_proxy_auth=auth, http_no_proxy=[""], suppress_origin=True)
    serial = 0
    loaded = False
    session = None
    def receive():
        nonlocal loaded
        event = json.loads(ws.recv())
        if event.get("method") == "Page.loadEventFired" and event.get("sessionId") == session:
            loaded = True
        return event
    def call(method, **params):
        nonlocal serial
        serial += 1
        message = dict(id=serial, method=method, params=params)
        if session:
            message["sessionId"] = session
        ws.send(json.dumps(message))
        while True:
            reply = receive()
            if reply.get("id") == serial:
                return reply["result"]
    try:
        context = call("Target.createBrowserContext", disposeOnDetach=True)["browserContextId"]
        target = call("Target.createTarget", url="about:blank", browserContextId=context)["targetId"]
        session = call("Target.attachToTarget", targetId=target, flatten=True)["sessionId"]
        call("Page.enable")
        loaded = False
        if call("Page.navigate", url=page).get("errorText"):
            raise ValueError()
        while not loaded:
            receive()
        result = call("Runtime.evaluate", expression=expression, awaitPromise=True, returnByValue=True)
        if "exceptionDetails" in result:
            raise ValueError()
        print(json.dumps(result["result"]["value"]))
    finally:
        ws.close()

try:
    drive(*sys.argv[1:])
except Exception:
    sys.exit("Browser operation failed. Check the endpoint, page and expression.")
`

/** Keep page input and code as separate arguments, outside the machine command. */
export const browserCommand = (endpoint: string, input: unknown) => {
	const args = Option.getOrUndefined(decode(input))
	if (!args || !URL.canParse(args.url) || !hasPublicHost(endpoint)) {
		return undefined
	}
	const page = new URL(args.url)
	if (
		!["http:", "https:"].includes(page.protocol) ||
		page.username ||
		page.password ||
		isLocalOrPrivateHost(page.hostname)
	) {
		return undefined
	}
	return ["/usr/bin/python3", "-I", "-c", driver, endpoint, page.href, args.expression]
}
