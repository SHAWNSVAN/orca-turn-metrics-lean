# Turn Metrics (`turn-metrics`)

English | [简体中文](./README.zh-CN.md)

![Turn Metrics plugin preview](./assets/cover.png)

An [Orca](https://onorca.dev) plugin that displays live per-session **token usage, prompt cache hit rate, turn count, TTFT (Time To First Token), and output generation speed (`tok/s`)** directly in Orca's status bar — click to toggle the companion right sidebar panel or an optional **floating popover above the status bar**, complete with **English & Chinese (EN/中文) i18n**, **Light / Dark / Auto themes**, a **365-day activity heatmap**, **Project-level token aggregation**, and **model & agent analytics**.

```text
📊 105.7k tokens • 63% cache │ 4 turns │ TTFT 4.7s │ 187.3 tok/s
```

## Features

- **Per-session independent tracking & all-agent targeted lookup**: Automatically tracks the exact active session as you switch workspaces or parallel sessions sharing the same repository — zero cross-session bleeding, brand-new sessions start cleanly at `0`, and focused or pinned sessions beyond the top-24 recent list are looked up directly across all 7 agents.
- **Clean, denoised session titles**: Automatically strips raw Orca/agent wrapper prefixes (`<USER_REQUEST>`, `[Orca: ...]`, `[Your SOUL.md ...]`, `[Image #1]`), metadata blocks, and pure-symbol delimiter noise (`>>>`, `<<<`, `---`), falling back cleanly to the next real human prompt or workspace name.
- **7 Coding Agents supported out of the box**:
  | Agent | Local Data Source (Read-Only) | Metrics |
  | :--- | :--- | :--- |
  | **Antigravity** | `~/.gemini/antigravity-cli/brain`, Orca `agy-sessions` & `conversations/*.db` | Tokens, Cache %, Turns, TTFT, tok/s |
  | **Claude Code** | `~/.claude/projects/**/*.jsonl` | Tokens, Cache %, Turns, TTFT, tok/s |
  | **Codex** | `~/.codex/sessions` & Orca `codex-runtime-home` | Tokens, Cache %, Turns, TTFT, tok/s |
  | **OpenCode** | `~/.local/share/opencode/opencode.db` | Tokens, Cache %, Turns, TTFT, live tok/s |
  | **Gemini CLI** | `~/.gemini/tmp/*/chats/*.json` | Tokens, Cache %, Turns, tok/s |
  | **pi** | `~/.pi/agent/sessions/**/*.jsonl` | Tokens, Cache %, Turns, tok/s |
  | **Hermes Agent** | `~/.hermes/state.db` (`HERMES_HOME`, profiles & legacy `sessions/`) | Tokens, Cache %, Turns, TTFT, tok/s |
- **Full English & Chinese (i18n) support**: Automatically detects Orca's UI locale (`auto` mode) or switches instantly between **Auto / EN / 中文** via the header language switcher or plugin settings (`language`), synchronizing the status bar, tooltips, sidebar panel, and floating popover in real time.
- **Light / Dark / Auto themes**: Automatically follows Orca's theme and `--orca-*` tokens in both the sidebar and floating popover, with a quick header toggle (`Auto / Light / Dark`) synced with `panelTheme` settings.
- **Sidebar panel & optional floating popover**: Click the status bar item to toggle Orca's official right sidebar panel (default, cross-platform), or enable **Popover mode** (`clickOpenMode: popover`) / run `Turn Metrics: Toggle Floating Popover` to open a compact always-on-top popover right above the status bar (supports blur-to-close `popoverAutoClose`, `Esc`, temporary pin, and customizable `defaultPanelTab`).
- **365-day Usage History, Project Aggregation, Official API Pricing Coverage & Selectable CSV Export**: Filter across `365d / 90d / 30d / 7d` (explicitly scoped to the last 365 days and up to 400 recent sessions per Agent source) to inspect sessions, turns, total & output tokens, active days, current/longest streaks, cache savings, a GitHub-style 365-day heatmap, **Project-level aggregation** (merging multiple worktrees and agents per project), and per-model / per-agent breakdowns. Every turn is aggregated by its real local call date and real model *before* the 30-turn live display cap, while unattributable dateless or session-only residuals are tracked separately so narrow windows are never inflated. Toggle **Est. API Value** vs **Tokens Only** (persisted via `storage:own` across sidebar, popover, and live cache freshness estimates), inspect transparent **official vendor API list rates** and **pricing coverage** (models without published official API rates show `— No official API rate` rather than `$0.00`), and use **Export CSV** to choose **All Sections**, **Overview**, **Daily Breakdown**, **Projects**, or **Models** (including official API unit rate columns) as a 100% reconciled UTF-8 BOM Excel/Sheets-safe CSV (via Orca `files.saveAs` in the sidebar and Blob download in the floating popover).
- **Flexible status bar presets, custom sections, token scopes & agent prefix**: Switch between **Minimal** (`126.8 tok/s`), **Standard** (`12.3k • 92% │ TTFT 1.2s │ 126.8 tok/s`), **Full** (default), or **Custom** (`statusBarPreset` + `statusBarSections`) to toggle any combination of the 6 sections (`tokens`, `cache`, `reasoning`, `turns`, `ttft`, `speed`) right from the Live Session panel. Choose **Session**, **Last Turn**, or **Context** token scopes, and optionally show an agent prefix (`[AGY]`, `[CC]`, `[CDX]`, `[OC]`, `[GEM]`, `[pi]`, `[HRM]`). Tooltips always show the full breakdown even in Minimal mode.
- **Reasoning token ratio & accurate speed/TTFT**: Surfaces logged reasoning tokens and their percentage of total output in the status bar (`Reas xx%` when logged, or `Reas --` when explicitly pinned in Custom mode), Live Session summary (showing a muted "Reasoning tokens not logged" hint when the active agent does not report reasoning separately), per-turn breakdown, and status bar tooltip. Separates Codex first-activity latency from first visible assistant text for accurate TTFT and guards against micro-turn `tok/s` outliers on coarse timestamps.
- **Incremental JSONL parsing & bounded LRU caching**: Appended JSONL session logs (Codex, Claude Code, pi, Hermes) are read incrementally from the last newline byte offset with safe partial-line and truncation fallback, backed by bounded LRU caches across all adapters.
- **Per-turn net context delta & logged-only context window indicator**: Highlights meaningful adjacent-turn context changes right in Recent Turns (`+10k` subtle growth, `+30k` warning bloat spike, `-10k` cool compact drop such as `/compact`) without extra clutter. When an agent's log explicitly reports a model context window limit (e.g. Codex `model_context_window`), renders a clean inline usage bar (`used / limit (%)`) — never guessed from model names.
- **Lightweight collapsible Live Session sections**: Click any header bar in Live Session (Status Bar & Scope, Cache Freshness, Turn Breakdown, Recent Sessions) to collapse or expand it cleanly; collapsed state is persisted via `storage:own` and synced across restarts, sidebar, and floating popover.
- **Cache freshness & cold-start recompute warning (optional toggle + in-panel tuning)**: When returning to an idle conversation, see before sending your next message whether the prompt cache is **Warm**, **Expiring**, or **Likely Expired** with a live 1-second countdown (auto model/provider window: `60m` for DeepSeek, `10m` for Google Gemini, `5m` for Claude / OpenAI / Qwen / GLM / Kimi / Grok / Doubao / MiniMax / Mistral / Nova / Llama, with agent fallback), estimated recompute tokens & Hit vs. Expired API cost comparison, an objective threshold-based `/compact` or new-chat recommendation (default `120k` tokens), a compact `⚠Cold` alert in the status bar & tooltip, and honest post-hoc **Likely miss** badges on affected recent turns (filtering out `/compact` drops, mid-session model switches, and multi-call tool turns). Customize threshold & cache window inline via the `⚙` button on the card or toggle on/off anytime with `Cache Alert: On/Off` / `enableCacheExpiryWarning`.
- **Smooth streaming UI & animated metrics**: Keyed incremental DOM patching (preserving scroll position, hover states, and focus across live updates), `requestAnimationFrame` tabular-numeral tweening, instant skeleton shimmers, live streaming pulse/shimmer cues while turns run, custom thin theme-aware scrollbars with wheel/drag-to-scroll heatmap navigation, and full `prefers-reduced-motion` accessibility support.
- **Zero dependencies & 100% local read-only**: Built strictly on Node.js built-in modules (including `node:sqlite`). Never mutates session databases, makes zero external network requests, and uploads no data.

## Installation

### From Orca Community Plugins
1. Open Orca **Settings → Plugins** (`Ctrl + ,` / `Cmd + ,`)
2. Search for **`Turn Metrics`** (`lciop123.turn-metrics`) and click **Install**

### Or via Orca CLI
```bash
orca plugin install https://github.com/lciop123/orca-turn-metrics.git
```

## Key Settings

| Setting | Options / Default | Description |
| :--- | :--- | :--- |
| `language` | `auto` (default), `en`, `zh` | UI & status bar language (`auto` follows Orca / OS locale) |
| `panelTheme` | `auto` (default), `light`, `dark` | Color theme for sidebar panel and floating popover |
| `clickOpenMode` | `sidebar` (default), `popover` | What opens when clicking the status bar metrics item |
| `defaultPanelTab` | `history` (default), `live` | Default view when opening the panel or popover |
| `tokenScope` | `session` (default), `turn`, `context` | Token & cache percentage scope shown in the status bar |
| `statusBarPreset` | `full` (default), `standard`, `minimal`, `custom` | Status bar display density (`minimal` = speed/tokens only, `standard` = omits turns & reasoning, `full` = all fields, `custom` = uses `statusBarSections`; rich tooltip always shown) |
| `statusBarSections` | `tokens,cache,reasoning,turns,ttft,speed` (default) | Comma-separated sections shown when `statusBarPreset` is `custom` (also toggleable via pills in Live Session) |
| `showAgentPrefix` | `false` (default), `true` | Prefix status bar metrics with short agent tags |
| `popoverAutoClose` | `true` (default), `false` | Automatically close floating popover on focus blur |
| `pollIntervalSec` | `3` (min `2`, max `60`) | Background session polling interval in seconds |
| `enableCacheExpiryWarning` | `true` (default), `false` | Master toggle for cache freshness card, status bar cold alert & turn cache-miss badges (also toggleable via `Cache Alert` pill in Live Session) |
| `cacheTtlMinutes` | `0` (default = Auto), `1`–`1440` | Prompt cache window in minutes (`0` = Auto by model/provider: DeepSeek `60m`, Gemini `10m`, Claude/OpenAI/Qwen/GLM/Kimi/Grok/Doubao/MiniMax/Mistral/Nova/Llama `5m`, with agent fallback; `1`–`1440` = custom; editable inline via `⚙`) |
| `compactRecommendK` | `120` (default = `120k`, `0`–`2000`) | Alert threshold in `k` tokens to suggest `/compact` or a new chat when expiring/expired (`0` disables banner; editable inline via `⚙`) |

## Development & Testing

```bash
npm test
node --check panel/i18n.js
node --check panel/app.js
orca plugin validate .
orca plugin check .
```

## License

[MIT](./LICENSE)
