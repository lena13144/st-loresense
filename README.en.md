# LoreSense for SillyTavern

LoreSense supplements World Info with aliases, title and body search, cached summaries and up to two hops of references. Configure a Decision, rerank or OpenAI-compatible chat service under **设置 → 检索服务** before searching. No vector store is required. [中文说明](README.md)

## Setup

Starting in 0.2.7, open **书架** and explicitly select the entries to use. Nothing is preselected, including on upgrade from book-level settings, import or restore. The selection is saved by book ID and entry UID across chats. Select all, invert or clear within one book or across the shelf. A search limits these actions to all matching entries, including unexpanded pages. New UIDs stay unchecked. Only checked entries are eligible for retrieval, reuse, prompt injection and manual Skill generation. Unchecked native entries remain under SillyTavern control.

Auto mode tries configured services in order (Decision, rerank, chat). If no service is configured or all attempts fail, LoreSense skips injection and leaves World Info scanning to SillyTavern. Upgrading from the old offline mode pauses automatic retrieval until you enable it. Old offline selections are discarded. Books and chat mutes remain available. Manual preview sends a request even when automatic retrieval is paused.

Enable **本聊天持续复用** under **试查** or expand the result above the message box and click **开启持续复用**. This chat keeps its last retrieval across retries and new turns until you turn the switch off. If no result exists, the next generation searches once. Preview runs separately and can incur charges. Edited, removed, muted or ineligible entries are skipped. Native activation and constant entries still follow their usual rules. Switch off to search again on the next generation. The setting and references persist per chat when IndexedDB is available.

**结合本轮回复角色检索** in **设置** identifies the responding character separately from the dialogue. Online searches include the character name when enabled. Speaker labels do not count as keyword hits. Turn this off for narrator or ensemble cards if needed. Short replies and gestures can still need voice, relationship or memory information. Matching chapters with equal scores and order can be reordered by conversation evidence. Sharing a title alone never eliminates complementary passages.

Place the folder containing `manifest.json` in `public/scripts/extensions/third-party/st-loresense` and refresh. The interface is in Chinese.

- **书架** selects entries. Create or edit a local copy, import World Info JSON or a V2 character book, or load the demo. Local export produces a World Info file and preserves extension fields. Edit native books in SillyTavern.
- **试查** previews a proposed message against the current chat without advancing timers. Leave it blank to inspect the current chat. Expand results for sources, reasons and full text. The generation display reports ST activation when the scan event is available. Subsequent regex processing can still change the prompt.
- **设置** controls retrieval, aliases, the local character budget and depth, service selection and backups. Local books and runtime state live in browser IndexedDB. Snapshots may include legacy character memories. This version does not run simulations, character scripts or automatic observations.

## Compatibility

By default, ST retains its own triggers. LoreSense submits additional suggestions through disposable scan entries and external activation for timed entries. Native positions, groups, probabilities, timers, roles and token budget remain under ST control. Muting stops recommendations and cannot silence independent native triggers.

Enable **接管已勾选的原生普通绿灯** to skip checked ordinary green entries when LoreSense does not recommend them. Timed entries, explicit decorators, special scan sources, delayed recursion, dynamic key macros and external indexes retain native handling. A successful backup service adds suggestions without suppressing native entries. Native integration requires `getSortedEntries`, `WORLDINFO_ENTRIES_LOADED` and `WORLDINFO_FORCE_ACTIVATE`. Older hosts can use local imports.

Local imports use whole entries in a combined prompt at depth 3 by default. The character cap counts body text only and zero means unlimited. Local graph expansion, ranking and turn timers differ from ST recursion and group selection. Use native mounting for exact placement and author-specific ST features. Duplicate local bodies yield to active native books. An optional keyword-only flag is stored under `extensions.loresense.keywordOnly`.

## Privacy and verification

Online scoring sends recent messages, scene notes and scan cards to configured providers. Automatic fallback can use other configured services. Keys are stored with ST settings. Manual summary generation sends eligible entry bodies to the configured language model when you click the build button.

Run `npm test` for regression tests and a 32-message replay of saved Gemini Decision 2 scores for the original demo. The baseline uses direct lexical rules only. Run a local HTTP server in this folder and open `ui/preview.html` to try the real panel without ST.

Optional live benchmark for gemini-decision-2: set GEMINI_API_KEYS in the local environment, then run `node tests/decision-live.mjs decision-live-linked.jsonl 32 all`. Add `pure` after `all` and choose a different output file to disable BM25F and graph expansion. Each run sends the demo entries and test sentences to Google and may incur charges. Normal tests stay offline.

The bundled demo includes 11 embedded Skill V2 records built through DeepRelay. In settings, expand 检索摘要 · Skill and uncheck the compact option to send trigger conditions, implicit cues and exclusions with the summary. Use separate outputs with `32 all linked compact` and `32 all linked full` to run the two live comparisons. The original demo is retained for offline tests.
