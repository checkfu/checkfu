import { harnessWorkerSource } from "@checkfu/cloudflare-harnesses/alchemy"

export default harnessWorkerSource(new URL("./AlternateHarnessWorker.ts", import.meta.url).href)
