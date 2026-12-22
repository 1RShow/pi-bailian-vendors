# pi-bailian-vendors

Pi provider extension for Alibaba Cloud Model Studio (Bailian / DashScope) API-key access. It splits the platform's models into **per-vendor providers** so `/model` groups them by maker (`[bailian-qwen]`, `[bailian-kimi]`, ...), tags every model with its **category** (LLM / Multimodal / Vision), and lets you curate and apply a **recommended model list**.

| Provider ID | Vendor | Models |
|---|---|---|
| `bailian-qwen` | Qwen (Alibaba) | `qwen*` LLM, omni (Multimodal), vl (Vision) |
| `bailian-deepseek` | DeepSeek | `deepseek-*` plus `siliconflow/`, `vanchin/` proxies |
| `bailian-glm` | Zhipu GLM | `glm-*`, `ZHIPU/GLM-*` |
| `bailian-kimi` | Kimi (Moonshot) | `kimi-*`, `kimi/kimi-*` |
| `bailian-minimax` | MiniMax | `MiniMax-*`, `MiniMax/MiniMax-*` |
| `bailian-mimo` | Xiaomi MiMo | `xiaomi/mimo-*` |
| `bailian-stepfun` | StepFun | `stepfun/step-*` |
| `bailian-ling` | Ling (Ant Digital) | `antdigital/Ling-*` |
| `bailian-unisound` | UniSound | `unisound/*` |
| `bailian-other` | Other | unrecognized new vendors (fallback group) |

## Install

From npm (recommended):

```bash
pi install npm:pi-bailian-vendors
```

Pin a specific npm version:

```bash
pi install npm:pi-bailian-vendors@0.10.2
```

Update an unpinned npm install:

```bash
pi update npm:pi-bailian-vendors
```

From GitHub:

```bash
pi install git:github.com/1RShow/pi-bailian-vendors
```

Pin a specific release tag:

```bash
pi install git:github.com/1RShow/pi-bailian-vendors@v0.10.2
```

Install for the current project only:

```bash
pi install -l npm:pi-bailian-vendors
```

From a local folder:

```bash
# From the repo root
pi install .
# Or from its parent directory
pi install ./pi-bailian-vendors
```

Add `-l` to install for the current project only (creates `.pi/settings.json` in that project).

## Quick start

Requires Node.js 22.19+ and Pi 1.x (tested on Pi 1.10.0 and 1.11.0).

```bash
pi install npm:pi-bailian-vendors
pi
```

> On first launch (or right after upgrading Pi), the plugin patches Pi's `/model` order and `/login` menu and asks you to exit and restart `pi` once so those UI changes take effect immediately.

Inside Pi, run `/login` → **Sign in with an API key** → **`bailian(All Vendors)`** (or run `/login bailian`), then paste your DashScope API key once. Pi saves it in `~/.pi/agent/auth.json` under `bailian` and unlocks all 10 `bailian-*` vendor groups immediately (no restart needed).

Environment variables still work as a fallback when no `/login bailian` credential is stored (stored `/login` credentials take priority):

```bash
export DASHSCOPE_API_KEY="sk-..."
# Windows PowerShell:
# $env:DASHSCOPE_API_KEY="sk-..."
```

Run `/model` inside Pi: by default it shows the 12 built-in recommended flagships (run `/bailian-models all` to show every discovered model). Every model carries its vendor badge (e.g. `[bailian-qwen]`) and category label (e.g. `LLM`), and you can search by `qwen`, `kimi`, `glm`, `deepseek`, `minimax`, `mimo`, etc. CLI equivalents:

```bash
pi --list-models qwen
pi --model bailian-qwen/qwen4-max
```

To remove the stored credential, run `/logout bailian` inside Pi (or `pi auth logout bailian`).

