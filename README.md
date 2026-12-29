# Quillbot — AI Novel-Writing CLI & Local 3-Pane Web IDE

> **Write long-form fiction with Story Bible canon, 100% local Hybrid RAG, deterministic beat-by-beat drafting, and an agent that learns your exact prose taste — from your terminal or a local Obsidian-style 3-pane Web IDE.**

![Quillbot Web IDE in Vesper Dark](docs/media/ide-vesper-dark.png)

---

## 20-Second Product Intro (With Voiceover & Music)

Click the animated preview below to watch/play the **20-second 1080p product-launch video** ([`docs/media/quillbot-intro.mp4`](docs/media/quillbot-intro.mp4)) with energetic narration and an upbeat 124 BPM synth-pop score:

[![Watch the 20-second Quillbot Intro Video (with voice & music)](docs/media/quillbot-intro-preview.gif)](docs/media/quillbot-intro.mp4)

> **Tip:** On GitHub, clicking the preview opens [`docs/media/quillbot-intro.mp4`](docs/media/quillbot-intro.mp4) directly. Locally, open [`docs/media/quillbot-intro.mp4`](docs/media/quillbot-intro.mp4) in any media player for full 1080p audio + video.

### 45-Second Instagram Reel (`9:16` Vertical — v3.2 Showcase)
Built for Instagram Reels & Stories (`1080×1920`, 30 FPS) featuring **live v3.2 Web IDE captures** (compact 2×2 Story Bible grid, Character popup, Chapter Wizard, `Ctrl+P` Content + Hybrid RAG Search, Dark→Light diagonal wipe), custom 124 BPM upbeat synth-pop score, SFX, kinetic captions, and **Emma Bright** voiceover ([`docs/media/quillbot-instagram-reel.mp4`](docs/media/quillbot-instagram-reel.mp4)):

[![Watch the 45-second Quillbot Studio Instagram Reel](docs/media/quillbot-instagram-reel-preview.gif)](docs/media/quillbot-instagram-reel.mp4)

---

## Why Quillbot?

Most AI writing tools either hallucinate plot twists mid-chapter, forget established character details after 10,000 words, or upload your manuscript to third-party vector clouds. **Quillbot** treats novel writing as an architectural craft:

- **Dual Interface — One Shared Brain:** Work in the distraction-free **Terminal CLI REPL** (`quillbot`) or launch the **3-Pane Web IDE** (`quillbot ui`). Both run the exact same workflows, Story Bible, and local RAG index.
- **100% Local Hybrid RAG (Zero Cloud Vector Lock-In):** Your manuscript, Story Bible, and notes are chunked locally, embedded via **Ollama** (`embeddinggemma`, with automatic dimension probing), searched via **LanceDB** (Vector + BM25 Full-Text with Reciprocal Rank Fusion), and reranked on your CPU by a local ONNX cross-encoder (`Xenova/ms-marco-MiniLM-L-6-v2`).
- **Permanent Zero-Invention Engine:** Planning runs deterministically (`balanced`, temp `0.1`) and prose generation is locked to `0.3` temperature under a strict zero-hallucination directive — Quillbot never invents unrequested characters, props, or plot twists.
- **4-Tier Hierarchy of Truth:** Established manuscript chapters & `.condensed/` progress override earlier baseline lore, while **Author's Original Notes** override learned taste and AI instructions.
- **Dual-Scope Author Taste Learning:** Every substantial prose edit (`chapter.md`), review `[E]dit`, or `[R]etry` feedback updates `.quillbot/author-taste.md` under isolated `Writing Taste` and `Planning Taste` profiles — complete with your last 3 categorized `Before -> After` craft lessons.
- **Pre-Review Continuity Critic:** Every drafted beat is audited before you see it against a 4-point checklist (`Plan Followed`, `Author Vision`, `Instructions`, `Grammar & Spelling`) with targeted `[F]ix` selection.
- **Inline `@` & `#` Tag Linking + Knowledge Graphs:** Tag Story Bible entries, files, headings, and line numbers directly inside prose and plans (`@Varun`, `@[Young Man (Protagonist)]`, `@story-bible/characters.md#12`, `#12`) with live `@`/`#` autocomplete, clickable pills everywhere (Editor, Preview, Chapter Wizard, Chat, Review Cards, Story Bible Graph, Memory Graph), dashed amber unresolved-tag warnings, deterministic RAG query expansion, and strict `chapter.md` anti-leak enforcement.
- **Opt-In Targeted Ripple Updates (Add / Delete / Migrate):** Adding or deleting a character/location offers anchor-verified, one-file-at-a-time red/green diff review across related Story Bible files (recursive hops up to depth 3, read-only chapter/plan warnings on delete, zero whole-file regeneration), plus a 0-token **Convert to `@tags`** migration in the Story Bible Graph.
- **Free & Paid Groq Tier Friendly:** Works seamlessly on Groq's Free Tier (with automatic rate-limit probing, live daily usage percentage bar, and countdown backoff) or Paid/Developer tiers (zero cooldowns, `high` reasoning effort, and `story-bible/references/` ingestion).

