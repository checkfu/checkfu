/** Runs on the invitation page. The token stays in the address's fragment, which no server receives. */
export const inviteScript = `
const token=location.hash.slice(1)
history.replaceState(null,"",location.pathname)
const find=(id)=>document.getElementById(id)
const accept=find("accept"),status=find("status"),key=find("key"),copy=find("copy")
if(!token){accept.disabled=true;status.textContent="Open the complete invitation link."}
const ask=async()=>{
 const reply=await fetch(location.pathname,{method:"POST",headers:{"content-type":"application/json"},credentials:"omit",redirect:"error",body:JSON.stringify({token})})
 if(reply.ok) return reply.json()
 if(reply.status!==404&&reply.status!==400) throw new Error()
}
accept.onclick=async()=>{
 accept.disabled=true
 status.textContent="Accepting…"
 try{
 const result=await ask()
 if(!result){status.textContent="This invitation was used or withdrawn, or it is older than 24 hours. If you already accepted it, ask the person who invited you for another API key, otherwise for a new link.";return}
 status.textContent="You joined "+result.api_key.workspace_id+" as "+result.member.role+". Copy your API key now. It won’t appear again."
 accept.hidden=true
 find("joined").hidden=false
 key.value=result.api_key.secret
 key.select()
 }catch{status.textContent="Could not accept the invitation. Try again.";accept.disabled=false}
}
copy.onclick=async()=>{
 key.select()
 try{await navigator.clipboard.writeText(key.value);copy.textContent="Copied"}
 catch{copy.textContent="Press Ctrl+C or ⌘C to copy"}
}`

export const invitePage = (nonce: string) =>
	`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Workspace invitation · Checkfu</title><style nonce="${nonce}">html{color-scheme:light dark;font:17px/1.55 system-ui}main{max-width:32rem;margin:12vh auto;padding:1.5rem}button,textarea{font:inherit;padding:.7rem;border-radius:.4rem}button{cursor:pointer}textarea{box-sizing:border-box;width:100%;font-family:monospace}</style><main><strong>Checkfu</strong><h1>Workspace invitation</h1><p id="status" role="status">Accept to join the workspace and receive a personal API key. Keep the key private.</p><button id="accept">Accept invitation</button><div id="joined" hidden><textarea id="key" readonly autocomplete="off" aria-label="API key" rows="3"></textarea><p><button id="copy">Copy API key</button></p><p>Sign in to the Checkfu Dashboard with this key, or set it as <code>CHECKFU_API_KEY</code> for the CLI and the SDKs.</p></div></main><script nonce="${nonce}">${inviteScript}</script></html>`
