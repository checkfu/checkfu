import { harnessWorkerSource } from "@checkfu/harnesses/alchemy"

export default harnessWorkerSource(new URL("./AlternateHarnessWorker.ts", import.meta.url).href)