> Note: When the auto UI patch is enabled (default), `/login` → **Sign in with an API key** hides the 10 `bailian-*` ambient-only entries so only **`bailian(All Vendors)`** appears (other built-in providers are untouched). If `PI_BAILIAN_VENDORS_NO_UI_PATCH=1` is set, those 10 ambient-only entries remain visible and point back to `/login bailian` or `DASHSCOPE_API_KEY`.

The plugin never hardcodes, logs, or prints your API key (credentials saved via `/login` are managed by Pi in `~/.pi/agent/auth.json`).

## Model categories

Each model is classified by product line and shown as `label` in the `/model` list, right after the model name:

- **LLM** — general chat models (e.g. `qwen4-max`, `deepseek-v4-pro`, `glm-5.4`)
- **Multimodal** — omni models (ID contains `omni`; text + image, etc., e.g. `qwen3.8-omni-flash`)
- **Vision** — VL vision-understanding models (ID has a `vl` segment, e.g. `qwen3-vl-plus`)

## Category label position & `/login` menu (auto UI patch)

Pi's built-in `/model` picker renders a model's `label` before its `[provider]` badge, and `/login` → **Sign in with an API key** lists every registered provider with API-key auth. When the plugin loads, it checks pi's installed UI files and patches them so:

- The category label appears after the provider badge:

```text
kimi-k3.1-pro [bailian-kimi] · LLM
```

- `/login` → **Sign in with an API key** shows only the single **`bailian(All Vendors)`** entry instead of all 10 `bailian-*` vendor groups (other built-in providers are untouched)

- Applied automatically once on first load (idempotent, no-op afterwards). In interactive mode Pi prompts once to exit cleanly so you can run `pi` again immediately (or press `Esc` to keep working and apply on the next restart)
- Re-applied automatically after a pi update or reinstall (tracked per pi version in `~/.pi/agent/bailian-vendors-ui-patch.json`)
- Set `PI_BAILIAN_VENDORS_NO_UI_PATCH=1` to opt out of this UI patch

## Recommended models

Run `/bailian-models` inside Pi to open the interactive menu (changes apply immediately, no restart needed):

- **Show recommended only** — show only the models in the recommended list (built-in default when not customized: the flagship of every vendor and category)
- **Customize recommended models** — pick models by **vendor → category (LLM / Multimodal / Vision) → toggle (✓/✗)**; vendor rows show their categories right after the vendor name, e.g. `Bailian · Qwen — LLM 1/66 · Multimodal 1/6 · Vision 1/1`. Includes "Restore built-in defaults". While in "Show recommended only" mode, toggling refreshes the visible list immediately
- **Show all models** — remove the recommended-only filter and show every available model
- **Close**

Shortcut arguments:

```text
/bailian-models recommended   # show recommended models only
/bailian-models all           # show all models
```

Config file `~/.pi/agent/bailian-vendors.json` (normally written by the menu):

```json
{
  "onlyRecommended": true,
  "recommended": ["qwen4-max", "kimi-k3.1-pro", "deepseek-v4-pro"]
}
```

- `onlyRecommended` — whether to show only recommended models (default `true`, show the 12 built-in per-vendor flagships; run `/bailian-models all` to show every model)
- `recommended` — custom recommended model IDs (exact IDs); omitted or empty means use the built-in default list

Built-in default recommended models (flagship per vendor per category):

| Vendor | Category | Default recommended model |
|---|---|---|
| Qwen | LLM | `qwen4-max` |
| Qwen | Multimodal | `qwen3.8-omni-flash` |
| Qwen | Vision | `qwen3-vl-plus` |
| DeepSeek | LLM | `deepseek-v4-pro` |
| Zhipu GLM | LLM | `glm-5.4` |
| Kimi | LLM | `kimi-k3.1-pro` |
| MiniMax | LLM | `MiniMax/MiniMax-M4` |
| Xiaomi MiMo | LLM | `xiaomi/mimo-v2.6-pro-ultraspeed` |
| StepFun | LLM | `stepfun/step-5` |
| Ling (Ant Digital) | LLM | `antdigital/Ling-3.1-flash` |
| UniSound | LLM | `unisound/unisound-u2` |
| Other (Xing) | LLM | `Xing/Xing4.1-Preview` |