---

## Visual Tour

### 1. 3-Pane Web IDE & Obsidian-Style Inline Live Preview (`Vesper Dark`)
Write directly in CodeMirror 6 with **Inline** live preview (formatting syntax hides off your cursor line, `<!-- BEAT N -->` markers become clean pills), a Markdown toolbar, Focus Mode, Beat Jump Pills, live RAG status indicators, and `@file` / `/` chat context.

![3-Pane Web IDE in Vesper Dark](docs/media/ide-vesper-dark.png)

### 2. Split Plan View & Beat Blueprints
Inspect raw Markdown beat blueprints side-by-side with rendered previews, `## Author's Original Notes`, and explicit inline dialogue tags (`Maren to Vance (low, steady): "..."`).

![Split Plan View](docs/media/ide-split-plan.png)

### 3. Notion Light Theme & Dual-Scope Author Taste Profile
Switch effortlessly between **8 built-in themes** (4 Dark: `Vesper Dark`, `GitHub Dark`, `Obsidian Dark`, `Nord Night`; 4 Light: `Daylight`, `Warm Paper`, `GitHub Light`, `Notion Light`) and inspect what Quillbot has learned in `.quillbot/author-taste.md`.

![Notion Light Theme and Author Taste Profile](docs/media/ide-notion-light.png)

### 4. Terminal CLI REPL & Continuity Critic Review Gate
Prefer pure terminal speed? Run `quillbot` in any novel folder for `/` fuzzy command menus, `2-stage Esc` step-back navigation, Windows TTY freeze protection, and single-keystroke `[A/R/E/F/P]` beat review gates.

![Terminal CLI REPL with Continuity Critic](docs/media/cli-terminal.png)

### 5. Workspace Settings & One-Click Clean Manuscript Export
Tune models, Groq tier, reasoning effort, Continuity Critic, and Author Taste Learning in Settings (`/config`), and compile clean `.md` or `.txt` manuscripts (single chapter, range like `1-3`, or full novel with optional `* * *` scene breaks) in Export (`/export`).

| Settings (`/config`) | Export (`/export`) |
| :---: | :---: |
| ![Workspace Settings Modal](docs/media/ide-settings-modal.png) | ![Export Manuscript Modal](docs/media/ide-export-modal.png) |

---

## Prerequisites & Quickstart

