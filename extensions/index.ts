import type { ExtensionAPI, ExtensionCommandContext, ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import {
	buildModelCatalog,
	parseModelListResponse,
	RECOMMENDED_MODEL_IDS,
	resolveBaseUrl,
	STATIC_FALLBACK_CATALOG,
} from "./helpers.ts";
import { CATEGORY_LABELS, classifyCategory, classifyVendor, VENDOR_PROVIDERS } from "./vendors.ts";
import type { ModelCategory, VendorKey } from "./vendors.ts";
import { effectiveRecommended, loadConfig, saveConfig } from "./config.ts";
import type { BailianVendorsConfig } from "./config.ts";
import { ensureModelListLabelOrder } from "./ui-patch.ts";

const DISCOVERY_CACHE_TTL_MS = 30_000;
const DISCOVERY_TIMEOUT_MS = 15_000;

function sanitizeRemoteMessage(value: unknown, apiKey: string): string | undefined {
	if (typeof value !== "string") return undefined;
	let text = value.replaceAll(apiKey, "[redacted]").replace(/sk-[A-Za-z0-9_-]{8,}/g, "[redacted]");
	text = text.replace(/[\r\n\t]+/g, " ").trim();
	return text ? text.slice(0, 300) : undefined;
}

async function readErrorMessage(response: Response, apiKey: string): Promise<string | undefined> {
	try {
		const payload = (await response.json()) as { message?: unknown; error?: { message?: unknown } | string };
		const message = payload?.message ?? (typeof payload?.error === "string" ? payload.error : payload?.error?.message);
		return sanitizeRemoteMessage(message, apiKey);
	} catch {
		return undefined;
	}
}

async function fetchCatalog(baseUrl: string, apiKey: string, signal: AbortSignal): Promise<ProviderModelConfig[]> {
	let response: Response;
	try {
		response = await fetch(`${baseUrl}/models`, {
			headers: {
				Accept: "application/json",
				Authorization: `Bearer ${apiKey}`,
			},
			signal,
		});
	} catch (error) {
		if (signal.aborted) throw error;
		throw new Error(`Bailian model discovery request failed: ${error instanceof Error ? error.message : "network error"}`);
	}

	if (!response.ok) {
		const remoteMessage = await readErrorMessage(response, apiKey);
		const hint = response.status === 401 || response.status === 403 ? " Check that the API key matches the configured region." : "";
		throw new Error(
			`Bailian model discovery failed with HTTP ${response.status}${remoteMessage ? `: ${remoteMessage}` : ""}.${hint}`,
		);
	}

	let payload: unknown;
	try {
		payload = await response.json();
	} catch {
		throw new Error("Bailian model discovery returned invalid JSON");
	}
	return buildModelCatalog(parseModelListResponse(payload)) as ProviderModelConfig[];
}

interface DiscoveryCacheEntry {
	key: string;
	at: number;
	promise: Promise<ProviderModelConfig[]>;
}

let discoveryCache: DiscoveryCacheEntry | undefined;

/** Reject for this caller on abort without cancelling the shared request other callers use. */
function raceAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
	if (!signal) return promise;
	if (signal.aborted) return Promise.reject(signal.reason ?? new Error("Aborted"));
	return new Promise<T>((resolve, reject) => {
		const onAbort = () => reject(signal.reason ?? new Error("Aborted"));
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(
			(value) => {
				signal.removeEventListener("abort", onAbort);
				resolve(value);
			},
			(error) => {
				signal.removeEventListener("abort", onAbort);
				reject(error);
			},
		);
	});
}

/** All vendor providers share one /models request per refresh burst. */
function discoverModels(baseUrl: string, apiKey: string, signal: AbortSignal | undefined): Promise<ProviderModelConfig[]> {
	if (!apiKey) {
		return Promise.reject(new Error("DASHSCOPE_API_KEY is not set; Bailian model discovery cannot authenticate"));
	}
	const key = `${baseUrl}\n${apiKey}`;
	const now = Date.now();
	let entry = discoveryCache;
	if (!entry || entry.key !== key || now - entry.at >= DISCOVERY_CACHE_TTL_MS) {
		const created: DiscoveryCacheEntry = {
			key,
			at: now,
			promise: fetchCatalog(baseUrl, apiKey, AbortSignal.timeout(DISCOVERY_TIMEOUT_MS)),
		};
		created.promise.catch(() => {
			if (discoveryCache === created) discoveryCache = undefined;
		});
		discoveryCache = created;
		entry = created;
	}
	return raceAbort(entry.promise, signal);
}

let lastCatalog: ProviderModelConfig[] = [];

/** Latest discovered catalog (unfiltered), for picking custom recommended models. */
function knownCatalog(): ProviderModelConfig[] {
	return lastCatalog.length > 0 ? lastCatalog : (STATIC_FALLBACK_CATALOG as ProviderModelConfig[]);
}

