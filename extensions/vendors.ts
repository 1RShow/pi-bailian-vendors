export type VendorKey = "qwen" | "deepseek" | "glm" | "kimi" | "minimax" | "mimo" | "stepfun" | "ling" | "unisound" | "other";

export interface VendorProvider {
	key: VendorKey;
	providerId: string;
	name: string;
}

/** One Pi provider per model vendor, so `/model` groups Bailian models by maker. */
export const VENDOR_PROVIDERS: readonly VendorProvider[] = [
	{ key: "qwen", providerId: "bailian-qwen", name: "Bailian · Qwen" },
	{ key: "deepseek", providerId: "bailian-deepseek", name: "Bailian · DeepSeek" },
	{ key: "glm", providerId: "bailian-glm", name: "Bailian · Zhipu GLM" },
	{ key: "kimi", providerId: "bailian-kimi", name: "Bailian · Kimi (Moonshot)" },
	{ key: "minimax", providerId: "bailian-minimax", name: "Bailian · MiniMax" },
	{ key: "mimo", providerId: "bailian-mimo", name: "Bailian · Xiaomi MiMo" },
	{ key: "stepfun", providerId: "bailian-stepfun", name: "Bailian · StepFun" },
	{ key: "ling", providerId: "bailian-ling", name: "Bailian · Ling (Ant Digital)" },
	{ key: "unisound", providerId: "bailian-unisound", name: "Bailian · UniSound" },
	{ key: "other", providerId: "bailian-other", name: "Bailian · Other" },
];

/** Classify a Bailian/DashScope model ID by model vendor. Unknown vendors land in "other". */
export function classifyVendor(id: string): VendorKey {
	const lower = id.toLowerCase();
	if (lower.includes("qwen")) return "qwen";
	if (lower.includes("deepseek")) return "deepseek";
	if (lower.includes("glm") || lower.includes("zhipu")) return "glm";
	if (lower.includes("kimi") || lower.includes("moonshot")) return "kimi";
	if (lower.includes("minimax")) return "minimax";
	if (lower.includes("mimo")) return "mimo";
	if (lower.includes("stepfun")) return "stepfun";
	if (lower.includes("antdigital") || lower.includes("ling-")) return "ling";
	if (lower.includes("unisound")) return "unisound";
	return "other";
}

export type ModelCategory = "llm" | "vision" | "multimodal";

export const CATEGORY_LABELS: Record<ModelCategory, string> = {
	llm: "LLM",
	vision: "Vision",
	multimodal: "Multimodal",
};

/** Classify a model by product category: omni models are multimodal, vl models are vision, the rest are LLMs. */
export function classifyCategory(id: string): ModelCategory {
	const lower = id.toLowerCase();
	if (lower.includes("omni")) return "multimodal";
	if (/(?:^|[-_/])vl(?:[-_/\d.]|$)/i.test(lower)) return "vision";
	return "llm";
}
