import { defineConfig } from "vitest/config"
import { journeyTags } from "./Journeys.ts"

export default defineConfig({ test: { tags: journeyTags } })
