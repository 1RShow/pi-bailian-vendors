import https from "node:https";
import { openAICompletionsApi } from "@earendil-works/pi-ai";
import type { Model, Provider, ProviderAuth } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	BAILIAN_AUTH_PROVIDER_ID,
	BAILIAN_AUTH_PROVIDER_NAME,
	checkBailianAuth,
	resolveBailianAuth,
	resolveBailianRefreshAuth,
	runBailianLogin,
	safeDefaultBaseUrl,
} from "./auth.ts";
import {
	type BailianModelDefinition,
	buildModelCatalog,
	parseModelListResponse,
	RECOMMENDED_MODEL_IDS,
	STATIC_FALLBACK_CATALOG,
} from "./helpers.ts";
import { CATEGORY_LABELS, classifyCategory, classifyVendor, VENDOR_PROVIDERS } from "./vendors.ts";
import type { ModelCategory, VendorKey } from "./vendors.ts";
import { effectiveRecommended, loadConfig, saveConfig } from "./config.ts";
import type { BailianVendorsConfig } from "./config.ts";
import { ensureModelListLabelOrder } from "./ui-patch.ts";

const DISCOVERY_CACHE_TTL_MS = 30_000;
const DISCOVERY_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;

function sanitizeRemoteMessage(value: unknown, apiKey: string): string | undefined {
	if (typeof value !== "string") return undefined;
	let text = value.replaceAll(apiKey, "[redacted]").replace(/sk-[A-Za-z0-9_-]{8,}/g, "[redacted]");
	text = text.replace(/[\r\n\t]+/g, " ").trim();
	return text ? text.slice(0, 300) : undefined;
}

function parseErrorMessage(body: string, apiKey: string): string | undefined {
	try {
		const payload = JSON.parse(body) as { message?: unknown; error?: { message?: unknown } | string };
		const message = payload?.message ?? (typeof payload?.error === "string" ? payload.error : payload?.error?.message);
		return sanitizeRemoteMessage(message, apiKey);
	} catch {
		return undefined;
	}
}

/**
 * Use node:https with agent:false instead of global fetch() (Undici) to avoid the
 * Windows Node.js v24 libuv teardown assertion (src\win\async.c:76) on CLI exit.
 */
function httpsGetText(urlString: string, apiKey: string, timeoutMs: number): Promise<{ status: number; body: string }> {
	return new Promise((resolve, reject) => {
		const url = new URL(urlString);
		if (url.protocol !== "https:") {
			reject(new Error("Bailian model discovery requires an https URL"));
			return;
		}

		let settled = false;
		let timer: ReturnType<typeof setTimeout> | undefined;

		const settle = (fn: () => void): void => {
			if (settled) return;
			settled = true;
			if (timer) {
				clearTimeout(timer);
				timer = undefined;
			}
			fn();
		};

		const req = https.request(
			url,
			{
				method: "GET",
				agent: false,
				headers: {
					Accept: "application/json",
					Authorization: `Bearer ${apiKey}`,
					Connection: "close",
				},
			},
			(res) => {
				const chunks: Buffer[] = [];
				let totalBytes = 0;

				res.on("data", (chunk: Buffer | string) => {
					if (settled) return;
					const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
					totalBytes += buffer.length;
					if (totalBytes > MAX_RESPONSE_BYTES) {
						const err = new Error("Bailian model discovery response exceeded size limit");
						res.destroy(err);
						req.destroy(err);
						settle(() => reject(err));
						return;
					}
					chunks.push(buffer);
				});

				res.on("error", (error) => {
					settle(() => reject(error));
				});

				res.on("end", () => {
					const status = res.statusCode ?? 0;
					const body = Buffer.concat(chunks).toString("utf8");
					settle(() => resolve({ status, body }));
				});

				res.on("close", () => {
					if (!res.complete) {
						settle(() => reject(new Error("connection closed prematurely")));
					}
				});
			},
		);

		timer = setTimeout(() => {
			const err = new Error(`request timed out after ${timeoutMs}ms`);
			req.destroy(err);
			settle(() => reject(err));
		}, timeoutMs);

		req.on("error", (error) => {
			settle(() => reject(error));
		});

		req.end();
	});
}

