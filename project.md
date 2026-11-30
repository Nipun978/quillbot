# Quillbot — Technical Project Documentation & Critical Analysis (`project.md`)

**Version:** 2.0.5-beta  
**Date of Analysis:** November 2026  
**Runtime Target:** Node.js `>=20.0.0` (ESM) | Platform: Windows, Linux, macOS  
**Core Technologies:** Groq SDK (`openai/gpt-oss-120b`, `openai/gpt-oss-20b`), LanceDB, Apache Arrow, Ollama (`embeddinggemma`), ONNX / HuggingFace Transformers (`ms-marco-MiniLM-L-6-v2`), Inquirer Prompts, Chokidar

---

## 1. Executive Summary & Core Value Propositions

**Quillbot** is an interactive, turn-based Command-Line Interface (CLI) story-writing agent designed specifically for novelists and long-form fiction authors. Rather than treating creative writing as an unconstrained single-shot text generation problem, Quillbot approaches novel creation as an iterative, structured, architectural discipline.

The system combines fast cloud inference via **Groq** with an entirely local, offline-capable **Hybrid RAG** (Retrieval-Augmented Generation) pipeline. This architecture provides authors with deep contextual awareness across tens of thousands of words while ensuring zero external vector database fees, zero cloud storage of manuscripts, and strict adherence to established canon.

### Core Value Propositions

1. **Story Bible as Absolute Canon (Tier 1):**  
   User-authored markdown files located in `story-bible/` (supporting arbitrarily nested subdirectories) dictate immutable character dossiers, historical timelines, geography, and world rules.
2. **Local Hybrid RAG with Cross-Encoder Reranking:**  
   Retrieval does not rely on cloud embeddings or naive vector search. It pairs semantic vector search (via local Ollama `embeddinggemma`, 768 dimensions) with lexical keyword matching (via LanceDB BM25 FTS), combines results using Reciprocal Rank Fusion (RRF), and scores them with a local ONNX cross-encoder model running directly on the host CPU.
3. **Dual-Track Creativity (Purposeful Planning vs. Plan-Bound Execution):**  
   Quillbot enforces a separation between *ideation* and *execution*. Chapter planning allows 5 distinct creativity levels (`off` at 0.1 temperature up to `highly expressive` at 0.9 temperature) to enrich sensory anchors, while prose generation is locked to 0.3 temperature under a strict zero-invention directive, preventing runaway plot twists or hallucinated characters.
4. **Beat-by-Beat Prose Engine with Human-in-the-Loop Gates:**  
   Chapters are drafted one beat at a time. After every beat, the author exercises full agency through single-keypress review gates: `[A]ccept`, `[R]etry` (with feedback), `[E]dit` (spawning `$EDITOR` / Notepad), `[F]ix` (targeting Continuity Critic warnings), or `[P]ause`.
5. **Pre-Review Continuity Critic & Inverted Hallucination Filtering:**  
   Every drafted beat is audited before human presentation by an automated critic model that checks canon fidelity, timeline progress, beat boundaries, and dialogue hygiene. The engine includes heuristic filters to discard small-model false positives.
6. **Defensive Windows TTY Console Protection & 2-Stage Esc Navigation:**  
   Overcomes longstanding Windows console driver bugs where Inquirer prompt terminations put `libuv` into a blocked line-buffered state. Features an Esc-navigation state machine (`navPrompt.js`) supporting 2-stage input clearing and menu step-backs.
7. **Three-Facet Condensed Memory Horizon:**  
   Long-term context drift is mitigated without token explosion by automatically distilling completed beats into three dedicated categories: *Facts & Milestones*, *Key Dialogue & Interactions*, and *Sensory & Atmospheric Anchors*.

---

## 2. System Architecture & End-to-End Data Flow

The architecture decouples the terminal user interface, prompt composition, cloud inference, and local retrieval layers:

```mermaid
flowchart TD
    subgraph UI ["Terminal User Interface (src/ui/)"]
        REPL["Interactive REPL Loop (repl.js)"]
        TTY["TTY Stream Lifecycle Manager (ttyManager.js)"]
        NavPrompt["2-Stage Esc Navigation Prompts (navPrompt.js)"]
        ReviewGate["Hotkey Review Gate & Editor Spawn (reviewPrompt.js)"]
        Renderer["Markdown Terminal Renderer & Spinners (renderer.js)"]
    end

    subgraph Workflows ["Workflow Orchestration (src/workflows/)"]
        InitWf["/init Project Lore Seed & References (initProject.js)"]
        BibleWf["/bible Lore Explorer & Dynamic Appender (chatBible.js)"]
        PlanWf["/plan Chapter & Single-Beat Architecture (planChapter.js)"]
        WriteWf["/write Beat Engine, Anchors & Critic (writeChapter.js)"]
        ExportWf["/export Manuscript Compiler (exportManuscript.js)"]
        ConvWf["/new, /load, /archive Session Manager (conversationMgr.js)"]
    end

    subgraph Memory ["State & Memory Subsystems (src/config/)"]
        ConfigMgr["Configuration & Style Wizard (configManager.js)"]
        StateMgr["State & Hash Tracker (stateManager.js)"]
        BackupMgr["Pre-Write Timestamped Backups (backupManager.js)"]
        CondensedMgr["3-Facet Condensed Memory Horizon (condensedManager.js)"]
        Logger["Structured Payload Audit Logger (logger.js)"]
    end

    subgraph LLM ["Cloud Inference & Rate Limiting (src/llm/)"]
        GroqClient["Groq Client Wrapper & Exponential Retry (groqClient.js)"]
        QuotaMgr["Rate Limit Prober & Cooldown Engine (quotaManager.js)"]
        Prompts["XML Truth Hierarchy & System Prompts (prompts.js)"]
        LargeModel["openai/gpt-oss-120b (Planning & Prose)"]
        SmallModel["openai/gpt-oss-20b (Critic, Condenser, Routing)"]
    end

    subgraph RAG ["Local Hybrid RAG Pipeline (src/rag/)"]
        OllamaMgr["Ollama Process Supervisor (ollamaManager.js)"]
        Embedder["Ollama Embedder client: embeddinggemma (embedder.js)"]
        Chunker["Header-Aware Chunker & Prefix Tagger (chunker.js)"]
        LanceDB["LanceDB: Vector + BM25 FTS + Self-Healing (vectorStore.js)"]
        Reranker["Local ONNX Cross-Encoder: MiniLM-L-6-v2 (reranker.js)"]
        Watcher["Chokidar Watcher & SHA-256 Synchronizer (fileSync.js)"]
    end

    subgraph Workspace ["Local Filesystem Storage"]
        DotQuillbot[".quillbot/ (config.json, state.json, index/, backups/)"]
        StoryBible["story-bible/ (*.md, *.txt, references/) [Tier 1]"]
        ProjectDir["project/chapter-XX/ (plan.md, chapter.md, summary.md) [Tier 2]"]
        CondensedDir[".condensed/ (story-so-far.md, chapters/) [Tier 2]"]
        ConversationsDir["conversations/ (current.json, archive/) [Tier 3]"]
        ExportsDir["exports/ (Clean Manuscripts)"]
    end

    REPL --> TTY
    REPL --> NavPrompt
    REPL --> Workflows
    Workflows --> ReviewGate
    Workflows --> Memory
    Workflows --> LLM
    Workflows --> RAG
    LLM --> GroqClient
    GroqClient --> LargeModel
    GroqClient --> SmallModel
    GroqClient --> QuotaMgr
    RAG --> LanceDB
    RAG --> OllamaMgr
    RAG --> Embedder
    RAG --> Reranker
    RAG --> Watcher
    Watcher --> Workspace
    LanceDB --> Workspace
    Memory --> Workspace
```

