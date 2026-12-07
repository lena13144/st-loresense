# LoreSense (`st-loresense`)

**Zero-Vector, Context-Aware Semantic Worldbook Trigger for SillyTavern** · Sibling project to [LoreCodex](https://github.com/lena13144/lorecodex).

Reads native SillyTavern World Info (`worldbook.json` and Character Card V2) directly in the browser with zero external runtime dependencies and zero vector database maintenance.

## Why LoreSense?

| Approach | Subtext / Metaphor Recall | Anti-OOC Vibe Gating | Added TTFT | Extra Cost / Turn | Maintenance |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Native ST Keywords** | Weak (missed keyword = 0 hits) | None | 0ms | \$0 | Endless synonyms & regexes |
| **Vector RAG** | Mediocre (lossy compression) | Weak | 0.3–0.8s | Re-embed on edits | Stale vector DB overhead |
| **Agentic Worldbook** | Strong | Strong | 4–12s | High (multi-turn LLM) | JSON/tool-call fragility |
| **LoreSense** | **Strong (full-catalog Rerank/Decision)** | **Strong (`vibe` hard veto)** | **0.6–1.5s** | **Tiny (or \$0 local)** | **Zero indexing, drop-in** |

## Key Engineering Highlights

- **No Keyword Gatekeeping**: In `rerank`, `decision`, or `hybrid` modes, every active green-dot entry is evaluated semantically. Exact keyword hits act as a boost, never a barrier.
- **Whole-Entry Injection, Zero Truncation**: Never slices individual worldbook entries mid-sentence and imposes no artificial small entry count cap—relevant entries are injected verbatim up to a generous safety ceiling (`16k / 32k / Unlimited`).
- **0-LLM Runtime + One-Time Skill Builder**: Runs with zero generative LLM calls per turn (full-catalog Decision 3D gating); optionally uses a sidecar LLM offline to incrementally build & cache concise Skill summaries (`description` + `triggerWhen`) for plain worldbooks.
- **Prompt Cache Protection**: Injects dynamic entries at `Depth 3` by default so your main model's System Prompt KV Cache stays intact.
- **Resilient Runtime**: 8s timeout circuit breaker (silent fallback to local lexical + BM25F), Decision-first `auto` mode, native `ACU_SKILL_META` support + incremental LLM Skill builder, automatic skipping of external DB/machine-ID entries, Decision multi-key round-robin & instant 429 failover, 0ms Swipe cache (preserves `sticky`/`cooldown` on regenerations), `NOT_ANY` hard guardrails, and ReDoS-safe regex handling.

## Install in SillyTavern

Paste the repository URL into SillyTavern's **Install Extension** dialog:

```text
https://github.com/lena13144/st-loresense
```

## Quick Verification

```bash
# Run the 17-scenario automated test suite (Node.js 18+, zero deps)
node tests/run_tests.mjs

# Preview the interactive UI & side-by-side comparison demo
python3 -m http.server 8765
# Open http://127.0.0.1:8765/ui/preview.html
```
