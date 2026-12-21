import fs from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { RECOMMENDED_MODEL_IDS } from "./helpers.ts";

export interface BailianVendorsConfig {
	/** Show only models in the recommended list (default: true, show the 12 built-in per-vendor flagships). */
	onlyRecommended: boolean;
	/** Custom recommended model IDs. Empty means the built-in per-vendor flagships. */
	recommended: string[];
}

export function defaultConfig(): BailianVendorsConfig {
	return { onlyRecommended: true, recommended: [] };
}

/** The user's custom recommended list, or the built-in defaults when unset. */
export function effectiveRecommended(config: BailianVendorsConfig): string[] {
	return config.recommended.length > 0 ? [...config.recommended] : [...RECOMMENDED_MODEL_IDS];
}

export function getAgentDir(): string {
	const envDir = process.env.PI_CODING_AGENT_DIR?.trim();
	if (!envDir) return join(homedir(), ".pi", "agent");
	if (envDir === "~") return homedir();
	if (envDir.startsWith("~/") || envDir.startsWith("~\\")) return join(homedir(), envDir.slice(2));
	return envDir;
}

export function getConfigPath(): string {
	return join(getAgentDir(), "bailian-vendors.json");
}

function stringList(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	return value
		.filter((item): item is string => typeof item === "string")
		.map((item) => item.trim())
		.filter(Boolean);
}

export function loadConfig(): BailianVendorsConfig {
	let raw: unknown;
	try {
		raw = JSON.parse(fs.readFileSync(getConfigPath(), "utf8").replace(/^\uFEFF/, ""));
	} catch {
		return defaultConfig();
	}
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return defaultConfig();
	const data = raw as Record<string, unknown>;
	const config = defaultConfig();
	if (typeof data.onlyRecommended === "boolean") config.onlyRecommended = data.onlyRecommended;
	config.recommended = stringList(data.recommended);
	return config;
}

export function saveConfig(config: BailianVendorsConfig): void {
	const path = getConfigPath();
	fs.mkdirSync(dirname(path), { recursive: true });
	fs.writeFileSync(path, JSON.stringify(config, null, 2) + "\n", "utf8");
}