---

## 3. Directory & Codebase Anatomy

### 3.1 Repository Structure

```text
quillbot/
├── bin/
│   └── quillbot.js             # Executable CLI entrypoint (#!/usr/bin/env node)
├── src/
│   ├── index.js                # Bootstrap orchestrator, health checks, & startup sequence
│   ├── config/
│   │   ├── backupManager.js    # Pre-write safety backups in .quillbot/backups/
│   │   ├── condensedManager.js # 3-facet .condensed/ scene plans & story-so-far memory
│   │   ├── configManager.js    # .quillbot/config.json, instructions.md, & onboarding wizard
│   │   ├── logger.js           # Comprehensive LLM request/response payload logger
│   │   └── stateManager.js     # .quillbot/state.json tracker (hashes, active chapter/beat, daily tokens)
│   ├── llm/
│   │   ├── groqClient.js       # Streaming, standard, and JSON completions with Groq SDK & retry
│   │   ├── prompts.js          # XML Hierarchy of Truth prompts, beat schemas, and critic
│   │   └── quotaManager.js     # Groq rate-limit probing & local token budget tracker
│   ├── rag/
│   │   ├── chunker.js          # Header-aware markdown splitting with context metadata prefixing
│   │   ├── embedder.js         # Local Ollama /api/embed client (embeddinggemma)
│   │   ├── fileSync.js         # Incremental SHA-256 diffing & chokidar background watcher
│   │   ├── ollamaManager.js    # Process supervisor: probe, auto-start, & auto-pull Ollama
│   │   ├── reranker.js         # Local ONNX cross-encoder (Xenova/ms-marco-MiniLM-L-6-v2)
│   │   └── vectorStore.js      # LanceDB schema, BM25 FTS index, vector search, RRF & self-healing
│   ├── ui/
│   │   ├── navPrompt.js        # Custom Inquirer prompts with 2-stage Esc navigation (input/select)
│   │   ├── renderer.js         # Terminal markdown formatting, spinners, banners, & help
│   │   ├── repl.js             # Turn-based chat loop with instant slash menu interception
│   │   ├── reviewPrompt.js     # Single-character hotkey review gate [A/R/E/F/P] & $EDITOR spawn
│   │   └── ttyManager.js       # Windows TTY stream lifecycle and stdin protection
│   └── workflows/
│       ├── chatBible.js        # /bible: query, create, edit, list, and extract lore
│       ├── conversationMgr.js  # Rolling sliding-window chat memory and session archiving
│       ├── exportManuscript.js # /export: compiles clean manuscripts (.md / .txt) with word counts
│       ├── initProject.js      # /init: seeds 4 Story Bible files + reference materials ingestion
│       ├── planChapter.js      # /plan: chapter beat architecture, single-beat updates & clarify questions
│       └── writeChapter.js     # /write: beat-by-beat generation, continuity window, & critic
├── test/                       # 22 test suites covering 159 passing unit/integration tests
│   ├── config.test.js          # State, config, and logging unit tests
│   ├── features.test.js        # Core features: conversation archiving, backups, hotkeys
│   ├── rag.test.js             # Chunker, vector store, reranker, and file sync tests
│   ├── v2features.test.js      # Single-beat writes, continuity critic, & export
│   ├── v3features.test.js      # Ollama supervisor, out-of-order writes, beat edits, & REPL guards
│   ├── v4quota.test.js         # Quota manager tracking, free/paid tier gating, & 429 retries
│   ├── v5redesign.test.js      # Interactive flows, editor spawning, and non-destructive plans
│   ├── v6condensedFlow.test.js # Condensed continuity horizon & story-so-far flow tests
│   ├── v7auditFixes.test.js    # Architectural audit fixes, additive rerank bonuses, KV-prefix ordering
│   ├── v8queryRouting.test.js  # Query routing, readable streaming, and scoped RAG queries
│   ├── v9integration.test.js   # Non-mocked HTTP GroqClient, Ollama, LanceDB, ONNX & watcher tests
│   ├── v10contextIsolation.test.js    # 3rd-person archival reference vs fiction POV reconciliation
│   ├── v11antiHallucination.test.js   # Strict fidelity directive, reasoning effort & self-healing LanceDB
│   ├── v12authorAlignment.test.js     # Inline dialogue tagging ([Speaker to Listener: "Line"]), critic checklist
│   ├── v13dialogueRefinement.test.js  # Anti-bracket prose rule, reference materials context & critic leakage
│   ├── v14userWorkflowRefinements.test.js # Simple dialogue tagging regex, critic issue index selection
│   ├── v15proseDramatization.test.js  # Literary dramatization vs mechanical expansion, false-positive critic filters
│   ├── v16planningCreativity.test.js  # Planning creativity tiers (0.1–0.9) vs locked 0.3 writing temp
│   ├── v17condensedSeparation.test.js # 3-facet condensed memory (Facts, Dialogue, Sensory Anchors)
│   ├── v18editorOrPromptOptions.test.js # In-place beat edits with prompt vs editor selection
│   ├── v19escNavigation.test.js       # 2-stage Esc navigation, review gate Esc return, and step-back
│   └── workflows.test.js       # Parsing, continuity windowing, and slash completion
├── package.json                # Project dependencies, scripts, and engine constraints
└── project.md                  # Comprehensive technical documentation & critical analysis
```

