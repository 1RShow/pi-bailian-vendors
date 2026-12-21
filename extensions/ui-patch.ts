import fs from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir } from "./config.ts";

const PATCH_ID = 2;
const PATCH_STATE_NAME = "bailian-vendors-ui-patch.json";
const SKIP_ENV = "PI_BAILIAN_VENDORS_NO_UI_PATCH";

const MODEL_LINE_FROM = "${modelText}${nameText}${labelText} ${providerBadge}${defaultBadge}";
const MODEL_LINE_TO = "${modelText}${nameText} ${providerBadge}${labelText}${defaultBadge}";
const SCOPED_LINE_FROM = "${modelText}${nameText}${labelText}${providerBadge}";
const SCOPED_LINE_TO = "${modelText}${nameText}${providerBadge}${labelText}";
const LOGIN_SRC_FROM = 'if ((!authType || authType === "api_key") && provider.auth.apiKey) {';
const LOGIN_SRC_TO = 'if ((!authType || authType === "api_key") && provider.auth.apiKey && !provider.id.startsWith("bailian-")) {';
const LOGIN_BUNDLE_FROM = '(!authType||authType==="api_key")&&provider.auth.apiKey&&options.push({';
const LOGIN_BUNDLE_TO = '(!authType||authType==="api_key")&&provider.auth.apiKey&&!provider.id.startsWith("bailian-")&&options.push({';

export interface UiPatchResult {
	changed: boolean;
	files: string[];
	error?: string;
}

function findPiPackageDir(): string | undefined {
	const entry = process.argv[1];
	if (!entry) return undefined;
	let dir: string;
	try {
		dir = dirname(fs.realpathSync(entry));
	} catch {
		dir = dirname(entry);
	}
	for (let depth = 0; depth < 8; depth++) {
		const pkgPath = join(dir, "package.json");
		if (fs.existsSync(pkgPath)) {
			try {
				const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { name?: unknown };
				if (pkg.name === "@earendil-works/pi-coding-agent") return dir;
			} catch {
				// ignore malformed package.json
			}
		}
		const parent = dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	return undefined;
}

function patchContent(text: string): { text: string; changed: boolean } {
	let out = text;
	let changed = false;
	if (out.includes(MODEL_LINE_FROM)) {
		out = out.replaceAll(MODEL_LINE_FROM, MODEL_LINE_TO);
		changed = true;
	}
	if (out.includes(SCOPED_LINE_FROM)) {
		out = out.replaceAll(SCOPED_LINE_FROM, SCOPED_LINE_TO);
		changed = true;
	}
	if (out.includes(LOGIN_SRC_FROM)) {
		out = out.replaceAll(LOGIN_SRC_FROM, LOGIN_SRC_TO);
		changed = true;
	}
	if (out.includes(LOGIN_BUNDLE_FROM)) {
		out = out.replaceAll(LOGIN_BUNDLE_FROM, LOGIN_BUNDLE_TO);
		changed = true;
	}
	return { text: out, changed };
}

/**
 * Patch pi's built-in selectors so:
 * 1. The model category label renders after the `[provider]` badge (`id [bailian-x] · LLM`).
 * 2. `/login` -> "Sign in with an API key" shows only the single `bailian(All Vendors)` entry
 *    instead of all 10 `bailian-*` vendor groups.
 * Idempotent: written to pi's installed files and re-applied after pi updates.
 */
export function ensureModelListLabelOrder(): UiPatchResult {
	if (process.env[SKIP_ENV] === "1" || process.env[SKIP_ENV]?.toLowerCase() === "true") {
		return { changed: false, files: [] };
	}
	const piDir = findPiPackageDir();
	if (!piDir) return { changed: false, files: [] };

	let piVersion = "";
	try {
		const pkg = JSON.parse(fs.readFileSync(join(piDir, "package.json"), "utf8")) as { version?: unknown };
		piVersion = typeof pkg.version === "string" ? pkg.version : "";
	} catch {
		return { changed: false, files: [] };
	}

	const statePath = join(getAgentDir(), PATCH_STATE_NAME);
	const isAlreadyPatched = (): boolean => {
		try {
			const state = JSON.parse(fs.readFileSync(statePath, "utf8")) as { patchId?: unknown; piVersion?: unknown };
			if (state.patchId !== PATCH_ID || state.piVersion !== piVersion) return false;
			// Cheap probe: if source files were restored (e.g. pi reinstalled with the same version), rescan.
			const modelProbe = join(piDir, "dist", "modes", "interactive", "components", "model-selector.js");
			if (fs.existsSync(modelProbe) && fs.readFileSync(modelProbe, "utf8").includes(MODEL_LINE_FROM)) return false;
			const loginProbe = join(piDir, "dist", "modes", "interactive", "interactive-mode.js");
			if (fs.existsSync(loginProbe) && fs.readFileSync(loginProbe, "utf8").includes(LOGIN_SRC_FROM)) return false;
			return true;
		} catch {
			return false;
		}
	};
	if (isAlreadyPatched()) return { changed: false, files: [] };

	const targets: string[] = [];
	const componentsDir = join(piDir, "dist", "modes", "interactive", "components");
	for (const name of ["model-selector.js", "scoped-models-selector.js"]) {
		const file = join(componentsDir, name);
		if (fs.existsSync(file)) targets.push(file);
	}
	const interactiveModeFile = join(piDir, "dist", "modes", "interactive", "interactive-mode.js");
	if (fs.existsSync(interactiveModeFile)) targets.push(interactiveModeFile);
	try {
		const chunksDir = join(piDir, "dist", "bundle", "chunks");
		for (const name of fs.readdirSync(chunksDir)) {
			if (name.endsWith(".js")) targets.push(join(chunksDir, name));
		}
	} catch {
		// bundle layout absent; source files alone may still be used
	}

	const changedFiles: string[] = [];
	try {
		for (const file of targets) {
			const original = fs.readFileSync(file, "utf8");
			if (!original.includes("providerBadge") && !original.includes("provider.auth.apiKey")) continue;
			const { text, changed } = patchContent(original);
			if (!changed) continue;
			fs.writeFileSync(file, text, "utf8");
			changedFiles.push(file);
		}
	} catch (error) {
		return {
			changed: changedFiles.length > 0,
			files: changedFiles,
			error: error instanceof Error ? error.message : String(error),
		};
	}

	try {
		fs.mkdirSync(dirname(statePath), { recursive: true });
		fs.writeFileSync(statePath, JSON.stringify({ patchId: PATCH_ID, piVersion, files: changedFiles }, null, 2) + "\n", "utf8");
	} catch {
		// state file is only an optimization; patching still succeeded
	}
	return { changed: changedFiles.length > 0, files: changedFiles };
}
