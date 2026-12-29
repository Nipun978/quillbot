# Quillbot — Technical Project Documentation & Critical Analysis (`project.md`)

**Version:** 3.1.0 (aligned across `package.json`, `web/package.json`, and Electron packaging)  
**Date of Analysis:** December 2026  
**Runtime Target:** Node.js `>=20.0.0` (ESM) | Platform: Windows, Linux, macOS  
**Core Technologies:** Groq SDK (`openai/gpt-oss-120b`, `openai/gpt-oss-20b`), Express + WebSocket (`ws`), React 18 + TypeScript + Tailwind CSS + CodeMirror 6, LanceDB, Apache Arrow, Ollama (`embeddinggemma`), ONNX / HuggingFace Transformers (`ms-marco-MiniLM-L-6-v2`), Inquirer Prompts, Chokidar

---

## 1. Executive Summary & Core Value Propositions

**Quillbot** is a dual-interface AI novel-writing workspace offering both an interactive turn-based **Command-Line Interface (CLI)** and a local **3-Pane Web IDE** (`quillbot ui`). Built specifically for novelists and long-form fiction authors, Quillbot treats fiction writing as an iterative, structured, canon-bound discipline rather than unconstrained single-shot generation.

The system pairs fast cloud inference via **Groq** with a 100% local **Hybrid RAG** (Retrieval-Augmented Generation) pipeline and a **Dual-Scope Author Taste Learning** engine. Authors retain full local ownership of every manuscript file, Story Bible entry, vector index, backup, and learned style profile with zero external vector database dependencies.

### Core Value Propositions