### Prerequisites
1. **Node.js `>= 20.0.0`**
2. **Ollama** installed locally ([ollama.com](https://ollama.com)) — Quillbot auto-starts Ollama and pulls `embeddinggemma` if missing (or run `ollama pull embeddinggemma` beforehand).
3. **Groq API Key** — free or pay-as-you-go from [console.groq.com](https://console.groq.com).

### Installation
```bash
# 1. Clone the repository
git clone <repo-url> quillbot
cd quillbot

# 2. Install backend, CLI & Web IDE dependencies and build the frontend
npm run setup

# (Or step-by-step:)
# npm install
# npm run ui:install
# npm run ui:build

# 3. Link `quillbot` globally
npm link
```

### Launch in Any Novel Directory
```bash
mkdir my-novel && cd my-novel

# Option A: Launch the 3-Pane Web IDE (opens http://127.0.0.1:4173)
quillbot ui

# Option B: Launch the Interactive Terminal CLI REPL
quillbot
```

> **Tip:** You can also point the Web IDE at another folder without `cd`:
> ```bash
> quillbot ui --dir /path/to/my-novel --port 4173 --no-open
> ```

---

## Step-by-Step Novel Walkthrough (With Examples)

### Step 1: Configure Your Studio (`/config`)
On first launch, Quillbot's onboarding wizard probes your Groq API key to detect your plan tier (`Free` vs. `Paid/Developer`), saves your preferred models (`openai/gpt-oss-120b` for planning/prose, `openai/gpt-oss-20b` for critic/condensing/taste), and generates an AI-sharpened prose guide under 100 words in `.quillbot/instructions.md`.

Example `.quillbot/instructions.md`:
```markdown
# The Salt Cartographer — Literary Prose & Pacing Instructions

## Author Writing Style Preferences & Enhanced Prose Guide
### Author Stated Preferences (Original Instructions — Higher Precedence):
Close third-person limited, tactile maritime realism, restrained dialogue with physical subtext.

### AI-Enhanced Literary Prose Specification (Global Stylized Instructions < 100 words):
Write in close third-person limited, past tense. Ground tension in physical action,
maritime textures, and clipped dialogue. Ban melodramatic adjectives and explicit exposition.
```

---

### Step 2: Seed Your Story Bible (`/init`)
Run `/init` — or paste your story synopsis when creating a new project in the Desktop Library Hub (saved to `.quillbot/config.json` whether or not auto-launch is checked). Checking **"Immediately launch Story Bible generation"** runs `/init` automatically as soon as the IDE opens; otherwise running `/init` later prefills your saved synopsis into the chat input so you can submit it as-is or edit it first.

Quillbot asks clarifying questions one-by-one directly inside the conversation (`Story Question` cards with **Skip**, **Skip All**, and **Open All in Editor**) so it never guesses missing lore, and scaffolds **4 Tier 1 canon files** inside `story-bible/`:
- `story-bible/plot-overview.md`
- `story-bible/characters.md`
- `story-bible/locations.md`
- `story-bible/world-and-lore.md`

In the Web IDE's **STORY BIBLE** explorer, `characters.md` and `locations.md` are displayed as collapsible **`Characters`** and **`Locations`** headings listing each individual entry. Click **`+`** next to either heading to generate a new character or location via an LLM popup (preview, edit, regenerate, approve & save into `characters.md` / `locations.md`), or click any entry to open a focused single-entry editor tab (with rename-safe saving, hover delete with backup, and an **Open full file** button).

Paid-tier users can also ingest research notes and worldbuilding documents directly into `story-bible/references/`.

Example `story-bible/characters.md`:
```markdown
## Maren Solis
- **Role:** Harbour cartographer for the Outer Shoals Guild.
- **Traits:** Left-handed; ink-stained knuckles; carries a brass-hinged sounding lead.
- **Motivation:** Recover her brother's hydrographic ledger from Black Reef Beacon.
```

---

### Step 3: Plan Chapter 1 Beat-by-Beat (`/plan 1`)
Run `/plan 1` (or `/plan 1 2` to edit Beat 2, or `/plan 1 add` to append a new beat).

Quillbot asks for your **Chapter Events / Outline** and **Author Instructions**, then builds sequential numbered beats in `project/chapter-01/plan.md`. Your original instructions are preserved untouched in `Author's Original Notes` so they always outrank AI phrasing:

```markdown
# Chapter 1: The Sounding Line

## Chapter Summary
Maren meets Captain Vance at Lowhaven Quay before dawn to cast off before Warden Pell's tally.

## Author's Original Notes
Keep Maren's brother's name unspoken in Beat 1; let the stamped brass case carry the history.

## Beats

### Beat 1: Low Tide at Pier Four
- **Characters:** Maren Solis, Captain Tarek Vance
- **Setting:** Lowhaven Quay, Pier Four, before sunrise
- **Beat Outline:**
1. Maren kneels beside the mooring bollard and checks the splice on the bowline before Vance boards.
2. Vance sets a tin oilskin satchel on the gunwale and tests the wind with a wet thumb.
3. Maren to Vance (low, steady): "Slack water won't hold past six bells."
4. Vance to Maren (curt): "Then stow the vellum below before the excise bell rings."
- **Author's Notes:** Establish their working rhythm through physical tasks.
- **Beat Instructions:** Focus on cold basalt, creaking hemp, and muted lantern light.
```

> **Dialogue Tag Tip:** Writing `Speaker to Listener (delivery cue): "Line"` in your plan tells Quillbot *who* speaks *to whom* and with *what subtext*, while the **Anti-Bracket Prose Rule** guarantees raw tags never leak into your manuscript.

---

### Step 4: Write & Audit Prose Beat-by-Beat (`/write 1` or Chapter Wizard)
In the Web IDE, clicking **`+`** next to **MANUSCRIPT** (or the wand icon on an existing chapter) opens the **Chapter Wizard** window (with **Minimize to Corner Pill** so you can inspect Story Bible files while typing):
1. **Multi-Page Outline & Background Planning Queue:** Fill in the Chapter Name, summary, and author notes, then click **Plan Next Beat** to outline Beat 1, Beat 2, etc. Each page queues LLM plan generation sequentially in the backend respecting Groq rate limits and Free-tier cooldowns while you keep typing.
2. **Finish Plan, Clarifications & Structured Review:** Clicking **Finish Chapter Plan** waits only for remaining queued jobs, displays generated clarifying questions inside the same modal with 3–4 clickable options (one marked **(Recommended)**, nothing pre-selected, editable textarea for custom answers; answers append to `plan.md`), and opens structured beat-by-beat Plan Review cards with inline edit, Plan Critic badges, and per-beat Regenerate.
3. **1-Beat-Ahead Prefetching Writer:** Clicking **Approve & Start Writing** saves `plan.md`, condenses beat plans into `.condensed/`, and begins beat-by-beat prose drafting inside the modal. As soon as Beat `N` finishes drafting, **Beat `N+1` automatically prefetches in the background** (using Beat `N`'s draft tail and an in-memory provisional summary — never writing unverified drafts to `.condensed/`). If you edit or retry Beat `N`, Beat `N+1` displays a continuity warning with one-click **Regenerate** / **Keep Draft**. Accepting each beat commits `chapter.md` and canon-verified `.condensed/` entries; accepting the final beat generates `summary.md`, updates `.condensed/story-so-far.md`, and syncs LanceDB.

Prefer chat or terminal? Run `/write 1` (or target a specific beat with `/write 1 2`). For each beat, Quillbot assembles:
1. Your **Style & Original Notes** + **Learned Author Taste**
2. Relevant **Story Bible** & **Condensed Horizon** chunks from Local Hybrid RAG
3. The **last 350 words** of Beat `N-1` (plus the **first 150 words** of Beat `N+1` as a downstream anchor when rewriting an earlier beat!)

Before showing the draft, the **Continuity Critic** runs a 4-point check. You then review via single-keystroke hotkeys (CLI) or interactive cards (Web IDE):
- **`[A]ccept`** — Commits the beat to `project/chapter-01/chapter.md` under `<!-- BEAT N -->` and condenses facts, dialogue, and sensory anchors into `.condensed/`.
- **`[R]etry`** — Regenerates the beat with your revision notes (and teaches `.quillbot/author-taste.md`).
- **`[F]ix`** — Lets you select specific Continuity Critic issue numbers (e.g. `1 3` or `all`) to repair automatically.
- **`[E]dit`** — Opens the draft in the Web IDE Center Editor (with **Compare Diff**!) or your CLI `$EDITOR` / Notepad.
- **`[P]ause`** — Saves progress safely and returns to the prompt.

---

### Step 5: Let Quillbot Learn Your Craft (`.quillbot/author-taste.md`)
Whenever you make a substantial edit to `chapter.md` in the Web IDE (`>= 12` changed words, debounced 20s after saving), edit a draft at a review gate, or give `[R]etry` feedback, Quillbot distills *why* you changed it into `.quillbot/author-taste.md`:

```markdown
## Writing Taste
### Learned Taste Profile
#### Prose, Diction & Dialogue Taste
- Keep dialogue spare and unsentimental; omit adverbial speech tags in favor of physical beats.

### Edit Lessons Log
#### [2026-12-10] project/chapter-01/chapter.md
- **Trying to Achieve:** Sharpen opening dock tension without melodrama.
- **Taste Lesson:** Anchor unease in tactile handwork and clipped verbal exchanges.
- **Exact Changes:**
  - **[Imagery]** Before: The ominous gray sea whispered dark secrets against the rotting pier. -> After: Cold brine slapped the green pilings, leaving salt rime along the iron cleats.
  - **[Dialogue]** Before: "I don't think we should go out tonight," Mira said nervously. -> After: "Tide's wrong." Mira kept her thumb on the brass clasp.
```

Your **Planning Taste** (`## Planning Taste`) and **Writing Taste** (`## Writing Taste`) stay strictly isolated so prose phrasing rules never pollute scene outlines, and only your **last 3 diff-backed exact changes** are injected into active writing prompts alongside semantic RAG recall of older lessons.

---

### Step 6: Export Your Manuscript (`/export`)
Compile publication-ready manuscripts into `exports/` with all `<!-- BEAT N -->` comments and placeholder headers stripped:

```bash
/export all                     # Full novel -> exports/<title>-manuscript.md
/export 1-3                     # Chapters 1 to 3 -> exports/<title>-ch1-3.md
/export 2 txt                   # Single chapter plain text -> exports/<title>-chapter-02.txt
/export all --scene-breaks      # Insert `* * *` dividers between beats
```

---

## Use Cases

| Use Case | How Quillbot Solves It |
| :--- | :--- |
| **1. Multi-Book & Long-Form Novelists (50k–150k+ words)** | Prevents mid-book amnesia without blowing context limits using `.condensed/story-so-far.md`, per-chapter `.condensed/chapters/chapter-XX/` 3-facet memory (Facts, Dialogue, Sensory Anchors), and 350-word tail + 150-word downstream anchors. |
| **2. Disciplined Outliners Who Hate Plot Drift** | Locks planning to `0.1` (`balanced`) and prose to `0.3` with a Permanent Zero-Invention Directive. You approve every beat blueprint (`plan.md`) before a single word of prose is drafted. |
| **3. Voice-Driven Authors Polishing Prose** | Write and revise directly in Obsidian-style **Inline** Live Preview or `DiffMergeView`. Quillbot learns your exact vocabulary, rhythm, and dialogue habits into `.quillbot/author-taste.md` (`Dialogue`, `Imagery`, `Prose`, `Pacing`, `Action`). |
| **4. Worldbuilders & Historical / Sci-Fi Writers (Paid Tier)** | Drop technical manuals, historical timelines, or deep lore dossiers into `story-bible/references/`. Hybrid RAG (Vector + BM25 + ONNX Reranker) cites exact files directly in chat with one-click file opening. |
| **5. Mid-Draft Continuity Auditing & Brainstorming** | Highlight lines in the Web IDE editor (`Sel L12-L24`), `@mention` a chapter or plan file (`project/chapter-XX/chapter.md` or `plan.md`), or ask `/bible` questions like *"Does Beat 2 contradict Warden Pell's motive?"* — answered strictly from indexed canon. |
| **6. Privacy-First & Free-Tier Authors** | Embeddings, LanceDB indices, cross-encoder reranking, and backups all stay 100% on your disk. Works smoothly on a free Groq key with automatic cooldown timers and a live `Daily Usage Left` meter. |

---

## Web IDE Features & Keyboard Shortcuts

- **4 Editor View Modes + Diff:** `Source` (syntax-highlighted Markdown), `Inline` (Obsidian-style live preview + formatting toolbar + Focus Mode), `Preview` (clean rendered prose), `Split` (side-by-side Markdown + Preview), and `Diff` (side-by-side merge view for review edits & external disk conflicts).
- **Beat Jump Pills (`BeatBar`):** One-click navigation to any beat inside `plan.md` or `chapter.md` with per-beat word counts.
- **Left Explorer Bottom Dock:** `STORY BIBLE` displays a compact **2×2 grid** (`Characters`, `Locations`, `Plot Overview`, `World & Lore`, plus any custom files/folders you add) above collapsible **`MEMORY`** (formerly `CONDENSED HORIZON`) and **`PROSE DIRECTIVES`** sections. The dock hugs its visible contents tightly at the bottom and grows as sections expand (drag the handle to resize; double-click to auto-fit).
- **Inline `@` & `#` Tags, Clickable Pills & Autocomplete:** In non-chapter files (`story-bible/`, `plan.md`, `summary.md`, `.condensed/`), type `@` to autocomplete characters, locations, lore, or files, or `#` (e.g. `@story-bible/characters.md#12`) to jump straight to headings, `BEAT N` markers, or exact lines. Tags render as clickable pills across **Inline** Live Preview, **Preview**, **Chapter Wizard** (Foundation, Beat plans, Critic notes — auto-minimizing on click), **Chat**, **Review Cards**, **Story Bible Graph**, and **Memory Graph** (`Ctrl/Cmd + Click` in Source mode). Unresolved tags show a dashed amber warning border. Manuscript prose in `chapter.md` stays completely clean (checked deterministically by the Continuity Critic).
- **Story Bible Graph & Memory Graph:** Click the **Network** icon next to **STORY BIBLE** to open the interactive knowledge graph powered by inline `@tags` and natural relationship sentences (e.g. `@Varun is mother of @Mira`), with layout persistence, red/green diff Add/Remove link previews, Delete Entry ripple cleanup, and a **0-token `Convert to @tags`** migration that deterministically removes legacy OKF/`[[...]]` lines, fixes partial tags, and strips unresolved `@words`. The **Memory** graph links condensed beats deterministically to **both** `@Character` and cyan `@Location` nodes.
- **Opt-In Ripple Updates & Missing Entity Quick-Add:** Adding or deleting a character/location offers opt-in, anchor-verified, one-file-at-a-time red/green diff updates across related Story Bible files (respecting Free/Paid scope, cooldowns, backups, and `mtimeMs` guards, with recursive depth-3 hops and read-only `chapter.md`/`plan.md` warnings on delete). Missing characters/locations detected during planning or inside the Chapter Wizard show **Quick Add** and **Dismiss** actions persisted in `.quillbot/ignored-entities.json`.
- **Global Search & Quick Open (`Ctrl+P`):** The centered TopBar search bar searches **files, `Characters`/`Locations` entries, exact text lines**, and **zero-token local Hybrid RAG** (Ollama + LanceDB Vector/BM25 RRF + ONNX CrossEncoder reranker), with `All / Files / Content / RAG` filter chips, an `Include Exports & Archives` toggle, optional **Smart Rewrite** (20B LLM query improver), and direct line/beat/entity jump on click.
- **Context-Aware Chat Composer:** Toggle `Active: <file>`, auto-attach editor text selections (`Sel L10-L22`), `@mention` chapter/plan files (`project/chapter-XX/(chapter|plan).(md|txt)`), or type `/` for instant command autocomplete.
- **Session Management:** Create `/new` sessions (auto-archived to RAG-indexed Markdown), `/archive`, or `/load` past brainstorming sessions from the header dropdown.
- **Safety Backups:** Every file save or deletion creates a timestamped snapshot in `.quillbot/backups/`.

### Keyboard Shortcuts
| Shortcut | Action |
| :--- | :--- |
| `Ctrl/Cmd + P` | Quick Open fuzzy file finder |
| `Ctrl/Cmd + S` | Save active file (creates backup, syncs RAG, triggers debounced taste learning) |
| `Ctrl/Cmd + B` | Toggle left Novel Explorer sidebar |
| `Ctrl/Cmd + J` | Toggle right Quillbot Agent sidebar |
| `Space` | Skip active cooldown timer (Paid tier, outside text inputs) |
| `Esc` (CLI) | Stage 1 clears current input line; Stage 2 steps back cleanly |

---

## Complete Command Reference

### Terminal Entrypoint (`bin/quillbot.js`)
```bash
quillbot                          # Launch interactive terminal REPL in current directory
quillbot ui                       # Launch 3-Pane Web IDE on http://127.0.0.1:4173
quillbot ui --port 4200           # Custom port
quillbot ui --dir ./my-novel      # Target a specific novel directory
quillbot ui --no-open             # Start server without auto-opening browser
quillbot --web                    # Alias for `quillbot ui`
quillbot --version | --help       # Print version or CLI usage
```

### Slash Commands (REPL & Web IDE Chat)
| Command | Syntax | Purpose |
| :--- | :--- | :--- |
| `/init` | `/init [synopsis]` | Seed `story-bible/` canon files from a synopsis |
| `/bible` | `/bible [query \| save \| create \| edit \| delete \| list]` | Query or manage Story Bible lore (with opt-in add/delete ripple) |
| `/plan` | `/plan [chapter] [beat \| add] [guidance]` | Plan full chapter, revise one beat, or add a beat |
| `/write` | `/write [chapter] [beat] [notes]` | Draft or edit prose beat-by-beat (`Full Beat`, `Step-by-Step`, or `Skeleton First`) with Continuity Critic |
| `/butterfly` | `/butterfly [chapter] [beat] [plan]` | Run Butterfly Engine outward-ripple continuity audit across `.condensed/` beats |
| `/export` | `/export [chapter \| range \| all] [txt] [--scene-breaks]` | Compile clean `.md` or `.txt` manuscripts |
| `/sync` | `/sync` | Incremental SHA-256 sync to LanceDB + BM25 rebuild |
| `/status` | `/status` | View active chapter/beat, tracked files, chunk count & quota |
| `/config` | `/config` | Run configuration wizard (CLI) or open Settings modal (Web IDE) |
| `/new` | `/new` | Archive active chat and start a fresh session |
| `/load` | `/load` | Restore an archived session |
| `/archive` | `/archive` | Explicitly archive current session |
| `/help` | `/help` | Show command reference |
| `/exit` | `/exit` | Cleanly close watchers, LanceDB, and exit CLI |

*(Typing any plain message without `/` queries your entire novel workspace via Hybrid RAG.)*

---

## Novel Workspace Directory Structure

```text
my-novel/
├── .quillbot/
│   ├── config.json             # Groq API key, tier, models, Ollama settings, critic & taste toggles
│   ├── instructions.md         # Global POV, tense, and AI-enhanced style guide
│   ├── author-taste.md         # [Tier 4] Learned Writing & Planning Taste + exact edit diffs
│   ├── state.json              # File SHA-256 hashes, active chapter/beat, daily usage
│   ├── ignored-entities.json   # Dismissed missing character/location Quick-Add hints
│   ├── bible-graph-layout.json # Saved Story Bible Graph node positions
│   ├── memory-layout.json      # Saved Memory Graph node positions
│   ├── backups/                # Automatic timestamped backups
│   └── index/                  # Local LanceDB vector & BM25 tables
├── story-bible/                # [Tier 1] characters.md, locations.md, world-and-lore.md, plot-overview.md, references/
├── .condensed/                 # [Tier 2] story-so-far.md + per-chapter 3-facet summaries
├── project/                    # [Tier 2] chapter-XX/{plan.md, chapter.md, summary.md}
├── conversations/              # [Tier 3] current.json + archive/
├── exports/                    # Clean compiled manuscripts (.md / .txt)
└── logs/                       # conversations.log audit trail
```

### Free Tier vs. Paid / Developer Tier
| Capability | Free Tier | Paid / Developer Tier |
| :--- | :--- | :--- |
| **Core Story Bible (`characters`, `locations`, `world-and-lore`, `plot-overview`)** | Indexed (Tier 1) | Indexed (Tier 1) |
| **Custom Subfolders & `story-bible/references/`** | Omitted from RAG (badged `Paid` in Explorer) | Fully indexed & uploaded via UI/CLI |
| **Reasoning Effort** | `low` / `medium` (`high` for clarifying Qs) | `low` / `medium` / `high` |
| **Generation Cooldown** | 45s default cooldown (live timer) | `0s` (or skippable with `Space`) |

---

## Development & Troubleshooting

### NPM Scripts
```bash
npm start           # Launch CLI REPL
npm run ui          # Launch built Web IDE server
npm run ui:dev      # Concurrent backend + Vite HMR dev server (port 5173)
npm run ui:install  # Install Web IDE frontend dependencies (`web/node_modules`)
npm run ui:build    # Type-check & build `web/dist/`
npm run desktop:build # Build Web IDE + package Windows NSIS & portable installers (`dist/`)
npm run setup       # One-step install (backend + Web IDE) and frontend build
npm test            # Run all 43 Node test files (278 tests, 30s per-test timeout)
```

### Common Troubleshooting
- **Web IDE shows "Quillbot Web IDE bundle not built yet":** Run `npm run ui:build` from the repository root, then restart `quillbot ui`.
- **Ollama connection warning or slow first retrieval:** Ensure Ollama is installed and running (`ollama serve`). On first retrieval, the local ONNX reranker (`Xenova/ms-marco-MiniLM-L-6-v2`, ~23 MB) caches locally; subsequent queries run immediately on CPU.
- **Changed Ollama embedding model:** Quillbot auto-detects vector dimensions on startup and resets/re-indexes LanceDB cleanly if dimensions change. You can also run `/sync` anytime.
- **Want to verify architecture internals?** See [`project.md`](project.md) for the complete technical specification, Mermaid data-flow diagrams, and subsystem analysis.