function filterModelsForVendor(
	vendorKey: VendorKey,
	catalog: readonly ProviderModelConfig[],
	config: BailianVendorsConfig,
): ProviderModelConfig[] {
	const recommended = new Set(effectiveRecommended(config));
	return catalog.filter(
		(model) => classifyVendor(model.id) === vendorKey && (!config.onlyRecommended || recommended.has(model.id)),
	);
}

function countVisibleBailianModels(ctx: ExtensionCommandContext): number {
	return ctx.modelRegistry
		.getAvailable()
		.filter((model) => VENDOR_PROVIDERS.some((vendor) => model.provider === vendor.providerId)).length;
}

function recommendedStateLabel(config: BailianVendorsConfig): string {
	return config.recommended.length > 0
		? `custom ${config.recommended.length}`
		: `built-in default ${RECOMMENDED_MODEL_IDS.length}`;
}

function configSummary(ctx: ExtensionCommandContext, config: BailianVendorsConfig): string {
	const mode = config.onlyRecommended ? "recommended only" : "all models";
	return `Showing ${countVisibleBailianModels(ctx)} Bailian models · Mode: ${mode} · Recommended: ${recommendedStateLabel(config)}`;
}

async function applyConfig(ctx: ExtensionCommandContext): Promise<void> {
	try {
		await ctx.modelRegistry.refresh();
	} catch (error) {
		ctx.ui.notify(`Failed to refresh the Bailian model list: ${error instanceof Error ? error.message : String(error)}`, "warning");
	}
}

const CATEGORY_ORDER: readonly ModelCategory[] = ["llm", "multimodal", "vision"];

interface CategoryGroup {
	category: ModelCategory;
	models: ProviderModelConfig[];
}

function groupByCategory(models: readonly ProviderModelConfig[]): CategoryGroup[] {
	return CATEGORY_ORDER.map((category) => ({
		category,
		models: models.filter((model) => classifyCategory(model.id) === category),
	})).filter((group) => group.models.length > 0);
}

async function toggleRecommendedModels(
	ctx: ExtensionCommandContext,
	config: BailianVendorsConfig,
	title: string,
	models: readonly ProviderModelConfig[],
): Promise<BailianVendorsConfig> {
	for (;;) {
		const selected = new Set(effectiveRecommended(config));
		const options = models.map((model) => `${selected.has(model.id) ? "✓" : "✗"} ${model.id}`);
		options.push("Back");
		const choice = await ctx.ui.select(`${title} (${selected.size} selected)`, options);
		if (!choice || choice === "Back") return config;
		const index = options.indexOf(choice);
		if (index < 0 || index >= models.length) continue;
		const modelId = models[index].id;
		const next = new Set(effectiveRecommended(config));
		if (next.has(modelId)) next.delete(modelId);
		else next.add(modelId);
		if (next.size === 0) {
			ctx.ui.notify('Keep at least one recommended model. Use "Restore built-in defaults" in the recommended models menu to reset.', "warning");
			continue;
		}
		config.recommended = [...next];
		saveConfig(config);
		if (config.onlyRecommended) await applyConfig(ctx);
		config = loadConfig();
	}
}

async function recommendedVendorModels(
	ctx: ExtensionCommandContext,
	config: BailianVendorsConfig,
	vendor: (typeof VENDOR_PROVIDERS)[number],
): Promise<BailianVendorsConfig> {
	const vendorModels = knownCatalog().filter((model) => classifyVendor(model.id) === vendor.key);
	if (vendorModels.length === 0) {
		ctx.ui.notify(`No available models found for ${vendor.name}`, "warning");
		return config;
	}
	const groups = groupByCategory(vendorModels);
	if (groups.length === 1) {
		const group = groups[0];
		return toggleRecommendedModels(
			ctx,
			config,
			`${vendor.name} · ${CATEGORY_LABELS[group.category]} — toggle recommended`,
			group.models,
		);
	}
	for (;;) {
		const selected = new Set(effectiveRecommended(config));
		const options = groups.map((group) => {
			const picked = group.models.filter((model) => selected.has(model.id)).length;
			return `${CATEGORY_LABELS[group.category]} — selected ${picked}/${group.models.length}`;
		});
		options.push("Back");
		const choice = await ctx.ui.select(`${vendor.name} — select model category`, options);
		if (!choice || choice === "Back") return config;
		const index = options.indexOf(choice);
		if (index >= 0 && index < groups.length) {
			const group = groups[index];
			config = await toggleRecommendedModels(
				ctx,
				config,
				`${vendor.name} · ${CATEGORY_LABELS[group.category]} — toggle recommended`,
				group.models,
			);
		}
	}
}