---

## 4. User Novel Workspace Structure & File Schemas

When initialized in a novel directory, Quillbot establishes and maintains this standardized layout:

```text
<user-novel-workspace>/
├── .quillbot/
│   ├── config.json             # Groq keys, models, RAG hyperparameters, creativity tiers, editor
│   ├── instructions.md         # Global literary prose guidelines, POV, tense, tone
│   ├── state.json              # File SHA-256 hashes, active chapter/beat, daily token usage
│   ├── backups/                # Timestamped safety backups of modified files (*.bak)
│   └── index/                  # Local LanceDB vector & BM25 tables (quillbot_chunks.lance)
├── story-bible/                # [Tier 1 Canon] Canonical world lore and rules
│   ├── characters.md           # Character dossiers, relationships, physical traits, motivations
│   ├── world-and-lore.md       # Magic/technology systems, historical timeline, political factions
│   ├── locations.md            # Sensory descriptions, geography, landmarks, micro-climates
│   ├── plot-overview.md        # Major narrative arcs, act structures, thematic stakes
│   └── references/             # User research documents & reference notes (Paid Tier)
├── .condensed/                 # [Tier 2 Progress] Compact rolling continuity summaries
│   ├── story-so-far.md         # Multi-chapter canonical milestone bullet progression
│   └── chapters/
│       └── chapter-XX/
│           ├── plan.md         # Condensed beat blueprints (Facts, Dialogue, Sensory Anchors)
│           └── prose.md        # Condensed prose outcomes (Facts, Dialogue, Sensory Anchors)
├── project/                    # [Tier 2 Canon] Primary manuscript chapters and blueprints
│   ├── chapter-01/
│   │   ├── plan.md             # Blueprint beats (Beat 1, Beat 2, ...) with dialogue tags
│   │   ├── chapter.md          # Concatenated beat prose with <!-- BEAT N --> markers
│   │   └── summary.md          # 250-word canonical chapter recap generated upon completion
│   └── chapter-02/
│       └── ...
├── conversations/              # [Tier 3 Canon] Session dialogues & exploratory notes
│   ├── current.json            # Active session turns and rolling summary
│   └── archive/                # Past sessions (session-<timestamp>.json and .md summaries)
├── exports/                    # Clean compiled manuscripts generated via /export
│   ├── <title>-manuscript.md   # Clean full-novel manuscript without beat comments
│   └── <title>-chapter-01.txt  # Clean plain-text single-chapter export
└── logs/
    └── conversations.log       # Audit log of outgoing LLM prompts, tokens, and responses
```

---

## 5. Deep-Dive: Core Subsystems & Technical Innovations

### 5.1 Local Hybrid RAG Pipeline

Quillbot uses a 3-stage local retrieval process running 100% locally on the author's machine without external vector APIs:

```mermaid
sequenceDiagram
    autonumber
    participant App as Workflow (Bible/Plan/Write)
    participant Embedder as Ollama (embeddinggemma)
    participant Lance as LanceDB (Vector + BM25)
    participant Rerank as Local ONNX Cross-Encoder
    participant LLM as Groq Cloud Inference

    App->>Embedder: embedQuery(searchQuery)
    Embedder-->>App: Float32Array[768]
    par Vector Search
        App->>Lance: vectorSearch(queryVector).limit(15)
        Lance-->>App: Vector Candidates
    and BM25 FTS Search
        App->>Lance: search(cleanQuery, "fts").limit(15)
        Lance-->>App: BM25 Lexical Candidates
    end
    App->>App: Reciprocal Rank Fusion (RRF) with Authority Tier Multipliers
    App->>Rerank: rerank(queryText, top20Candidates, topK=5)
    Rerank-->>App: Scored & Ranked Chunks (+ Soft Additive Tier Bonus)
    App->>LLM: Stream completion with Tiered XML Context
```

#### 1. Header-Aware Chunking & Context Prepending (`chunker.js`)
- Indexes `.md` and `.txt` files across `story-bible/` (including subdirectories and `references/`), `project/`, `.condensed/`, and `conversations/archive/`.
- Splits markdown by headings (`#`, `##`, `###`), merging heading-only lines forward into content sections to preserve blocks under 400 tokens (~1,600 chars). Larger sections are subdivided by double newline with a 60-token overlap.
- Prepends each chunk with its source metadata for lexical matching while semantic embedding extracts the section title and body without noisy bracket tags:
  ```text
  [File: story-bible/characters.md | Section: Jonathan Blackwood | Type: story-bible | Tier: 1]
  <chunk_body>
  ```

#### 2. Dual Search & Reciprocal Rank Fusion (RRF) (`vectorStore.js`)
Parallel queries run against LanceDB:
1. **Vector Search:** Cosine / Euclidean distance against 768-dimensional Ollama embeddings.
2. **BM25 Keyword Search:** Native full-text index on the `text` column with position tracking.

Hits are merged using Reciprocal Rank Fusion ($k = 60$) with authority tier multipliers:

$$\text{RRF\_Score}(d) = w_{\text{tier}} \times \left( \frac{1}{k + \text{rank}_{\text{vector}}(d)} + \frac{1}{k + \text{rank}_{\text{bm25}}(d)} \right)$$

