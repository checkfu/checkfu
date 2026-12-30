import { execFile } from "node:child_process"
import { readFile, writeFile, rm } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { expect, it } from "vitest"

it(
	"follows refreshed pauses in the Effect tool example without answering approvals",
	{ timeout: 25_000 },
	async () => {
		const guide = await readFile(
			new URL("../../apps/docs/reference/typescript-sdk.mdx", import.meta.url),
			"utf8",
		)
		const source = guide.split("```ts effect-tools.ts\n")[1]?.split("\n```")[0]
		expect(source).toBeDefined()
		const file = new URL("./.docs-effect-tools.mts", import.meta.url)
		try {
			await writeFile(
				file,
				`
${source}
for (const count of [1,2,3]) {
const ids = ["a","b","approval"].slice(0,count)
const pending=[...ids]
const events=[]
const push=event=>events.push({...event,seq:events.length+1})
const pause=()=>push({type:"session.status_idle",stop_reason:{type:"requires_action",event_ids:[...pending]}})
for(const id of ids) push({type:"agent.custom_tool_use",id,name:id==="approval"?"other":"lookup_order",input:id})
pause()
const client={sessions:{events:{
stream:(_, {after=0})=>Stream.fromIterable(events.slice(after)),
send:(_, {events:[result]})=>Effect.sync(()=>{
const id=result.custom_tool_use_id
console.log("answer",id)
if(pending.shift()!==id)throw Error("duplicate result")
if(pending.length)pause()
else{
push({type:"agent.message",content:[{text:"Finished "+count}]})
push({type:"session.status_idle",stop_reason:{type:"end_turn"}})
}
})
}}}
await Effect.runPromise(followTurn("session").pipe(Effect.provideService(CheckfuClient,client)))
}
`,
			)
			const { stdout } = await promisify(execFile)(
				process.execPath,
				[fileURLToPath(import.meta.resolve("tsx/cli")), fileURLToPath(file)],
				{ timeout: 20_000 },
			)
			expect(stdout.match(/answer \w+|Finished \d/gu)).toEqual([
				"answer a",
				"Finished 1",
				"answer a",
				"answer b",
				"Finished 2",
				"answer a",
				"answer b",
			])
		} finally {
			await rm(file, { force: true })
		}
	},
)
