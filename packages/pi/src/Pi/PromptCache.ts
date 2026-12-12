const FNV1A_64_OFFSET = 0xcb_f2_9c_e4_84_22_23_25n
const FNV1A_64_PRIME = 0x01_00_00_00_01_b3n
const FNV1A_64_MASK = 0xff_ff_ff_ff_ff_ff_ff_ffn
const encoder = new TextEncoder()

export interface DynamicPromptSection {
	readonly name?: string
	readonly content: string
}

export interface SplitSystemPromptInput {
	readonly staticPrefix: string
	readonly dynamicSections?: ReadonlyArray<string | DynamicPromptSection>
}

export interface StaticSystemPromptBlock {
	readonly text: string
	readonly cacheControl: "ephemeral"
}

export interface DynamicSystemPromptBlock {
	readonly text: string
}

export type SystemPromptBlock = StaticSystemPromptBlock | DynamicSystemPromptBlock

export interface SplitSystemPromptResult {
	readonly staticBlock: StaticSystemPromptBlock
	readonly dynamicBlock: DynamicSystemPromptBlock | null
	readonly blocks: ReadonlyArray<SystemPromptBlock>
	readonly prefixHash: string
}

export const hashPromptPrefix = (text: string): string => {
	let hash = FNV1A_64_OFFSET
	for (const byte of encoder.encode(text)) {
		hash ^= BigInt(byte)
		hash = (hash * FNV1A_64_PRIME) & FNV1A_64_MASK
	}
	return hash.toString(16).padStart(16, "0")
}

const renderDynamicSection = (section: string | DynamicPromptSection): string | null => {
	if (typeof section === "string") {
		return section.trim().length > 0 ? section : null
	}
	if (section.content.trim().length === 0) {
		return null
	}
	const heading = section.name?.trim()
	return heading !== undefined && heading.length > 0
		? `## ${heading}\n${section.content}`
		: section.content
}

export const splitSystemPrompt = ({
	staticPrefix,
	dynamicSections,
}: SplitSystemPromptInput): SplitSystemPromptResult => {
	const staticBlock: StaticSystemPromptBlock = {
		text: staticPrefix,
		cacheControl: "ephemeral",
	}
	const renderedSections = (dynamicSections ?? [])
		.map(renderDynamicSection)
		.filter((section): section is string => section !== null)
	const dynamicBlock: DynamicSystemPromptBlock | null =
		renderedSections.length > 0 ? { text: renderedSections.join("\n\n") } : null
	const blocks: ReadonlyArray<SystemPromptBlock> =
		dynamicBlock === null ? [staticBlock] : [staticBlock, dynamicBlock]
	return {
		staticBlock,
		dynamicBlock,
		blocks,
		prefixHash: hashPromptPrefix(staticBlock.text),
	}
}