async function fetchCatalog(baseUrl: string, apiKey: string, timeoutMs: number): Promise<BailianModelDefinition[]> {
	let status: number;
	let body: string;
	try {
		({ status, body } = await httpsGetText(`${baseUrl}/models`, apiKey, timeoutMs));
	} catch (error) {
		const message = sanitizeRemoteMessage(error instanceof Error ? error.message : undefined, apiKey) ?? "network error";
		throw new Error(`Bailian model discovery request failed: ${message}`);
	}

	if (status < 200 || status >= 300) {
		const remoteMessage = parseErrorMessage(body, apiKey);
		const hint = status === 401 || status === 403 ? " Check that the API key matches the configured region." : "";
		throw new Error(
			`Bailian model discovery failed with HTTP ${status}${remoteMessage ? `: ${remoteMessage}` : ""}.${hint}`,
		);
	}

	let payload: unknown;
	try {
		payload = JSON.parse(body);
	} catch {
		throw new Error("Bailian model discovery returned invalid JSON");
	}
	return buildModelCatalog(parseModelListResponse(payload));
}

interface DiscoveryCacheEntry {
	key: string;
	at: number;
	promise: Promise<BailianModelDefinition[]>;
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
function discoverModels(baseUrl: string, apiKey: string, signal: AbortSignal | undefined): Promise<BailianModelDefinition[]> {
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
			promise: fetchCatalog(baseUrl, apiKey, DISCOVERY_TIMEOUT_MS),
		};
		created.promise.catch(() => {
			if (discoveryCache === created) discoveryCache = undefined;
		});
		discoveryCache = created;
		entry = created;
	}
	return raceAbort(entry.promise, signal);
}

let lastCatalog: BailianModelDefinition[] = [];

/** Latest discovered catalog (unfiltered), for picking custom recommended models. */
function knownCatalog(): BailianModelDefinition[] {
	return lastCatalog.length > 0 ? lastCatalog : STATIC_FALLBACK_CATALOG;
}

function toPiModel(providerId: string, baseUrl: string, model: BailianModelDefinition): Model<"openai-completions"> {
	return {
		id: model.id,
		name: model.name,
		...(model.label ? { label: model.label } : {}),
		api: "openai-completions",
		provider: providerId,
		baseUrl,
		reasoning: model.reasoning,
		...(model.thinkingLevelMap ? { thinkingLevelMap: model.thinkingLevelMap } : {}),
		input: [...model.input],
		cost: { ...model.cost },
		contextWindow: model.contextWindow,
		maxTokens: model.maxTokens,
		compat: { ...model.compat },
	};
}

function toPiModels(
	providerId: string,
	baseUrl: string,
	models: readonly BailianModelDefinition[],
): Model<"openai-completions">[] {
	return models.map((model) => toPiModel(providerId, baseUrl, model));
}

function filterByConfig(
	models: readonly Model<"openai-completions">[],
	config: BailianVendorsConfig,
): Model<"openai-completions">[] {
	if (!config.onlyRecommended) return [...models];
	const recommended = new Set(effectiveRecommended(config));
	return models.filter((model) => recommended.has(model.id));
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
	models: BailianModelDefinition[];
}

function groupByCategory(models: readonly BailianModelDefinition[]): CategoryGroup[] {
	return CATEGORY_ORDER.map((category) => ({
		category,
		models: models.filter((model) => classifyCategory(model.id) === category),
	})).filter((group) => group.models.length > 0);
}

