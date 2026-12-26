# LoreSense (`st-loresense`)

**Zero-Vector, Context-Aware Semantic Worldbook Trigger for SillyTavern** · Sibling project to [LoreCodex](https://github.com/lena13144/lorecodex).

Reads native SillyTavern World Info (`worldbook.json` and Character Card V2) directly in the browser with zero external runtime dependencies and zero vector database maintenance.

## Why LoreSense?

| Approach | Subtext / Metaphor Recall | Anti-OOC Vibe Gating | Added TTFT | Extra Cost / Turn | Maintenance |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Native ST Keywords** | Weak (missed keyword = 0 hits) | None | 0ms | \$0 | Endless synonyms & regexes |
| **Vector RAG** | Mediocre (lossy compression) | Weak | 0.3–0.8s | Re-embed on edits | Stale vector DB overhead |
| **Agentic Worldbook** | Strong | Strong | 4–12s | High (multi-turn LLM) | JSON/tool-call fragility |
| **LoreSense** | **Strong (full-catalog graded Decision)** | **Strong (vibe gating + two-stage crossfire)** | **0.6–1.5s** | **Tiny (or \$0 local)** | **Zero indexing, drop-in** |

## Key Engineering Highlights

- **No Keyword Gatekeeping**: In Decision mode, every active green-dot entry is scored semantically via compact scan cards with UnivR2 graded single-question scoring—and when entries span multiple batches, a second-stage head-to-head crossfire pass rescores finalists together.
- **Whole-Entry Injection, Unlimited by Default**: Never slices individual worldbook entries mid-sentence and imposes no artificial entry count cap—relevant entries above the threshold (default `0.55`) are injected verbatim, with total character ceiling defaulting to `0` (unlimited; optional `16k / 32k` in Advanced settings).
- **0-LLM Runtime + One-Time Skill Builder**: Runs with zero generative LLM calls per turn (full-catalog Decision gating); optionally uses a sidecar LLM offline to incrementally build & cache concise Skill V2 summaries (`description` + `triggerWhen`) for plain worldbooks.
- **Prompt Cache Protection**: Injects dynamic entries at `Depth 3` by default so your main model's System Prompt KV Cache stays intact.
- **Resilient Runtime**: Unlimited timeout by default (`timeoutMs: 0`; optional ms circuit breaker with silent fallback to local lexical + BM25F), Decision-first `auto` mode with automatic endpoint schema negotiation, native `ACU_SKILL_META` support + incremental LLM Skill builder, automatic skipping of external DB/machine-ID entries, Decision multi-key round-robin & instant 429 failover, 0ms Swipe cache (preserves `sticky`/`cooldown` on regenerations), `NOT_ANY` hard guardrails, and ReDoS-safe regex handling.

## Install in SillyTavern

Paste the repository URL into SillyTavern's **Install Extension** dialog:

```text
https://github.com/lena13144/st-loresense
```

## Quick Verification

```bash
# Run the 21-scenario automated test suite (Node.js 18+, zero deps)
node tests/run_tests.mjs

# Preview the interactive UI & side-by-side comparison demo
python3 -m http.server 8765
# Open http://127.0.0.1:8765/ui/preview.html
```