## Region and endpoint

API keys are **region-bound**. Region and endpoint are configured via environment variables (the `/login bailian` prompt only asks for the API key). The default is the mainland China endpoint:

```text
https://dashscope.aliyuncs.com/compatible-mode/v1
```

Pick an endpoint with a region alias:

```bash
export DASHSCOPE_REGION=china         # cn / beijing / cn-beijing / mainland
export DASHSCOPE_REGION=singapore     # sg / intl / international / ap-southeast-1
export DASHSCOPE_REGION=us            # usa / virginia / us-east-1
```

For dedicated workspace domains shown in the console, set `DASHSCOPE_BASE_URL` (takes priority over `DASHSCOPE_REGION`):

```bash
export DASHSCOPE_BASE_URL="https://WORKSPACE_ID.cn-beijing.maas.aliyuncs.com"
```

If only a host is given, the plugin appends `/compatible-mode/v1`; URLs that already include a path are kept as-is (trailing slashes removed). Custom URLs must use HTTPS without embedded credentials, query parameters, or fragments. Restart Pi or run `/reload` after changing environment variables.

## Model discovery (data-driven, straight from Bailian `/models`)

The plugin queries `GET {baseUrl}/models` with your API key and applies **exclusion-based filtering** rather than a vendor allowlist:

- Only non-chat models are excluded (image / video / audio / ASR / TTS / embedding / rerank / realtime / OCR, etc.) and distilled/safety variants (`distill`, `guard`, `moderation`, ...)
- Everything else is included (matching the Bailian console's available model count, plus 6 non-realtime omni multimodal models for the Multimodal category) and grouped by vendor; new platform model families and vendors appear automatically, and unrecognized vendors go to `bailian-other`
- By default only the 12 built-in recommended flagships are shown; run `/bailian-models all` (or `/bailian-models` → **Show all models**) to show every discovered model

All vendor groups share one `/models` request (30s cache, independent timeout, per-caller abort handling so concurrent refreshes never cancel each other). Before network refresh each group has a static fallback of recommended models; after refresh the API-returned IDs are authoritative. Opening `/model` triggers a refresh.

Context window, max output and thinking capability use explicit metadata for known models and version-based inference for new ones (e.g. qwen3.5+/4+ max/plus/flash → 1M, kimi k3+ → 1M/131K, deepseek v4+ → 1M/384K, minimax M series → 192K). **Cost fields are fixed at 0** — this plugin does not estimate billing; refer to the Alibaba Cloud console.

> Note: `/models` returns every model visible to the account. Some models (mostly third-party vendors) still need to be activated in the Bailian console (Model Marketplace) before calling; otherwise the API returns `The product is not activated`.

## Override model metadata

If a model's specs change, override it via `~/.pi/agent/models.json` (the provider key is the vendor group ID):

```json
{
  "providers": {
    "bailian-qwen": {
      "modelOverrides": {
        "qwen4-max": {
          "contextWindow": 1000000,
          "maxTokens": 131072
        }
      }
    }
  }
}
```

## Development

```bash
# Try from source in the repo root
pi -e ./extensions/index.ts

# Skip the one-time /model UI patch while testing
PI_BAILIAN_VENDORS_NO_UI_PATCH=1 pi -e ./extensions/index.ts
# Windows PowerShell:
# $env:PI_BAILIAN_VENDORS_NO_UI_PATCH="1"; pi -e ./extensions/index.ts
```

## License

MIT. `extensions/helpers.ts` and the model filtering / metadata inference approach are derived from [pi-alibaba-bailian](https://github.com/WangTingYeYe/pi-alibaba-bailian) (MIT); copyright belongs to its contributors.