- **Tier 1 (Story Bible):** $w_{\text{tier}} = 1.08$ (Absolute Canon)
- **Tier 2 (Manuscript Chapters & `.condensed` Progress):** $w_{\text{tier}} = 1.05$ (Established Events)
- **Tier 3 (Archived Conversations):** $w_{\text{tier}} = 0.95$ (Brainstorming Notes)

#### 3. Local ONNX Cross-Encoder Reranker (`reranker.js`)
- Lazy-loads `Xenova/ms-marco-MiniLM-L-6-v2` via `@huggingface/transformers` directly in Node.js on CPU.
- Evaluates the top 20 fused candidates by tokenizing `(query, document_text)` pairs (stripping the leading `[File: ...]` tag).
- Applies sigmoid normalization to raw logits and adds a soft additive tie-breaker (`+0.02` for Tier 2 manuscript progress, `+0.01` for Tier 1 canon) to preserve raw ranking accuracy while favoring canon.

#### 4. Automated LanceDB Corruption Self-Healing (`vectorStore.js`)
Power failures or incomplete writes can corrupt LanceDB table manifests (`magic number does not match`, `lanceerror(io)`). The `VectorStore` class detects corruption automatically, closes connections, backs up or deletes the damaged index directory, clears file hashes in `state.json`, and triggers a full clean re-indexing without crashing the application.

---

### 5.2 Hierarchy of Truth & Prompt Engineering

Quillbot enforces a strict truth hierarchy in all prompt templates using explicit XML delimiters (`src/llm/prompts.js`):

```xml
<system_instructions>
# Author Writing Style Preferences & Core Directives
</system_instructions>

<hierarchy_of_truth_rules>
Source Truth Precedence:
1. Past Chapters & Progress (Highest Precedence — established manuscript events and condensed progress override earlier global lore)
2. Story Bible Canon (Global Baseline Lore — foundational world rules, character dossiers, timeline)
3. Past Conversations (Brainstorming Notes — exploratory ideation, lowest precedence)

Instruction Precedence:
Beat-Specific Instructions & Author's Notes > Chapter-Level Instructions > Global Writing Style.
</hierarchy_of_truth_rules>

<past_chapters>
### Chapter 1 Summary:
Jonathan arrived at Blackwood Ridge and secured the crypt key.
</past_chapters>

<story_bible_canon>
[Source: story-bible/characters.md - Section: Jonathan Blackwood]
Jonathan is 32 years old, left-handed, with a scarred left eyebrow.
</story_bible_canon>

<past_conversations>
### Rolling Discussion Summary:
Considered making Jonathan a spy, but decided he is an exiled cartographer.
</past_conversations>
```

#### Groq Prefix Caching Optimization
Prompts sent to `openai/gpt-oss-120b` place invariant context (system instructions, global style, and full chapter `plan.md`) at the very top of the prompt payload. Dynamic elements (retrieved chunks, preceding prose tail, and target beat directives) are appended at the bottom, maximizing Groq's KV-cache reuse and reducing latency.

---

### 5.3 Dual-Track Creativity & Expressiveness Engine

Quillbot solves the tension between creative brainstorming and disciplined execution by decoupling **Planning Creativity** from **Writing Generation**:

| Dimension | Planning Creativity (`/plan`) | Writing Prose Generation (`/write`) |
| :--- | :--- | :--- |
| **Creativity Range** | 5 Tiers: `off` (0.1), `low` (0.3), `balanced` (0.5), `expressive` (0.7), `highly expressive` (0.9) | Locked at `off` / Strict Plan-Bound Execution |
| **Model Temperature** | 0.1 to 0.9 depending on tier | **0.3 (Strictly Locked)** |
| **Directive Purpose** | Enrich sensory micro-details, atmospheric cadence, and physical setting textures | Strictly translate the approved beat outline without inventing new plot points or unrequested characters |
| **Reasoning Effort** | `low`, `medium`, or `high` (Paid Tier) | `low` (Free Tier) / `medium` (Paid Tier) |
| **Token Budget** | Up to 4,096 tokens | Up to 4,096 tokens |

**The Zero-Invention Rule:** At all levels, inventing unmentioned characters, plot events, unrequested twists, physical contradictions, or ungrounded props is strictly forbidden. The approved beat plan serves as an authoritative architectural blueprint.

---

### 5.4 Inline Dialogue Architecture & Literary Dramatization

To ensure dialogue reads naturally and adheres strictly to character intentions, Quillbot uses structured dialogue tags during planning that are dramatized in prose:

#### 1. Planning Tag Notation
Plans specify dialogue explicitly:
```text
[Speaker to Listener (delivery cue)]: "Verbatim line"
```
Or simplified without brackets:
```text
Debu to Amba (softly, urgent): "Wait by the banyan tree until dusk."
Non-verbal / silent interaction: Debu checks the copper rivets on his oar.
```

#### 2. Anti-Bracket Prose Rule & Natural Cadence
During `/write`, the model is strictly forbidden from leaking raw bracket tags (e.g. `[Debu to Amba]: ...`) into narrative prose. Delivery cues (e.g., `(wryly)`, `(personifying)`) are treated as *subtext guidance*—never output as literal adverbs or robotic attribution tags (e.g., forbidding `Debu said matter-of-fact` or `Amba said personifying`).

---

### 5.5 Continuity Horizon & 3-Facet Condensed Memory

To maintain long-form narrative cohesion without triggering context window exhaustion, Quillbot maintains compact, rolling summaries in `.condensed/`:

```text
.condensed/
├── story-so-far.md          # Multi-chapter canon milestones
└── chapters/
    └── chapter-XX/
        ├── plan.md          # Condensed beat plans
        └── prose.md         # Condensed beat prose outcomes
```

Each beat's summary is distilled by `openai/gpt-oss-20b` into three structured facets:
1. **Facts & Milestones:** Concrete physical actions, movements, and state changes.
2. **Key Dialogue & Interactions:** Spoken agreements, reveals, or silences.
3. **Sensory & Atmospheric Anchors:** Established physical textures, lighting, weather, and props.