async function recommendedMenu(ctx: ExtensionCommandContext, config: BailianVendorsConfig): Promise<BailianVendorsConfig> {
	for (;;) {
		const effective = new Set(effectiveRecommended(config));
		const catalog = knownCatalog();
		const options = VENDOR_PROVIDERS.map((vendor) => {
			const groups = groupByCategory(catalog.filter((model) => classifyVendor(model.id) === vendor.key));
			if (groups.length === 0) return `${vendor.name} — no models`;
			const parts = groups.map((group) => {
				const picked = group.models.filter((model) => effective.has(model.id)).length;
				return `${CATEGORY_LABELS[group.category]} ${picked}/${group.models.length}`;
			});
			return `${vendor.name} — ${parts.join(" · ")}`;
		});
		options.push("Restore built-in defaults", "Back");
		const choice = await ctx.ui.select(`Recommended models (${recommendedStateLabel(config)})`, options);
		if (!choice || choice === "Back") return config;
		if (choice === "Restore built-in defaults") {
			config.recommended = [];
			saveConfig(config);
			if (config.onlyRecommended) await applyConfig(ctx);
			config = loadConfig();
			ctx.ui.notify(`Recommended models restored to built-in defaults (${RECOMMENDED_MODEL_IDS.length})`, "info");
			continue;
		}
		const vendorIndex = options.indexOf(choice);
		if (vendorIndex >= 0 && vendorIndex < VENDOR_PROVIDERS.length) {
			config = await recommendedVendorModels(ctx, config, VENDOR_PROVIDERS[vendorIndex]);
		}
	}
}

async function modelsMenu(ctx: ExtensionCommandContext): Promise<void> {
	let config = loadConfig();
	for (;;) {
		const options = [
			"Show recommended only",
			`Customize recommended models (${recommendedStateLabel(config)})`,
			"Show all models",
			"Close",
		];
		const choice = await ctx.ui.select(`Bailian model visibility (showing ${countVisibleBailianModels(ctx)})`, options);
		if (!choice || choice === "Close") return;
		if (choice === "Show recommended only") {
			config.onlyRecommended = true;
			saveConfig(config);
			await applyConfig(ctx);
			ctx.ui.notify(configSummary(ctx, config), "info");
		} else if (choice.startsWith("Customize recommended models")) {
			config = await recommendedMenu(ctx, config);
		} else if (choice === "Show all models") {
			config.onlyRecommended = false;
			saveConfig(config);
			await applyConfig(ctx);
			ctx.ui.notify(configSummary(ctx, config), "info");
		}
	}
}

async function handleCommandArgs(ctx: ExtensionCommandContext, args: string): Promise<boolean> {
	const command = args.trim().toLowerCase();
	if (!command) return false;

	if (command === "recommended") {
		const config = loadConfig();
		config.onlyRecommended = true;
		saveConfig(config);
		await applyConfig(ctx);
		ctx.ui.notify(configSummary(ctx, loadConfig()), "info");
		return true;
	}
	if (command === "all") {
		const config = loadConfig();
		config.onlyRecommended = false;
		saveConfig(config);
		await applyConfig(ctx);
		ctx.ui.notify(configSummary(ctx, loadConfig()), "info");
		return true;
	}
	return false;
}

export default function bailianVendorsExtension(pi: ExtensionAPI): void {
	const baseUrl = resolveBaseUrl(process.env);
	const initialConfig = loadConfig();

	const uiPatch = ensureModelListLabelOrder();
	if (uiPatch.changed || uiPatch.error) {
		pi.on("session_start", async (_event, ctx) => {
			if (uiPatch.error) {
				ctx.ui.notify(`pi-bailian-vendors: could not reorder pi's /model list labels: ${uiPatch.error}`, "warning");
			} else {
				ctx.ui.notify(
					"pi-bailian-vendors: updated pi's /model list order (category label now after [provider]). Restart pi to apply.",
					"info",
				);
			}
		});
	}

	for (const vendor of VENDOR_PROVIDERS) {
		const fallback = filterModelsForVendor(vendor.key, STATIC_FALLBACK_CATALOG as ProviderModelConfig[], initialConfig);
		pi.registerProvider(vendor.providerId, {
			name: vendor.name,
			baseUrl,
			apiKey: "$DASHSCOPE_API_KEY",
			authHeader: true,
			api: "openai-completions",
			models: fallback,
			async refreshModels(context) {
				const apiKey = process.env.DASHSCOPE_API_KEY?.trim() ?? "";
				const catalog = await discoverModels(baseUrl, apiKey, context.signal);
				lastCatalog = catalog;
				return filterModelsForVendor(vendor.key, catalog, loadConfig());
			},
		});
	}

	pi.registerCommand("bailian-models", {
		description: "Choose which Bailian models to show (recommended only / customize recommended / all models)",
		handler: async (args, ctx) => {
			if (await handleCommandArgs(ctx, args)) return;
			if (!ctx.hasUI) {
				ctx.ui.notify(configSummary(ctx, loadConfig()), "info");
				return;
			}
			await modelsMenu(ctx);
		},
	});
}
