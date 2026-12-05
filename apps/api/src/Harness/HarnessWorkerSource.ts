import { harnessWorkerSource } from "@checkfu/harnesses/alchemy"

const alternateHarnessWorkerEntry = import.meta.url.endsWith(".ts")
	? "./AlternateHarnessWorker.ts"
	: "./AlternateHarnessWorker.js"

export default harnessWorkerSource(new URL(alternateHarnessWorkerEntry, import.meta.url).href)