#### Continuity Slicing Window
When generating Beat $N$:
- **Preceding Tail:** Slices the verbatim last 350 words of Beat $N-1$ strictly before Beat $N$, providing immediate rhythm, spatial position, and sensory continuity.
- **Downstream Anchor:** When rewriting an earlier beat (e.g., Beat 2 when Beat 3 is already written), Quillbot extracts the first 150 words of Beat 3 and instructs the model to conclude Beat 2 at that exact threshold.

---

### 5.6 Pre-Review Continuity Critic & Automated Fix Engine

Before presenting drafted prose to the author, Quillbot runs an automated audit pass using `openai/gpt-oss-20b` (`CONTINUITY_CRITIC_SYSTEM_PROMPT`):

```text
--- Pre-Review Audit Checklist ---
  [✓] Plan Followed:        All outline steps & dialogue tags executed
  [✓] Author Vision:        Beat purpose and emotional subtext achieved
  [✓] Instructions:         Beat & chapter constraints respected
  [✓] Grammar & Spelling:   No typographical or syntactic errors
```

#### Inverted Hallucination Filtering
Small models frequently exhibit a known failure mode: flagging standard, well-written novel dialogue as a "plan discrepancy" because the prose omitted raw planning syntax (e.g. demanding `[Debu to Amba]: "..."` in the prose). Quillbot's critic pipeline includes a deterministic heuristic filter that discards these inverted suggestions and prevents false-positive warnings.

#### Targeted Issue Selector
When multiple issues are flagged, the author can press **`F`** (`[F]ix`) and choose which issues to repair (e.g., `1 3`, `1-2`, or `all`), automatically feeding targeted remediation instructions back into the regenerator.

---

### 5.7 Windows TTY Stream Management & 2-Stage Esc Navigation

Interactive Node.js CLI tools on Windows frequently suffer from severe terminal freezes.

#### Root Cause Solved in `ttyManager.js`
When an Inquirer prompt settles upon Enter, its internal cleanup invokes `readline.close()`, which calls `process.stdin.pause()` and `process.stdin.setRawMode(false)`. On Windows, this drops the console driver back into line-buffered mode (`ENABLE_LINE_INPUT`). Subsequent prompts calling `setRawMode(true)` find `libuv`'s console reader blocked waiting for an OS-level carriage return.

#### The Solution:
- `enableStdinProtection()` intercepts `process.stdin.pause()` and `process.stdin.setRawMode(false)` during the session, preventing readline teardowns from unhooking the event loop.
- `suspendStdinProtection()` cleanly drops raw mode when spawning external text editors (Notepad, Nano, VS Code) and restores protection upon child process exit.

#### 2-Stage Esc Navigation (`navPrompt.js`)
Quillbot implements custom `navInputPrompt` and `navSelectPrompt` components:
- **Stage 1 (Dirty Line Buffer):** Pressing `Esc` clears the current input line without leaving the prompt.
- **Stage 2 (Empty Line Buffer):** Pressing `Esc` returns an `ESCAPE_BACK` symbol. Workflows step back to the previous question or sub-menu cleanly without process termination.
- **Review Gate Step-Back:** Pressing `Esc` in the review menu returns `{ action: 'back' }`, preserving active cooldown timers.

---

### 5.8 Quota Management, Rate-Limit Probing & Tier Gating (`quotaManager.js`)

Quillbot manages API consumption transparently:
- **Active API Probing:** Probes Groq on startup to inspect `x-ratelimit-*` headers and determine whether the user is on the `free` or `developer`/`paid` tier.
- **Daily Usage Tracking:** Persists daily token counts and request volumes in `.quillbot/state.json`.
- **Generation Cooldowns:** Free tier users (limited to 8,000 TPM) have an enforced cooldown period between generations. The remaining cooldown is displayed dynamically in review prompts.
- **Graceful 429 Backoff:** Catches HTTP 429 rate limits, extracts Groq's requested retry duration, and displays a countdown spinner before automatically retrying.

---

## 6. Complete Slash Command & Submenu Reference

Typing `/` in the REPL opens an interactive fuzzy-search dropdown menu:

| Command | Syntax / Submenu | Description |
| :--- | :--- | :--- |
| **/write** | `/write [chapter] [beat] [notes]` | Generates or edits prose beat-by-beat. If a chapter is complete, opens Chapter Edit Mode (single beat, all beats, full editorial pass, or summary regeneration). |
| **/plan** | `/plan [chapter] [beat\|add] [guidance]` | Plans chapter beats in structured paragraphs. Supports editing existing plans, editing single beats, or adding new beats (`/plan 1 add`). |
| **/bible** | `/bible [query\|save\|create\|edit\|list]` | Lore management. Without arguments, displays an interactive menu: Query Lore, Create File, Edit File (with backup), List Files (with word counts), or Save Lore from chat. |
| **/export** | `/export [chapter\|range\|all] [txt\|scene-breaks]` | Compiles clean manuscripts to `exports/`. Strips `<!-- BEAT N -->` markers and placeholder headers. Supports ranges (`1-3`), Markdown (`.md`), Plain Text (`.txt`), and `* * *` scene breaks. |
| **/chat** | `/chat [message]` | Conversational consultation with Story Bible and project context via Hybrid RAG. (Typing any non-slash text in the REPL routes here by default). |
| **/status** | `/status` | Displays project title, active writing style, active chapter, current beat, tracked files, LanceDB chunk counts, daily token usage, and live quota dashboard. |
| **/sync** | `/sync` | Triggers a manual incremental sync: compares SHA-256 hashes against `state.json`, deletes removed files from LanceDB, re-chunks modified files, and rebuilds BM25 index. |
| **/config** | `/config` | Launches the interactive configuration wizard to adjust Groq API keys, model selections, Ollama URLs, writing style preferences, or text editor. |
| **/init** | `/init` | Seeds a new project from a story synopsis. Generates `characters.md`, `world-and-lore.md`, `locations.md`, and `plot-overview.md`, and ingests reference materials. |
| **/new** | `/new` | Auto-archives `conversations/current.json` to `conversations/archive/` (JSON + summary markdown for RAG indexing) and starts a clean session. |
| **/load** | `/load` | Lists archived conversation sessions with interactive selector and restores the chosen session into `current.json`. |
| **/archive** | `/archive` | Explicitly archives the current session and resets `current.json`. |
| **/help** | `/help` | Displays the formatted CLI command reference and keyboard guide. |
| **/exit** | `/exit` or `exit` / `quit` | Closes file watchers, shuts down LanceDB connections, and cleanly terminates the CLI. |