1. **Dual-Interface Architecture (`UiAdapter` Contract):**  
   Identical core workflows (`/init`, `/bible`, `/plan`, `/write`, `/export`, `/chat`) run seamlessly in either the terminal REPL ([`src/ui/uiAdapter.js`](file:///f:/quillbot/src/ui/uiAdapter.js)) or the React/CodeMirror 3-Pane Web IDE over HTTP + WebSocket ([`src/server/webUiAdapter.js`](file:///f:/quillbot/src/server/webUiAdapter.js)).
2. **Story Bible as Absolute Baseline Canon (Tier 1) + 4-Tier Truth Hierarchy:**  
   User-authored Markdown/text files in `story-bible/` (including nested subdirectories and Paid-tier `story-bible/references/`) govern characters, locations, world rules, and overarching timelines, while established chapters and `.condensed/` progress take precedence over earlier lore.
3. **Local Hybrid RAG with Cross-Encoder Reranking & Self-Healing Storage:**  
   Combines local Ollama embeddings (`embeddinggemma`, with dynamic dimension probing) and LanceDB BM25 full-text search via Reciprocal Rank Fusion (RRF, $k=60$), reranked on CPU by a local ONNX cross-encoder (`Xenova/ms-marco-MiniLM-L-6-v2`). Corrupted LanceDB manifests are automatically quarantined/repaired and re-indexed.
4. **Permanent Zero-Invention Engine (Deterministic Planning & Plan-Bound Execution):**  
   Both planning and writing lock out speculative plot invention. Chapter planning runs in deterministic `balanced` mode (`temperaturePlan: 0.1`), translating the author's exact outline and notes into sequential numbered steps with explicit dialogue tags, while prose execution runs at `temperatureWrite: 0.3` strictly bound to the approved beat blueprint.
5. **Dual-Scope Author Taste & Creative Intent Learning (Tier 4):**  
   [`src/config/tasteManager.js`](file:///f:/quillbot/src/config/tasteManager.js) learns from substantial `chapter.md` IDE edits, review `[E]dit` diffs, and `[R]etry` revision feedback into `.quillbot/author-taste.md`, maintaining isolated `## Writing Taste` and `## Planning Taste` scopes plus the last 3 exact categorized `Before -> After` edit pairs (`Dialogue`, `Imagery`, `Prose`, `Pacing`, `Action`, `Structure`, `Other`).
6. **Obsidian-Style 3-Pane Web IDE:**  
   Features a Novel Explorer with live RAG status dots, a CodeMirror 6 center editor supporting **Source**, **Inline** (Obsidian-style live preview + formatting toolbar + Focus Mode), **Preview**, **Split**, and **Diff/Merge** views, Beat Jump Pills (`BeatBar`), 8 built-in Dark/Light themes, Quick Open (`Ctrl+P`), and an interactive Agent Chat Sidebar with `@file` mentions, `/` slash autocomplete, Continuity Critic checklists, and live quota tracking.
7. **Beat-by-Beat Prose Engine, Continuity Critic & Windows TTY Protection:**  
   Chapters are drafted one beat at a time through `[A]ccept`, `[R]etry`, `[E]dit`, `[F]ix`, and `[P]ause` gates, audited by a small-model Continuity Critic with inverted-hallucination filtering, and protected on Windows terminals via `ttyManager.js` and 2-stage `Esc` navigation (`navPrompt.js`).

---

## 2. System Architecture & End-to-End Data Flow

```mermaid
flowchart TD
    subgraph Interfaces ["Dual Presentation Layer"]
        CLI["Terminal REPL (src/ui/repl.js, ttyManager.js, navPrompt.js)"]
        WebIDE["3-Pane Web IDE (web/src/: Explorer, CodeMirror 6, ChatSidebar)"]
        CliAdapter["CLI UiAdapter (src/ui/uiAdapter.js)"]
        WebAdapter["WebUiAdapter over WS (src/server/webUiAdapter.js)"]
        ExpressSrv["Express + WS Local Server (src/server/server.js, index.js)"]
    end

    subgraph Workflows ["Shared Workflow Orchestration (src/workflows/)"]
        InitWf["/init Story Bible Seed & References (initProject.js)"]
        BibleWf["/bible Lore Explorer & Appender (chatBible.js)"]
        PlanWf["/plan Chapter & Beat Blueprints (planChapter.js)"]
        WriteWf["/write Beat Engine, Anchors & Critic (writeChapter.js)"]
        ExportWf["/export Manuscript Compiler (exportManuscript.js)"]
        ConvWf["/new, /load, /archive Sessions (conversationMgr.js)"]
    end

    subgraph Parsers ["Parsing & Memory Subsystems"]
        PlanParser["Tolerant Plan & Beat Parser (src/parsers/planParser.js)"]
        ConfigMgr["Config & Style Enhancer (src/config/configManager.js)"]
        TasteMgr["Dual-Scope Author Taste Engine (src/config/tasteManager.js)"]
        CondensedMgr["3-Facet Condensed Horizon (src/config/condensedManager.js)"]
        StateBackup["State, Locks & Backups (stateManager.js, backupManager.js, logger.js)"]
    end

    subgraph LLM ["Cloud Inference & Quota Control (src/llm/)"]
        GroqClient["GroqClient + JSON Recovery + Retry (groqClient.js)"]
        QuotaMgr["Header Prober & Quota Tracker (quotaManager.js)"]
        Prompts["XML Truth Hierarchy & Directives (prompts.js)"]
    end

    subgraph RAG ["Local Hybrid RAG Pipeline (src/rag/)"]
        OllamaMgr["Ollama Supervisor (ollamaManager.js)"]
        Embedder["Dynamic-Dim Embedder (embedder.js)"]
        Chunker["4-Tier Header Chunker (chunker.js)"]
        LanceDB["LanceDB Vector + BM25 + Self-Heal (vectorStore.js)"]
        Reranker["ONNX Cross-Encoder MiniLM-L-6-v2 (reranker.js)"]
        Watcher["Chokidar Watcher & SHA-256 Sync (fileSync.js)"]
    end

    CLI --> CliAdapter --> Workflows
    WebIDE <-->|REST + WebSocket| ExpressSrv
    ExpressSrv --> WebAdapter --> Workflows
    Workflows --> Parsers
    Workflows --> LLM
    Workflows --> RAG
    ExpressSrv -->|20s Debounced IDE Save| TasteMgr
    LLM --> GroqClient --> QuotaMgr
    GroqClient --> Prompts
    RAG --> LanceDB
    RAG --> OllamaMgr
    RAG --> Embedder
    RAG --> Reranker
    RAG --> Watcher
```

---

## 3. Codebase Anatomy

### 3.1 Repository Structure & Module Inventory

```text
quillbot/
├── bin/
│   └── quillbot.js                  # (68 lines) CLI entrypoint: REPL default, `ui` / `--web` subcommand
├── src/
│   ├── index.js                     # (136 lines) CLI bootstrap: config wizard, Ollama check, sync, watcher, REPL
│   ├── config/
│   │   ├── backupManager.js         # (37 lines) Timestamped pre-write/delete backups in .quillbot/backups/
│   │   ├── condensedManager.js      # (791 lines) 3-facet .condensed/ chapter & story-so-far rolling memory
│   │   ├── configManager.js         # (757 lines) Config schema, invariant temps, AI style guide, onboarding
│   │   ├── logger.js                # (105 lines) Audit logger to logs/conversations.log
│   │   ├── stateManager.js          # (145 lines) state.json persistence with async file-state mutex
│   │   └── tasteManager.js          # (663 lines) Dual-scope Author Taste learning, exact diffs & Tier 4 RAG
│   ├── llm/
│   │   ├── groqClient.js            # (671 lines) Streaming/JSON completions, 429 backoff, json_validate_failed recovery
│   │   ├── prompts.js               # (747 lines) XML Hierarchy of Truth, zero-invention prompts, critic & taste
│   │   └── quotaManager.js          # (399 lines) Groq header probing, Free/Paid detection, dailyRemainingPct
│   ├── parsers/
│   │   └── planParser.js            # (290 lines) Tolerant beat/chapter parser, Original Notes upserters, dialogue tags
│   ├── rag/
│   │   ├── chunker.js               # (314 lines) Header-aware chunker (Tiers 1–4) & context prefixing
│   │   ├── embedder.js              # (144 lines) Ollama /api/embed client with dynamic dimension probing
│   │   ├── fileSync.js              # (394 lines) SHA-256 incremental sync, Free-Tier filter, chokidar watcher
│   │   ├── ollamaManager.js         # (169 lines) Probe, auto-start, and auto-pull supervisor for Ollama
│   │   ├── reranker.js              # (128 lines) Local ONNX cross-encoder (Xenova/ms-marco-MiniLM-L-6-v2)
│   │   └── vectorStore.js           # (423 lines) LanceDB vector + BM25 FTS, RRF fusion, corruption self-healing
│   ├── server/
│   │   ├── devRunner.js             # (35 lines) Concurrent API server + Vite HMR launcher (`npm run ui:dev`)
│   │   ├── index.js                 # (202 lines) Web IDE bootstrapper: services, async Ollama, RAG & UI watchers
│   │   ├── server.js                # (812 lines) Loopback-secured Express REST API + WebSocket server + taste debounce
│   │   ├── webUiAdapter.js          # (470 lines) WebSocket UiAdapter (prompts, reviews, edits, cooldowns, streams)
│   │   └── workspaceService.js      # (481 lines) Path-safe workspace tree, chapter scaffolding, backups, uploads
│   ├── ui/
│   │   ├── navPrompt.js             # (353 lines) 2-stage Esc navigation prompts (`navInput`, `navSelect`)
│   │   ├── renderer.js              # (154 lines) Chalk/marked terminal formatting, banners, quota dashboard
│   │   ├── repl.js                  # (562 lines) Turn-based CLI REPL with `/` dropdown menu & arg prompts
│   │   ├── reviewPrompt.js          # (448 lines) Single-keystroke review gate [A/R/E/F/P] & external editor spawn
│   │   ├── ttyManager.js            # (155 lines) Windows stdin raw-mode & pause protection
│   │   └── uiAdapter.js             # (168 lines) Unified UiAdapter interface & CLI adapter implementation
│   └── workflows/
│       ├── chatBible.js             # (1,227 lines) /bible CRUD/query & /chat general workspace Hybrid RAG
│       ├── conversationMgr.js       # (338 lines) Sliding-window turns, rolling summary, session archive/restore
│       ├── exportManuscript.js      # (318 lines) /export clean compiler (.md/.txt, ranges, * * * scene breaks)
│       ├── initProject.js           # (661 lines) /init clarifying Qs, 4 Story Bible files & reference ingestion
│       ├── planChapter.js           # (1,870 lines) /plan full-chapter, single-beat, add-beat & clarify flows
│       └── writeChapter.js          # (1,734 lines) /write beat engine, continuity window, critic & chapter edits
├── web/                             # React + TypeScript + Tailwind + CodeMirror 6 Web IDE
│   ├── index.html
│   ├── package.json                 # `quillbot-ide-web` dependencies & Vite scripts
│   ├── tailwind.config.js
│   ├── tsconfig.json
│   ├── vite.config.ts               # Proxies `/api` and `/ws` to backend (`QUILLBOT_API_PORT`, default 4173)
│   └── src/
│       ├── App.tsx                  # (1,127 lines) 3-pane workspace shell, WS state machine, tabs, shortcuts
│       ├── index.css                # 8 theme CSS variables & Obsidian-style live preview styling
│       ├── main.tsx
│       ├── hooks/useIdeClient.ts    # REST + auto-reconnecting WebSocket client
│       ├── types/ide.ts             # (337 lines) Theme metadata & IDE state/event TypeScript interfaces
│       └── components/
│           ├── chat/
│           │   ├── ChatSidebar.tsx  # (800 lines) Slash menu, @mentions, context chips, sessions, quota bar
│           │   ├── PromptCard.tsx   # Interactive inline text/select/reference upload prompts
│           │   └── ReviewCard.tsx   # (354 lines) Review gates, Critic checklist & selective issue fixes
│           ├── editor/
│           │   ├── BeatBar.tsx      # Beat jump pills with active highlight & word counts
│           │   ├── CodeMirrorEditor.tsx
│           │   ├── DiffMergeView.tsx # Side-by-side CodeMirror merge view for review edits & disk conflicts
│           │   ├── EditorPane.tsx   # (475 lines) Multi-tab bar, Source/Inline/Preview/Split/Diff modes
│           │   ├── MarkdownToolbar.tsx # Obsidian-style formatting toolbar + Focus Mode toggle
│           │   └── obsidianLivePreview.ts # CodeMirror ViewPlugin hiding syntax off active cursor line
│           ├── layout/
│           │   ├── TopBar.tsx       # Quick Open (Ctrl+P), 8-theme picker, Export, Settings, panel toggles
│           │   └── StatusBar.tsx    # Live WS status, LanceDB chunk sync button, Free/Paid quota popover
│           ├── modals/
│           │   ├── ExportModal.tsx  # Scope (all/single/range), .md/.txt, scene breaks, download
│           │   ├── OnboardingModal.tsx # Guided Web IDE setup & API key probe
│           │   ├── QuickOpenModal.tsx  # Fuzzy file finder (`Ctrl+P`)
│           │   └── SettingsModal.tsx   # Key test, AI style re-enhancement, models, critic & taste toggles
│           └── sidebar/
│               └── FileExplorer.tsx # Novel Explorer (Manuscript, Story Bible, Condensed, Directives, Exports)
├── test/                            # 27 test files covering 189 test cases
├── package.json                     # Dependencies & npm scripts (`start`, `ui`, `ui:install`, `ui:build`, `ui:dev`, `setup`, `test`)
├── README.md                        # User guide, screenshots, use cases & 20s marketing video
└── project.md                       # This technical architecture & critical analysis document
```

---

## 4. User Novel Workspace Layout

```text
<user-novel-workspace>/
├── .quillbot/
│   ├── config.json             # API key, tier, models, Ollama URL/dim, RAG params, critic & taste toggles
│   ├── instructions.md         # Reconciled POV/tense + Author Preferences + AI-Enhanced Style (<100 words)
│   ├── author-taste.md         # [Tier 4] Dual-scope (Writing Taste / Planning Taste) profile & edit log
│   ├── state.json              # SHA-256 fileHashes, activeChapter, activeBeat, activeConversationId, dailyUsage
│   ├── backups/                # Timestamped pre-write & pre-delete safety backups
│   └── index/                  # Local LanceDB tables (quillbot_chunks.lance)
├── story-bible/                # [Tier 1 Canon]
│   ├── characters.md
│   ├── world-and-lore.md
│   ├── locations.md
│   ├── plot-overview.md
│   └── references/             # External reference notes (Paid / Developer tier only)
├── .condensed/                 # [Tier 2 Progress]
│   ├── story-so-far.md
│   └── chapters/
│       └── chapter-XX/
│           ├── plan.md         # 3-facet condensed beat plans
│           └── prose.md        # 3-facet condensed beat prose outcomes
├── project/                    # [Tier 2 Canon]
│   └── chapter-XX/
│       ├── plan.md             # Chapter header, Author's Original Notes, Beats & dialogue tags
│       ├── chapter.md          # Prose separated by `<!-- BEAT N -->` markers
│       └── summary.md          # Canonical chapter summary generated on completion
├── conversations/              # [Tier 3 Canon]
│   ├── current.json            # Active rolling session (8-turn sliding window + rollingSummary)
│   └── archive/                # Archived sessions (session-*.json + .md indexed in RAG)
├── exports/                    # Clean compiled manuscripts (.md / .txt)
└── logs/
    └── conversations.log       # Structured LLM request/response/token audit log
```

---

## 5. Deep-Dive: Core Subsystems & Technical Innovations

### 5.1 Local Hybrid RAG Pipeline (`src/rag/`)

```mermaid
sequenceDiagram
    autonumber
    participant Wf as Workflow / Chat
    participant Emb as Ollama (dynamic dim)
    participant DB as LanceDB (Vector + BM25)
    participant RR as ONNX Cross-Encoder
    participant LLM as Groq Inference

    Wf->>Emb: embedQuery(improvisedQuery)
    Emb-->>Wf: Float32Array[N]
    par Vector Search
        Wf->>DB: vectorSearch(vec).limit(15)
        DB-->>Wf: Vector Hits
    and BM25 FTS Search
        Wf->>DB: search(cleanQuery, "fts").limit(15)
        DB-->>Wf: Lexical Hits
    end
    Wf->>Wf: RRF (k=60) × Tier Multiplier
    Wf->>RR: rerank(queryText, top20, topK=5)
    RR-->>Wf: Reranked Chunks (+ Additive Tier Tie-Breaker)
    Wf->>LLM: Stream with Tiered XML Context
```

- **4-Tier Authority Model (`chunker.js`):**
  - **Tier 1 (`story-bible/`, `story-bible/references/`):** Baseline world canon (`w = 1.08`). On the `free` tier, `isIntendedFreeTierFile()` restricts `story-bible/` indexing to the 4 core canonical files (`plot-overview`, `characters`, `locations`, `world-and-lore`) and omits `references/` or custom subfolders.
  - **Tier 2 (`project/chapter-XX/`, `.condensed/`):** Established manuscript chapters, plans, summaries, and condensed progress (`w = 1.05`).
  - **Tier 3 (`conversations/archive/`):** Exploratory archived brainstorming sessions (`w = 0.95`).
  - **Tier 4 (`.quillbot/author-taste.md`):** Dedicated learned craft profile & edit lessons log, queried separately via `retrieveAuthorTasteContext()` with `sourceTypes: ['author-taste']` and `authorityTiers: [4]` and filtered strictly to either `Writing Taste` or `Planning Taste`.
- **Dynamic Dimension Probing & Self-Healing:** `OllamaEmbedder.checkConnection()` executes a live `/api/embed` health check and updates `ollama.embeddingDimensions` if the configured model (e.g., `embeddinggemma`, `nomic-embed-text`, `mxbai-embed-large`) emits a different vector width. `VectorStore._isCorruptError()` detects schema/dimension mismatches or manifest corruption (`magic number does not match`, `lanceerror(io)`), closes handles, removes or renames the broken index directory, clears `fileHashes` in `state.json`, and forces a clean rebuild.

### 5.2 Hierarchy of Truth, Zero-Invention Engine & Precedence (`prompts.js`, `configManager.js`)

Quillbot enforces strict precedence inside `<hierarchy_of_truth_rules>`:
1. **Source Truth Precedence:** Past Chapters & Progress (Tier 2) > Story Bible Canon (Tier 1) > Past Conversations (Tier 3).
2. **Instruction Precedence:** Author's Original Notes & Instructions (`## Author's Original Notes` / `**Author's Original Notes:**`) > Learned Author Taste Profile & Edit Lessons > Beat-Specific Instructions > Chapter-Level Instructions > Global Style.

Unlike earlier 2.0.x builds that exposed 5 planning creativity temperatures (`0.1`–`0.9`), the current engine permanently locks `planningCreativity` to **`balanced` (`0.1`)** and `creativity` to **`off`**, enforcing invariant temperatures (`temperaturePlan: 0.1`, `temperatureWrite: 0.3`, `temperatureSummaries: 0.1`). Reasoning effort defaults to `medium` (with `high` unlocked for Paid/Developer tiers, while clarifying-question workflows `INIT_QUESTIONS` and `PLAN_BEAT_QUESTIONS` use `high` reasoning).

### 5.3 Dual-Scope Author Taste & Creative Intent Learning (`tasteManager.js`)

Quillbot learns how the author writes and plans without mixing prose taste into planning or polluting prompts with raw file dumps:
- **Triggers:**
  - **Web IDE Saves (`PUT /api/file`):** Debounced (`20s` default) strictly on `project/chapter-\d+/chapter\.(md|txt)$` saves — never triggered by `plan.md` or `story-bible/` edits — gated by `>= 12` changed words (`countChangedWords`).
  - **Review Gates (`[E]dit` & `[R]etry`):** Captures writing taste from beat prose edits/retries (`scope: 'writing'`) and planning taste from beat plan edits/retries (`scope: 'planning'`, `>= 8` changed words or explicit feedback).
- **Structured Output (`LEARN_AUTHOR_TASTE`):** Uses the small model (`openai/gpt-oss-20b`, temp `0.1`) to extract `intent`, `tasteLesson`, an updated `####` profile markdown block (capped at 240 words), and up to 3 categorized verbatim diff pairs (`Dialogue`, `Imagery`, `Prose`, `Pacing`, `Action`, `Structure`, `Other`) when an actual text diff exists.
- **Scoped Retrieval (`retrieveAuthorTasteContext`):** Injects `<learned_author_taste>` containing the scope-isolated profile, the **last 3 diff-backed exact changes** (for `writing` scope only, word-capped at 180 words), and deduplicated scope-filtered RAG chunks from older edit lessons.

### 5.4 Tolerant Plan Parsing & Inline Dialogue Architecture (`src/parsers/planParser.js`)

Extracted out of `writeChapter.js`, `planParser.js` handles:
- Header & Original Notes parsing/upserting (`parseChapterPlanHeader`, `upsertChapterOriginalNotes`, `upsertBeatOriginalNotes`) while stripping `<!-- planning-creativity: ... -->` metadata comments.
- Tolerant beat matching (`/^#{2,3}\s*Beat\s+(\d+)(?:\s*[:\-–—]\s*(.*))?$/gim`) that isolates `## Author Clarifications` postscripts.
- Unicode-aware inline dialogue tag extraction supporting both `[Speaker to Listener (cue)]: "Line"` and `Speaker to Listener (cue): "Line"`, plus curly quotes and numbered steps.
- `<!-- BEAT N -->` manuscript parsing and ordered serialization (`parseChapterBeats`, `serializeChapterBeats`, `updateBeatInPlan`).

### 5.5 Local 3-Pane Web IDE & Security Architecture (`src/server/`, `web/`)

- **Loopback-Only Enforcement:** `server.js` binds to `127.0.0.1` (default port `4173`, auto-falling back to an ephemeral port if occupied) and rejects non-loopback `Host` or `Origin` headers on both `/api/*` HTTP routes and `/ws` WebSocket upgrades with HTTP `403` / WS `1008`.
- **Path Safety & Backups:** `workspaceService.js` (`resolveSafeWorkspacePath`) blocks `.git`, `node_modules`, `.quillbot/index`, `.quillbot/.corrupted_index*`, direct writes to `.quillbot/config.json` and `state.json`, and any `..` traversal. Every file save (`PUT /api/file`) and deletion (`DELETE /api/file`) creates a timestamped backup in `.quillbot/backups/`.
- **WebSocket Reconnect Sync:** On client connect, `server.js` emits `workflow:sync` and replays `adapter.getPendingSnapshot()` so active prompts, review cards, or document-edit tabs survive browser refreshes.
- **Rich Editor & 8 Themes:** CodeMirror 6 supports Source, Obsidian-style **Inline** live preview (`obsidianLivePreview.ts` hides `#`, `**`, `*`, `~~`, `==`, `<u>`, `` ` ``, `[ ]`/`[x]` checkboxes, and renders `<!-- BEAT N -->` pills when the cursor is off the line), Preview, Split, and `DiffMergeView` (`@codemirror/merge`) across 4 dark (`Vesper Dark`, `GitHub Dark`, `Obsidian Dark`, `Nord Night`) and 4 light (`Daylight`, `Warm Paper`, `GitHub Light`, `Notion Light`) themes.

### 5.6 Continuity Critic, Quota Management & Windows TTY Protection

- **Continuity Critic & JSON Recovery:** Audits every beat before review against a 4-point checklist (`Plan Followed`, `Author Vision`, `Instructions`, `Grammar & Spelling`) with inverted-hallucination filtering and targeted `[F]ix` index selection. `GroqClient.jsonCompletion()` automatically recovers from Groq `400 json_validate_failed` errors by salvaging fenced JSON from `failed_generation` or retrying without `response_format` at `maxTokens >= 4096`.
- **Quota & Cooldowns:** `QuotaManager` probes `x-ratelimit-*` headers, distinguishes Free vs Developer/Paid tiers, computes a single `dailyRemainingPct` across models (highlighting the bottleneck TPD/RPD metric in the UI bar), enforces Free-tier generation cooldowns (skippable with `Space` on Paid tier), and executes live countdown retries on HTTP `429`.
- **Windows Console Protection:** `ttyManager.js` intercepts `process.stdin.pause` and `setRawMode(false)` between Inquirer prompts while cleanly suspending protection during external editor spawns (`$EDITOR` / Notepad).

---

## 6. Complete Command, API & Shortcut Reference

### 6.1 Slash Commands (CLI REPL & Web IDE Chat)

| Command | Arguments / Usage | Description |
| :--- | :--- | :--- |
| **`/init`** | `/init [synopsis]` | Generates `plot-overview.md`, `characters.md`, `locations.md`, `world-and-lore.md` with clarifying Q&A and Paid-tier reference ingestion. |
| **`/bible`** | `/bible [query \| save \| create \| edit \| list]` | Interactive Story Bible manager or direct Tier 1 lore query with citations. |
| **`/plan`** | `/plan [ch] [beat \| add] [guidance]` | Plans full chapters, edits a single beat, or appends a new beat in deterministic balanced (`0.1`) mode. |
| **`/write`** | `/write [ch] [beat] [notes]` | Drafts or edits beats with 350-word tail + 150-word downstream anchors, Continuity Critic, and `[A/R/E/F/P]` gate. |
| **`/export`** | `/export [ch \| range \| all] [txt] [--scene-breaks]` | Compiles clean `.md` or `.txt` manuscripts to `exports/` without beat markers. |
| **`/sync`** | `/sync` | Incremental SHA-256 diff sync to LanceDB + BM25 index rebuild. |
| **`/status`** | `/status` | Project title, active chapter/beat, tracked files, LanceDB chunks, and quota usage. |
| **`/config`** | `/config` | CLI onboarding/settings wizard or opens Web IDE Settings modal. |
| **`/new` / `/load` / `/archive`** | `/new`, `/load`, `/archive` | Session lifecycle management (`conversations/current.json` & `conversations/archive/`). |
| **`/help` / `/exit`** | `/help`, `/exit` | Command reference; `/exit` cleanly shuts down watchers and LanceDB in CLI. |

### 6.2 Web IDE Keyboard Shortcuts

- `Ctrl/Cmd + P`: Quick Open fuzzy file modal
- `Ctrl/Cmd + S`: Save active editor tab (creates backup, triggers RAG sync & debounced `chapter.md` taste learning)
- `Ctrl/Cmd + B`: Toggle left Novel Explorer sidebar
- `Ctrl/Cmd + J`: Toggle right Quillbot Agent sidebar
- `Space` (outside text inputs, Paid tier): Skip active cooldown timer

---

## 7. Verification & Test Suite Matrix

The repository contains **27 test files** with **189 test cases** executed via the Node.js native test runner (`node --test --test-concurrency=1 test/`):

| Test Suite | Tests | Scope Verified |
| :--- | :---: | :--- |
| `test/config.test.js` | 2 | Config defaults, state persistence, audit logging |
| `test/features.test.js` | 11 | Archiving, backups, non-destructive beats, hotkey selection |
| `test/rag.test.js` | 5 | Chunker metadata, LanceDB FTS, ONNX reranker, SHA-256 sync |
| `test/server.test.js` | 1 | Express/WS loopback security, workspace REST API, path traversal blocks |
| `test/webUiAdapter.test.js` | 3 | WebSocket prompt/review/edit promises, cooldown skip, pending snapshot replay |
| `test/workflows.test.js` | 4 | Beat parsing, continuity windowing, XML hierarchy, slash completion |
| `test/v2features.test.js` – `test/v9integration.test.js` | 62 | Anchors, critic, Ollama supervisor, quota probing, 429 retry, condensed flow, KV-prefix, query routing, live HTTP/DB integration |
| `test/v10contextIsolation.test.js` – `test/v19escNavigation.test.js` | 71 | Anti-hallucination, dialogue tags, anti-bracket rule, issue index selector, dramatization, 3-facet condensed separation, editor/prompt options, 2-stage Esc navigation |
| `test/v20condensedAndCreativity.test.js` | 7 | Updated condensed chapter-so-far flow & planning constraints |
| `test/v21auditFixes.test.js` | 10 | Audit fixes across server, workflows, and parser stability |
| `test/v22coreRefinements.test.js` | 9 | Balanced `0.1` lock, Author Original Notes isolation, dual-scope Taste Learning (`Writing` vs `Planning`), last-3 exact changes, `json_validate_failed` recovery, unified daily quota `%` |

---

## 8. Critical Technical Analysis & Architectural Assessment

### 8.1 Completed in v3.1.0 (Author-Centric HITL, Butterfly Engine & Modular Workflows)
- **Modular Workflow Decomposition:** `planChapter.js`, `writeChapter.js`, and `chatBible.js` now serve as thin public re-export facades over focused submodules under `src/workflows/{plan,write,bible}/` (`context.js`, `critic.js`, `steps.js`, `workflow.js`).
- **Autonomous Agent & Desktop Shell Documented:** Added `src/workflows/autonomousAgent.js` (conversation-aware intent routing, confidence gate `< 0.7`, visible router-failure recovery, interactive Pre-Flight Contract on natural-language mutating intents), `src/workflows/inlineAssist.js` (TPM-aware Free-tier NDJSON countdown streaming with cancel support), `electron/` (`main.cjs`, `preload.cjs`), and `src/desktop/` (`desktopHost.js`, `libraryManager.js`, `dependencyManager.js`).
- **Plan Critic & On-Demand Critic:** Deterministic 0-token checks (verbatim `Author's Original Notes` quotes, `Speaker to Listener (cue): "..."` format, unknown capitalized character detection) plus optional 20B speaker-alignment/invention audit (`enablePlanCritic`). On-demand `POST /api/editor/critic` runs both Plan and Continuity Critics directly from the Web IDE editor toolbar.
- **Butterfly Engine (`src/workflows/butterflyEngine.js`):** Batched outward-ripple continuity auditor over `.condensed/chapters/chapter-XX/chapter-so-far.md` and `.condensed/story-so-far.md` (Waves 1–3, skipping zero-overlap distant chapters deterministically). Offers interactive per-issue `Fix with AI` / `Jump & Edit Manually` / `Ignore` plus `Review Later` saving Markdown reports to `.quillbot/reports/` and chat.
- **Adjustable Part-by-Part Drafting Granularity:** `/write` supports `Full Beat`, `Step-by-Step` (1–2 `outlineSteps` segments per review), and `Skeleton First` (lean blocking + dialogue anchors → author review/edit → prose dramatization), with remembered default (`defaultWriteGranularity`).
- **Bidirectional Taste Learning & Transparency:** Manual saves (`Ctrl+S`) on `chapter.md` and `plan.md` (≥ 8 changed words) show a non-blocking toast (`Save Lesson / Dismiss`); autosaves run 20s-debounced autonomous learning silently. Every recorded lesson (including Inline Assist approvals) exposes `Review & Edit` and `Undo` backed by `.quillbot/.taste-undo.json`.
- **P0 Correctness & Symmetry Fixes:** `planChapter.js` respects explicit `Finish`/`Esc` stops (`autoStartWrite` never overrides); Story Bible create/edit locked to `temperature: 0.1`; `tier2` excerpts shared symmetrically between beat writer and critic (and full-chapter edits); scoped RAG re-runs on `[R]etry`/`[F]ix` feedback; `conversationMgr.recordWorkflowEvent` maintains compact rolling workflow memory.
- **Resume / Next-Step Bar:** Zero-token `ResumeBar` shows active chapter/beat progress with one-click `Write Beat N`, `Plan Next Beat`, `Audit Critic`, `Butterfly`, and `Export`.
- **Test Coverage:** Expanded to 35 test files / 236 tests passing (`npm test`).

### 8.2 Recent Additions (v3.2 — Synopsis Persistence, Init Chat Q&A, Chapter Wizard & Story Bible Entity UI)
- **Reliable `/init` Auto-Launch & Synopsis Persistence:** `libraryManager.js` always stores `synopsis` in `.quillbot/config.json` (preserved by `configManager.js`), while `App.tsx` tracks `pendingInitSynopsis` via React state (eliminating the ref race condition on project open). Running `/init` later prefills the saved synopsis into the conversation prompt textbox.
- **In-Conversation `/init` Clarifications & Selectable `(Recommended)` Options:** Added `parseInitClarificationQuestions` / `serializeInitClarificationQuestions` (`src/parsers/planParser.js`), dynamic `scope`/`badgeLabel` and `options` support across `GENERATE_INIT_QUESTIONS_SYSTEM_PROMPT`, `GENERATE_BEAT_QUESTIONS_SYSTEM_PROMPT`, `GENERATE_SINGLE_BEAT_QUESTIONS_SYSTEM_PROMPT`, `WebUiAdapter.promptClarificationStep`, CLI REPL (`src/ui/uiAdapter.js`), `PromptCard.tsx`, and `ChapterWizardModal.tsx`. Every clarifying question offers 3–4 clickable canon-grounded options with one marked `(Recommended)` (never pre-selected; clicking populates the editable textarea for explicit submission).
- **Chapter Creation, Planning & Prefetch Writing Wizard (`src/server/chapterWizardManager.js`, `web/src/components/modals/ChapterWizardModal.tsx`):**
  - Exposes `/api/wizard/*` endpoints and live `wizard:state` / `wizard:cooldown` WebSocket broadcasts.
  - Serialized single-worker FIFO queue respects Groq rate limits, TPM headers, and Free-tier cooldowns across background Foundation → Beat `1..N` planning while the user writes subsequent beat pages.
  - Supports **Minimize to Corner Pill**, `finishing_plan` progress loading screen, in-modal clarifying questions (appended to `plan.md`), structured Plan Review with Plan Critic badges & per-beat retry, and **strictly 1-beat-ahead prefetching** during beat-by-beat writing using in-memory provisional summaries so `.condensed/` only receives canon-verified entries on accept.
  - Flags Beat `N+1` with `staleContinuity` when Beat `N` is edited or retried, offering one-click **Regenerate** / **Keep Draft**; generates `summary.md` and updates `.condensed/story-so-far.md` + LanceDB when the final beat is accepted.
- **Story Bible Entity Sidebar & Single-Entry Editor (`src/parsers/bibleParser.js`, `web/src/components/modals/BibleEntryCreateModal.tsx`):**
  - `FileExplorer.tsx` displays `STORY BIBLE` as a compact **2×2 grid** (`Characters`, `Locations`, `Plot Overview`, `World & Lore`, plus any custom files/folders added under `story-bible/`), pinned with collapsible **`MEMORY`** (renamed from `CONDENSED HORIZON`) and **`PROSE DIRECTIVES`** (`Feather` icon) in an **auto-fitting draggable bottom dock** (hugs visible contents tightly at the bottom, expands up to `60%` as sections open, drag handle resizes up to `78%`, double-click resets to auto-fit).
  - Clicking `+` on `Characters`/`Locations` opens an LLM creation popup (Name, optional Role, Description → review/edit/regenerate/approve); clicking an entry opens a focused single-entry tab in `EditorPane.tsx` with rename-safe section merging, hover delete with backup, and an **Open full file** button via `/api/bible/entity*`.
- **Global Search & Quick Open (`GET /api/search`, `web/src/components/modals/QuickOpenModal.tsx`):**
  - Removed the sidebar filter input and upgraded the centered TopBar bar / `Ctrl+P` modal with instant fuzzy file & entity matching, exact line/snippet content grep (`searchWorkspaceContent` in `workspaceService.js`), and zero-token local Hybrid RAG (Ollama + LanceDB Vector/BM25 RRF + ONNX CrossEncoder reranker).
  - Excludes `exports/` and `conversations/archive/` by default (with toggle chip), respects Free-tier `story-bible/references/` filtering, offers optional 20B LLM **Smart Rewrite**, and jumps directly to the matched line, beat, or focused Character/Location tab.
- **Test Coverage:** 38 test files / 249 tests passing (`npm test`).

### 8.3 Recent Additions (v3.3 — Inline `@`/`#` Tag Engine, Story Bible & Memory Graphs, Opt-In Ripple Updates)
- **Inline Obsidian-Style `@` & `#` Tag System (`src/parsers/tagParser.js`, replacing `okfParser.js`):** Supports `@Varun`, `@[Young Man (Protagonist)]`, `@story-bible/characters.md#12`, `@file/Heading#12`, and standalone `#12` across `story-bible/`, `plan.md`, `summary.md`, and `.condensed/` files while forbidding raw `@` / `#line` / `[[...]]` in `project/chapter-XX/chapter.md` (enforced by `detectLeakedTagsInProse()` in `write/critic.js`).
- **Deterministic Post-Pass Auto-Tagging & 0-Token Migration:** `normalizeAndAutoTagText()`, `buildDeterministicAtTagMigrationPatches()`, and `autoTagTextWithWorkspaceBible()` run across `initProject.js`, `plan/workflow.js`, `chapterWizardManager.js`, `condensedManager.js`, `write/workflow.js`, `bible/workflow.js`, `ripple.js`, and `/api/bible/entity/generate` — repairing partial tags (`@Young Man` → `@[Young Man (Protagonist)]`), stripping unresolved `@words`, removing legacy `- **OKF:**` / `- **Links:**` / `[[...]]` boilerplate, and never self-tagging an entry inside its own section.
- **Opt-In Add/Delete/Migrate Ripple Engine (`src/workflows/bible/ripple.js`, `src/parsers/biblePatcher.js`, `src/config/ignoredEntitiesManager.js`):** 2-stage anchor-verified section patching (1 file reviewed at a time with red/green `DiffLinePreview` / `DiffMergeView`, Free/Paid scope, cooldowns, backups, `mtimeMs` guards, recursive depth-3 hops, read-only `chapterWarnings` on delete, and offline 0-token `mode: 'at_tag'`). Includes missing character/location Quick-Add & Dismiss during planning and inside the Chapter Wizard.
- **Story Bible Graph & Memory Graph (`src/server/graphService.js`, `src/server/memoryService.js`, `BibleGraphTab.tsx`, `MemoryTab.tsx`):** Interactive `@xyflow/react` Story Bible Graph powered by inline `@tags` and natural relation sentences (e.g. `@Varun is mother of @Mira`) with Add/Remove link red/green diffs and layout persistence; Memory Graph links beats deterministically to **both** `@Character` and cyan `@Location` nodes.
- **Hybrid RAG Tag Expansion & IDE Pills (`src/server/server.js`, `TagNavigationContext.tsx`, `TagText.tsx`, `obsidianLivePreview.ts`, `CodeMirrorEditor.tsx`):** `expandTagReferencesForRag()` directly injects referenced Story Bible entries and `#line` windows at all 10 `retrieveScopedPlanContext()` / `retrieveBeatRagContext()` call sites and `/bible` consultation. `GET /api/tags/suggest` and `POST /api/tags/resolve` power live `@`/`#` autocomplete, `Ctrl/Cmd + Click` in Source mode, and clickable pills across Editor, Preview, Chapter Wizard (auto-minimizing on click), Chat, Review Cards, Story Bible Graph, and Memory Graph — with dashed amber styling for unresolved tags.
- **Test Coverage:** Expanded to 43 test files / 278 tests passing (`npm test`).

### 8.4 Remaining Technical Debt & Future Opportunities
1. **TTY Keypress Test Timing Sensitivity:** Interactive CLI tests using fixed `setInterval` keypress emitters can race against prompt render timing under heavy load. Replacing fixed timers with prompt-output listeners or `UiAdapter` mocks would eliminate flakiness.
2. **CPU Reranking Latency:** Synchronous ONNX cross-encoder inference over 20 candidate chunks adds ~1–2.5s latency on slower CPUs during retrieval.
3. **Web Bundle Code Splitting:** `web/dist/` main chunk exceeds 500 kB; dynamic imports for CodeMirror / modals can reduce initial load time further.
