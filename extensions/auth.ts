import fs from "node:fs";
import { join } from "node:path";
import type {
	ApiKeyCredential,
	AuthCheck,
	AuthContext,
	AuthResult,
	Credential,
	ProviderAuthInteraction,
} from "@earendil-works/pi-ai";
import { getAgentDir } from "./config.ts";
import { DEFAULT_BASE_URL, normalizeBaseUrl, resolveBaseUrl } from "./helpers.ts";

export const BAILIAN_AUTH_PROVIDER_ID = "bailian";
export const BAILIAN_AUTH_PROVIDER_NAME = "bailian(All Vendors)";
export const BAILIAN_AUTH_SOURCE_STORED = "auth.json (bailian)";
export const BAILIAN_AUTH_SOURCE_ENV = "DASHSCOPE_API_KEY";

type EnvMap = Record<string, string>;

function pickBailianEnv(raw: unknown): EnvMap | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const source = raw as Record<string, unknown>;
	const env: EnvMap = {};
	if (typeof source.DASHSCOPE_REGION === "string" && source.DASHSCOPE_REGION.trim()) {
		env.DASHSCOPE_REGION = source.DASHSCOPE_REGION.trim();
	}
	if (typeof source.DASHSCOPE_BASE_URL === "string" && source.DASHSCOPE_BASE_URL.trim()) {
		env.DASHSCOPE_BASE_URL = source.DASHSCOPE_BASE_URL.trim();
	}
	return Object.keys(env).length > 0 ? env : undefined;
}

function asApiKeyCredential(raw: unknown): ApiKeyCredential | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const entry = raw as { type?: unknown; key?: unknown; env?: unknown };
	if (entry.type !== "api_key" || typeof entry.key !== "string") return undefined;
	const key = entry.key.trim();
	if (!key) return undefined;
	const env = pickBailianEnv(entry.env);
	return env ? { type: "api_key", key, env } : { type: "api_key", key };
}

/** Read the shared primary Bailian API-key credential stored by `/login bailian`. */
export function readStoredBailianCredential(): ApiKeyCredential | undefined {
	try {
		const raw = JSON.parse(fs.readFileSync(join(getAgentDir(), "auth.json"), "utf8").replace(/^\uFEFF/, ""));
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
		return asApiKeyCredential((raw as Record<string, unknown>)[BAILIAN_AUTH_PROVIDER_ID]);
	} catch {
		return undefined;
	}
}

export function safeDefaultBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
	try {
		return resolveBaseUrl(env);
	} catch {
		return DEFAULT_BASE_URL;
	}
}

async function resolveBaseUrlWithEnv(
	storedEnv: EnvMap | undefined,
	envGet: (name: string) => Promise<string | undefined>,
): Promise<string> {
	if (storedEnv?.DASHSCOPE_BASE_URL) {
		return normalizeBaseUrl(storedEnv.DASHSCOPE_BASE_URL);
	}
	if (storedEnv?.DASHSCOPE_REGION) {
		return resolveBaseUrl({ DASHSCOPE_REGION: storedEnv.DASHSCOPE_REGION });
	}
	return resolveBaseUrl({
		DASHSCOPE_BASE_URL: await envGet("DASHSCOPE_BASE_URL"),
		DASHSCOPE_REGION: await envGet("DASHSCOPE_REGION"),
	});
}

function resolveBaseUrlSync(storedEnv: EnvMap | undefined): string {
	if (storedEnv?.DASHSCOPE_BASE_URL) {
		return normalizeBaseUrl(storedEnv.DASHSCOPE_BASE_URL);
	}
	if (storedEnv?.DASHSCOPE_REGION) {
		return resolveBaseUrl({ DASHSCOPE_REGION: storedEnv.DASHSCOPE_REGION });
	}
	return resolveBaseUrl(process.env);
}

/** Resolve shared Bailian auth: stored `/login bailian` credential first, then `DASHSCOPE_API_KEY`. */
export async function resolveBailianAuth(
	ctx: AuthContext,
	passedCredential?: ApiKeyCredential,
): Promise<AuthResult | undefined> {
	const stored = asApiKeyCredential(passedCredential) ?? readStoredBailianCredential();
	if (stored?.key) {
		const baseUrl = await resolveBaseUrlWithEnv(stored.env, (name) => ctx.env(name));
		return {
			auth: { apiKey: stored.key, baseUrl },
			...(stored.env ? { env: stored.env } : {}),
			source: BAILIAN_AUTH_SOURCE_STORED,
		};
	}

	const envKey = (await ctx.env("DASHSCOPE_API_KEY"))?.trim();
	if (!envKey) return undefined;

	const envBaseUrl = (await ctx.env("DASHSCOPE_BASE_URL"))?.trim();
	const envRegion = (await ctx.env("DASHSCOPE_REGION"))?.trim();
	const env: EnvMap = {};
	if (envBaseUrl) env.DASHSCOPE_BASE_URL = envBaseUrl;
	if (envRegion) env.DASHSCOPE_REGION = envRegion;

	const baseUrl = await resolveBaseUrlWithEnv(Object.keys(env).length > 0 ? env : undefined, (name) => ctx.env(name));
	return {
		auth: { apiKey: envKey, baseUrl },
		...(Object.keys(env).length > 0 ? { env } : {}),
		source: BAILIAN_AUTH_SOURCE_ENV,
	};
}

/** Side-effect-free availability check for `bailian` and all `bailian-*` vendor groups. */
export async function checkBailianAuth(
	ctx: AuthContext,
	passedCredential?: ApiKeyCredential,
): Promise<AuthCheck | undefined> {
	const stored = asApiKeyCredential(passedCredential) ?? readStoredBailianCredential();
	if (stored?.key) {
		return { type: "api_key", source: BAILIAN_AUTH_SOURCE_STORED };
	}
	const envKey = (await ctx.env("DASHSCOPE_API_KEY"))?.trim();
	if (envKey) {
		return { type: "api_key", source: BAILIAN_AUTH_SOURCE_ENV };
	}
	return undefined;
}

/** Resolve key and endpoint inside `refreshModels()` from context credential, `auth.json`, or env. */
export function resolveBailianRefreshAuth(credential?: Credential): { apiKey: string; baseUrl: string } | undefined {
	const candidate = credential?.type === "api_key" ? asApiKeyCredential(credential) : undefined;
	const stored = candidate ?? readStoredBailianCredential();
	if (stored?.key) {
		return { apiKey: stored.key, baseUrl: resolveBaseUrlSync(stored.env) };
	}
	const envKey = process.env.DASHSCOPE_API_KEY?.trim();
	if (!envKey) return undefined;
	return { apiKey: envKey, baseUrl: resolveBaseUrl(process.env) };
}

/** Interactive `/login bailian` flow: prompt for one API key only (region stays env-configured). */
export async function runBailianLogin(interaction: ProviderAuthInteraction): Promise<ApiKeyCredential> {
	interaction.notify({
		type: "info",
		message: "This API key will be stored in auth.json and shared across all 10 bailian-* vendor groups.",
	});

	const rawKey = await interaction.prompt({
		type: "secret",
		message: "Enter DashScope API key:",
		placeholder: "sk-...",
		signal: interaction.signal,
	});
	const key = rawKey.trim();
	if (!key) {
		throw new Error("DashScope API key cannot be empty");
	}
	return { type: "api_key", key };
}