---

## 7. Configuration & File Schemas

### 7.1 `.quillbot/config.json`
```json
{
  "projectTitle": "Padmaghat",
  "writingStyle": "Third-person limited, atmospheric, sensory-rich prose with psychological depth",
  "enhancedWritingStyle": "## 1. Point of View\nThird-Person Limited...\n## 2. Prose Rhythm...",
  "groqApiKey": "gsk_...",
  "apiTier": "free",
  "models": {
    "small": "openai/gpt-oss-20b",
    "large": "openai/gpt-oss-120b"
  },
  "ollama": {
    "baseUrl": "http://127.0.0.1:11434",
    "embeddingModel": "embeddinggemma",
    "embeddingDimensions": 768
  },
  "rag": {
    "chunkSizeTokens": 400,
    "chunkOverlapTokens": 60,
    "vectorTopK": 15,
    "bm25TopK": 15,
    "rerankTopK": 5,
    "rerankerModel": "Xenova/ms-marco-MiniLM-L-6-v2",
    "rrfK": 60
  },
  "generation": {
    "planningCreativity": "balanced",
    "creativity": "off",
    "temperaturePlan": 0.5,
    "temperatureWrite": 0.3,
    "continuityTailWords": 350,
    "slidingChatWindowTurns": 8,
    "enableContinuityCritic": true,
    "cooldownSeconds": 15
  },
  "editor": "notepad"
}
```

### 7.2 `.quillbot/state.json`
```json
{
  "initialized": true,
  "activeChapter": 1,
  "activeBeat": 2,
  "activeConversationId": "conv_20261120_120000",
  "fileHashes": {
    "story-bible/characters.md": "a3f5b8...",
    "story-bible/world-and-lore.md": "8c1e2d...",
    "project/chapter-01/plan.md": "f94d12...",
    "project/chapter-01/chapter.md": "b48c90..."
  },
  "dailyUsage": {
    "2026-11-20": {
      "openai/gpt-oss-120b": { "tokens": 14200, "requests": 8 },
      "openai/gpt-oss-20b": { "tokens": 6800, "requests": 14 }
    }
  }
}
```

### 7.3 `project/chapter-XX/plan.md` Blueprint Schema
```markdown
# Chapter 1: The Rising River

## Chapter Summary
Debu launches his skiff at dawn to ferry a stranger across the flooded Hooghly.

## Chapter Instructions
Sparse, grounded prose; focus on cold water, fog textures, and physical fatigue.

## Beats

### Beat 1: The Morning Ferry
- **Characters:** Debu, Amba
- **Setting:** Hooghly River dock at dawn
- **Beat Outline:**
1. Debu inspects the weathered hull and unties the mooring rope.
Debu to Amba (softly, with suppressed urgency): "Wait by the banyan tree until dusk."
Amba steps back into the river mist without replying.
2. Debu pushes the skiff into the cold current.
- **Author's Notes:** Ground the unspoken economic stakes; Debu cannot return empty-handed.
- **Beat Instructions:** Emphasize the bitter river spray and the groan of wet timber.
```

### 7.4 `project/chapter-XX/chapter.md` Manuscript Schema
```markdown
# Chapter Manuscript

<!-- BEAT 1 -->
The cold mist rose off the Hooghly in gray ribbons as Debu tested the hemp mooring line with his boot...

<!-- BEAT 2 -->
Midstream, the current seized the keel with a sudden, vicious shudder...
```

---

## 8. Comprehensive Verification & Testing Matrix

The project contains **159 automated tests** executed via Node.js native test runner (`node --test --test-concurrency=1 test/`). Every test passes with 0 failures:

