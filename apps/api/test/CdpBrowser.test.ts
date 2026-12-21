import { spawnSync } from "node:child_process"
import { expect, it } from "vitest"
import { browserCommand } from "../src/Workspace/CdpBrowser.ts"

const endpoint = "wss://browser.example.com/session"
const page = { url: "https://example.com/", expression: "document.title" }

it("rejects local pages and missing expressions before running anything", () => {
	for (const url of ["file:///etc/hosts", "http://127.0.0.1", "https://localhost", "invalid"]) {
		expect(browserCommand(endpoint, { ...page, url })).toBeUndefined()
	}
	expect(browserCommand(endpoint, { url: page.url })).toBeUndefined()
})

it("opens an isolated target through the authenticated runner proxy and waits for the requested page", () => {
	const argv = browserCommand(endpoint, page)
	if (!argv) {
		throw new Error("Expected a browser command")
	}
	const fake = String.raw`
import json, sys, types
class Peer:
    def __init__(self,endpoint,**options):
        assert endpoint=="wss://browser.example.com/session"
        assert options["http_proxy_auth"]==("session","key")
        assert options["http_proxy_host"]=="proxy" and options["http_proxy_port"]==3128
        assert options["redirect_limit"]==0
        self.queue=[]
    def send(self,data):
        msg=json.loads(data)
        method,params=msg["method"],msg["params"]
        if method=="Target.createBrowserContext":
            assert params["disposeOnDetach"]
            result={"browserContextId":"ctx"}
        elif method=="Target.createTarget":
            assert params["browserContextId"]=="ctx"
            result={"targetId":"tab"}
        elif method=="Target.attachToTarget":
            assert params["targetId"]=="tab"
            result={"sessionId":"s"}
        else:
            assert msg["sessionId"]=="s"
            result={}
            if method=="Page.navigate":
                assert params["url"]=="https://example.com/"
                self.queue.append({"method":"Page.loadEventFired","sessionId":"s"})
            elif method=="Runtime.evaluate":
                assert params["expression"]=="document.title"
                result={"result":{"value":"Page title"}}
            else:
                assert method=="Page.enable"
        self.queue.append({"id":msg["id"],"result":result})
    def recv(self):
        return json.dumps(self.queue.pop(0))
    def close(self):
        print("closed")
sys.modules["websocket"]=types.SimpleNamespace(create_connection=Peer)
`
	const result = spawnSync("python3", ["-I", "-c", fake + argv[3], ...argv.slice(4)], {
		encoding: "utf8",
		env: { ...process.env, HTTPS_PROXY: "http://session:key@proxy:3128" },
	})
	expect(result.status, result.stderr).toBe(0)
	expect(result.stdout.trim()).toBe('"Page title"\nclosed')
})