async function toggleRecommendedModels(
	ctx: ExtensionCommandContext,
	config: BailianVendorsConfig,
	title: string,
	models: readonly BailianModelDefinition[],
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
	const defaultBaseUrl = safeDefaultBaseUrl(process.env);
	const openAIStreams = openAICompletionsApi();
	let activeCtx: ExtensionContext | undefined;
	let needsVendorRefreshAfterLogin = false;
	let lastSyncedKey = resolveBailianRefreshAuth()?.apiKey ?? "";

	const scheduleVendorRefresh = (notifyMessage?: string): void => {
		if (!activeCtx) return;
		const ctx = activeCtx;
		const timer = setTimeout(() => {
			void ctx.modelRegistry
				.refresh()
				.then(() => {
					if (notifyMessage) ctx.ui.notify(notifyMessage, "info");
				})
				.catch(() => {});
		}, 0);
		timer.unref?.();
	};

	let uiPatchPromptHandled = false;
	const uiPatch = ensureModelListLabelOrder();
	pi.on("session_start", async (_event, ctx) => {
		activeCtx = ctx;
		if (uiPatchPromptHandled) return;
		if (uiPatch.error) {
			uiPatchPromptHandled = true;
			ctx.ui.notify(`pi-bailian-vendors: could not update pi's UI files: ${uiPatch.error}`, "warning");
		} else if (uiPatch.changed) {
			uiPatchPromptHandled = true;
			if (!ctx.hasUI) {
				ctx.ui.notify(
					"pi-bailian-vendors: updated pi's /model list order and /login menu. Restart pi to apply.",
					"warning",
				);
				return;
			}
			const restartNow = await ctx.ui.confirm(
				"Restart Pi to apply UI patch?",
				"pi-bailian-vendors updated Pi's /model list order and /login menu. Exit Pi now so you can run `pi` again to apply it? (Press Esc to keep working; changes apply on next restart.)",
			);
			if (restartNow) {
				ctx.shutdown();
				return;
			}
			ctx.ui.notify(
				"pi-bailian-vendors: UI patch will take effect after you restart pi (until then /login may still list bailian-* entries).",
				"warning",
			);
		}
	});

	const sharedAuth: ProviderAuth = {
		apiKey: {
			name: "Shared from /login bailian (or DASHSCOPE_API_KEY)",
			check: ({ ctx, credential }) => checkBailianAuth(ctx, credential),
			resolve: ({ ctx, credential }) => resolveBailianAuth(ctx, credential),
		},
	};

	// Single interactive login entry that writes auth.json["bailian"] for all 10 vendor groups.
	const primaryAuthProvider: Provider<"openai-completions"> = {
		id: BAILIAN_AUTH_PROVIDER_ID,
		name: BAILIAN_AUTH_PROVIDER_NAME,
		baseUrl: defaultBaseUrl,
		auth: {
			apiKey: {
				name: "DashScope API key (unlocks all 10 vendor groups)",
				login: async (interaction) => {
					const credential = await runBailianLogin(interaction);
					discoveryCache = undefined;
					lastCatalog = [];
					needsVendorRefreshAfterLogin = true;
					return credential;
				},
				check: ({ ctx, credential }) => checkBailianAuth(ctx, credential),
				resolve: ({ ctx, credential }) => resolveBailianAuth(ctx, credential),
			},
		},
		getModels: () => [],
		refreshModels: async (context) => {
			const resolved = resolveBailianRefreshAuth(context.credential);
			const currentKey = resolved?.apiKey ?? "";
			const authChanged = currentKey !== lastSyncedKey;
			if (authChanged) {
				lastSyncedKey = currentKey;
				discoveryCache = undefined;
				lastCatalog = [];
			}
			const notifyAfterLogin = needsVendorRefreshAfterLogin && context.allowNetwork && !context.signal.aborted;
			if (notifyAfterLogin) needsVendorRefreshAfterLogin = false;
			try {
				if (resolved && context.allowNetwork && !context.signal.aborted) {
					const catalog = await discoverModels(resolved.baseUrl, resolved.apiKey, context.signal);
					lastCatalog = catalog;
				}
			} finally {
				if (notifyAfterLogin) {
					scheduleVendorRefresh("pi-bailian-vendors: unlocked all bailian-* vendor groups. Run /model to choose a model.");
				} else if (authChanged) {
					scheduleVendorRefresh();
				}
			}
		},
		stream: (model, context, options) => openAIStreams.stream(model, context, options),
		streamSimple: (model, context, options) => openAIStreams.streamSimple(model, context, options),
	};
	pi.registerProvider(primaryAuthProvider);

	for (const vendor of VENDOR_PROVIDERS) {
		let vendorCatalog = toPiModels(
			vendor.providerId,
			defaultBaseUrl,
			STATIC_FALLBACK_CATALOG.filter((model) => classifyVendor(model.id) === vendor.key),
		);
		const vendorProvider: Provider<"openai-completions"> = {
			id: vendor.providerId,
			name: vendor.name,
			baseUrl: defaultBaseUrl,
			auth: sharedAuth,
			getModels: () => vendorCatalog,
			filterModels: (models) => filterByConfig(models, loadConfig()),
			refreshModels: async (context) => {
				if (context.stored) {
					const restored = context.stored.models.filter(
						(model): model is Model<"openai-completions"> =>
							model.provider === vendor.providerId && (!("type" in model) || model.type === "chat"),
					);
					const applied = await context.publish({
						update: () => {
							vendorCatalog = restored;
						},
					});
					if (!applied) return;
				}
				if (!context.allowNetwork || context.signal.aborted) return;
				const resolved = resolveBailianRefreshAuth(context.credential);
				if (!resolved) return;
				const catalog = await discoverModels(resolved.baseUrl, resolved.apiKey, context.signal);
				if (context.signal.aborted) return;
				lastCatalog = catalog;
				const vendorModels = toPiModels(
					vendor.providerId,
					resolved.baseUrl,
					catalog.filter((model) => classifyVendor(model.id) === vendor.key),
				);
				await context.publish({
					persist: { models: vendorModels, checkedAt: Date.now() },
					update: () => {
						vendorCatalog = vendorModels;
					},
				});
			},
			stream: (model, context, options) => openAIStreams.stream(model, context, options),
			streamSimple: (model, context, options) => openAIStreams.streamSimple(model, context, options),
		};
		pi.registerProvider(vendorProvider);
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