| Test Suite File | Test Scope & Capabilities Verified | Status |
| :--- | :--- | :---: |
| [`test/config.test.js`](file:///f:/quillbot/test/config.test.js) | State manager persistence, directory scaffolding, logger writes to `logs/conversations.log` | **PASS** |
| [`test/features.test.js`](file:///f:/quillbot/test/features.test.js) | Session auto-archiving, non-destructive beat commits, single-keystroke hotkey selection | **PASS** |
| [`test/rag.test.js`](file:///f:/quillbot/test/rag.test.js) | Chunker metadata prefixing, LanceDB FTS index, ONNX reranker, SHA-256 sync | **PASS** |
| [`test/v2features.test.js`](file:///f:/quillbot/test/v2features.test.js) | Sliced continuity windows, downstream scene anchors, Continuity Critic, `/export` compiler | **PASS** |
| [`test/v3features.test.js`](file:///f:/quillbot/test/v3features.test.js) | Ollama process supervisor, out-of-order beat sorting, in-place beat edits, Story Bible manager | **PASS** |
| [`test/v4quota.test.js`](file:///f:/quillbot/test/v4quota.test.js) | Rate-limit probing, daily token counters, free/paid tier gating, 429 countdown waiting | **PASS** |
| [`test/v5redesign.test.js`](file:///f:/quillbot/test/v5redesign.test.js) | Interactive repl flows, editor spawning lifecycle, non-destructive plan workflows | **PASS** |
| [`test/v6condensedFlow.test.js`](file:///f:/quillbot/test/v6condensedFlow.test.js) | `.condensed/` hierarchy, beat plan condensation, story-so-far horizon context | **PASS** |
| [`test/v7auditFixes.test.js`](file:///f:/quillbot/test/v7auditFixes.test.js) | Rerank additive bonuses, Groq KV-prefix prompt ordering, input guards | **PASS** |
| [`test/v8queryRouting.test.js`](file:///f:/quillbot/test/v8queryRouting.test.js) | Scoped RAG queries, query router, readable token streaming | **PASS** |
| [`test/v9integration.test.js`](file:///f:/quillbot/test/v9integration.test.js) | Live HTTP Groq client, Ollama server, LanceDB vector store, ONNX model end-to-end | **PASS** |
| [`test/v10contextIsolation.test.js`](file:///f:/quillbot/test/v10contextIsolation.test.js) | Objective 3rd-person reference prompts, POV reconciliation, separator stripping | **PASS** |
| [`test/v11antiHallucination.test.js`](file:///f:/quillbot/test/v11antiHallucination.test.js) | Strict fidelity directive, reasoning effort profiles, LanceDB corruption self-healing | **PASS** |
| [`test/v12authorAlignment.test.js`](file:///f:/quillbot/test/v12authorAlignment.test.js) | Inline dialogue tags parsing, 4-point critic checklist, minimalist grounding | **PASS** |
| [`test/v13dialogueRefinement.test.js`](file:///f:/quillbot/test/v13dialogueRefinement.test.js) | Anti-bracket prose rule, critic bracket tag leakage detection, reference materials | **PASS** |
| [`test/v14userWorkflowRefinements.test.js`](file:///f:/quillbot/test/v14userWorkflowRefinements.test.js) | Simple dialogue tag extraction, critic issue index selection parser (`parseIssueIndices`) | **PASS** |
| [`test/v15proseDramatization.test.js`](file:///f:/quillbot/test/v15proseDramatization.test.js) | Literary dramatization over mechanical expansion, inverted critic hallucination discard | **PASS** |
| [`test/v16planningCreativity.test.js`](file:///f:/quillbot/test/v16planningCreativity.test.js) | Planning creativity tiers (0.1–0.9), write temp locked to 0.3, plan-bound prose directive | **PASS** |
| [`test/v17condensedSeparation.test.js`](file:///f:/quillbot/test/v17condensedSeparation.test.js) | 3-facet condensed storage (Facts, Dialogue, Sensory Anchors) in plans and prose | **PASS** |
| [`test/v18editorOrPromptOptions.test.js`](file:///f:/quillbot/test/v18editorOrPromptOptions.test.js) | In-place beat edits with prompt vs editor selection, condensed re-sync | **PASS** |
| [`test/v19escNavigation.test.js`](file:///f:/quillbot/test/v19escNavigation.test.js) | 2-stage Esc navigation, review gate Esc return, step-back state machines | **PASS** |
| [`test/workflows.test.js`](file:///f:/quillbot/test/workflows.test.js) | Multi-paragraph beat parsing without tables, verbatim continuity window, XML hierarchy | **PASS** |

---

## 9. Critical Technical Analysis & Architectural Assessment

An objective, rigorous engineering review reveals both exceptional technical strengths and specific architectural liabilities in the current implementation.

### 9.1 Architectural Strengths & Engineering Achievements

1. **True Local Privacy and Zero RAG Operational Overhead:**  
   Unlike most AI writing assistants that route author manuscripts to Pinecone, Qdrant Cloud, or OpenAI embeddings, Quillbot’s local RAG pipeline (LanceDB + Ollama + ONNX Cross-Encoder) executes entirely on local hardware. The author’s work is never stored in external vector stores, eliminating ongoing database costs and protecting confidential intellectual property.
2. **Defensive Windows Console Engineering (`ttyManager.js`):**  
   Interactive CLI applications built in Node.js on Windows notoriously suffer from stdin freezes caused by `@inquirer` tearing down readline streams and dropping the Windows console driver into line-buffered mode. By monkey-patching `process.stdin.pause` and `setRawMode` during the interactive session while cleanly suspending protection when launching external editors, Quillbot achieves exceptional terminal stability on Windows.
3. **Disciplined Separation of Creative Planning vs. Executed Prose:**  
   One of the primary failure modes of generative AI in fiction is "narrative drift"—where an ungrounded LLM invents convenient plot points or contradicts earlier scenes. Quillbot prevents this by isolating ideation into structured, numbered beats with explicit speaker attributions during `/plan` (running at temperatures up to 0.9), while locking `/write` to 0.3 temperature under a strict zero-invention directive.
4. **Resilient Self-Healing Storage:**  
   LanceDB files on Windows can become corrupted during sudden process termination or unexpected machine reboots. The `VectorStore.repairCorruptedIndex()` routine catches manifest mismatches, gracefully drops locks, resets the corrupted index directory, and triggers an automatic background re-indexing pass without user intervention.
5. **Intelligent False-Positive Critic Filtering:**  
   By recognizing that smaller 20B models often invert instructions (mistakenly demanding that raw planning tags appear in final narrative prose), Quillbot filters out these inverted hallucinations before presenting issues to the author, preventing confusing UI warnings.

---

### 9.2 Structural Technical Debt & Codebase Bottlenecks

1. **Monolithic Workflow Modules:**  
   - [`src/workflows/writeChapter.js`](file:///f:/quillbot/src/workflows/writeChapter.js) has expanded to **1,621 lines** (~65.5 KB).  
   - [`src/workflows/planChapter.js`](file:///f:/quillbot/src/workflows/planChapter.js) has expanded to **1,537 lines** (~58.8 KB).  
   These modules mix distinct concerns: markdown regex parsing, prompt string construction, interactive Inquirer menu orchestration, file I/O, error handling, and terminal rendering. This tight coupling makes isolated unit testing more difficult and increases maintenance cognitive load.
2. **Hardcoded Ollama Embedding Dimensions:**  
   In [`src/rag/embedder.js`](file:///f:/quillbot/src/rag/embedder.js) and [`src/rag/vectorStore.js`](file:///f:/quillbot/src/rag/vectorStore.js), the embedding model defaults to `embeddinggemma` with 768 dimensions. If a user configures a different embedding model in Ollama (such as `mxbai-embed-large` with 1024 dimensions or `nomic-embed-text`), LanceDB will throw schema mismatch errors unless the dimension parameter is manually configured and the index wiped.
3. **Regex-Bound Markdown Beat Parsing:**  
   The beat parser relies on strict markdown heading structures (`/^### Beat (\d+): (.*?)$/gm`). If an author manually edits a `plan.md` file in Notepad or VS Code and uses alternative formatting (e.g. `## Beat 1` or `### 1. The River Crossing`), the regex will fail to match beats. Relaxed, fuzzy parsing with fallback pattern matching is necessary to prevent silent parsing failures.
4. **Synchronous Cross-Encoder CPU Bottleneck on Large Candidate Pools:**  
   While `Xenova/ms-marco-MiniLM-L-6-v2` is lightweight (~23 MB ONNX), running cross-encoder sequence classification over 20 candidate documents synchronously in Node.js on CPU can introduce a 1.0–2.5 second pause during retrieval. Chunk candidate pools should be dynamically sized based on machine hardware.

---

### 9.3 Resilience, Failure Modes & Edge Cases

| Failure Mode / Edge Case | Current Mitigation in Code | Vulnerability / Residual Risk |
| :--- | :--- | :--- |
| **Windows Console Line-Input Freeze** | `enableStdinProtection()` in `ttyManager.js` prevents pause/cooked mode drop. | Certain third-party terminal emulators (e.g., Mintty/Git Bash) do not fully emulate Win32 console APIs. |
| **LanceDB Table Corruption** | `_isCorruptError()` catches manifest errors and calls `repairCorruptedIndex()`. | High filesystem concurrency or aggressive antivirus scanners can lock files, requiring directory rename fallbacks. |
| **Groq 429 Rate Limits** | `_countdownWait()` reads `retry-after` header and displays a live countdown spinner. | Users on the free tier with 8,000 TPM writing long chapters can experience frequent 15–30s delays. |
| **Unstaged Working Copy Divergence** | The active workspace currently has modified files and untracked navigation code (`navPrompt.js`). | Uncommitted changes must be committed and version-tagged (`v2.0.5beta`) to avoid deployment drift. |
| **Malformed Plan Markdown from Editor** | Fallbacks in `parseBeatsFromPlan()` extract available blocks. | Missing fields (e.g., omitted `Author's Notes`) default to empty strings without warning the author. |

---

### 9.4 Canon Security, Guardrails & Local Privacy

- **Data Privacy:** Quillbot sends outgoing prompts exclusively to the Groq API endpoint. No author data is sent to external vector clouds, analytics trackers, or telemetry servers. All embeddings and vector indices reside in `.quillbot/index/`.
- **Canon Integrity:** The strict XML hierarchy (`<hierarchy_of_truth_rules>`) ensures that established manuscript chapters and `.condensed/` milestone progressions take precedence over earlier Story Bible lore, preventing plot regression.
- **Safety Backups:** Every destructive or generative operation on existing files automatically creates a timestamped copy in `.quillbot/backups/`, ensuring that an accidental overwrite or unwanted AI generation can always be recovered.

---

## 10. Strategic Recommendations & v2.1+ Development Roadmap

### Priority 1: High-Impact Architectural Refactoring (v2.1)
- **Decompose Monolithic Workflows:**  
  Refactor `writeChapter.js` and `planChapter.js` into modular subsystems:
  - `src/parsers/beatParser.js` (Fuzzy markdown parsing, beat schema validation)
  - `src/workflows/chapterEditor.js` (Chapter Edit Mode, full editorial passes)
  - `src/workflows/beatRunner.js` (Single beat generation, anchor slicing, streaming)
- **Dynamic Embedding Vector Dimension Detection:**  
  Modify `embedder.js` to probe the configured Ollama embedding model upon startup and dynamically set the LanceDB vector schema dimension, supporting models with 384, 768, 1024, or 1536 dimensions.

### Priority 2: Enhanced Author Experience & Usability
- **Interactive Chapter Diff Viewer:**  
  When an author chooses `[E]dit` or regenerates a beat, provide a side-by-side or unified terminal diff showing what changed between the draft and previous version.
- **Tolerant Beat Blueprint Parser:**  
  Implement a tolerant markdown parser that recognizes varied heading formats (`### Beat 1`, `### 1.`, `## Beat 1:`) and automatically normalizes them to canonical schema.
- **Configurable Cross-Encoder Batching:**  
  Expose a `rag.rerankerBatchSize` config option and utilize WebAssembly SIMD optimizations when available to minimize CPU latency during retrieval.

---

## 11. Author & Developer Quickstart Guide

### Prerequisites
1. **Node.js:** `>= 20.0.0`
2. **Ollama:** Installed and available on system `PATH` (running `ollama pull embeddinggemma` is recommended, though Quillbot will attempt to auto-pull if missing).
3. **Groq API Key:** Free API key from [console.groq.com](https://console.groq.com).

### Installation & Global Setup
```bash
# 1. Clone repository
git clone <repo-url> quillbot
cd quillbot

# 2. Install dependencies
npm install

# 3. Link globally for system-wide execution
npm link

# 4. Run automated test suite
npm test
```

### Initializing a New Novel Project
```bash
# Navigate to your novel workspace
mkdir my-novel && cd my-novel

# Launch Quillbot
quillbot
```

1. **Setup Wizard:** Enter your Groq API key, project title, and literary style preferences.
2. **Seed World Canon (`/init`):** Paste your story synopsis. Quillbot drafts 4 foundational Story Bible files (`characters.md`, `world-and-lore.md`, `locations.md`, `plot-overview.md`).
3. **Plan Chapter 1 (`/plan 1`):** Select your planning creativity level (`balanced` recommended). Quillbot drafts structured beats with inline dialogue tags.
4. **Write Chapter 1 (`/write 1`):** Watch prose stream beat-by-beat. Review each beat using hotkeys:
   - Press **`A`** to Accept and advance.
   - Press **`R`** to Retry with revision feedback.
   - Press **`F`** to auto-fix Continuity Critic findings.
   - Press **`E`** to open and edit in Notepad / external editor.
   - Press **`Esc`** at any input prompt to step back without canceling the session.
5. **Compile Manuscript (`/export`):** Export clean, publication-ready Markdown or text manuscripts with word count summaries.
