# Billion Context 2.0 · early testing

These results cover specific paths. They do not measure the effect on a particular model's answer quality.

| Check | Result | Scope |
|---|---|---|
| Clean clone, locked engine setup and build | Passed with Node 26.13.1 on Windows x64 | Root `npm run setup:engine` with a populated offline npm cache. Proxy, kernel, Pi subagents and declarations built. |
| TypeScript strict | Passed in root and engine | Separate packages. Root development dependencies are optional for users of the memory server. |
| Project memory, CLI and stdio | 6/6 on Node 24.24.0 and 26.13.1 | Process restart, separate directories, deletion, two clients, rejected writes and stale reads, corruption and linked storage checks. |
| Codex CLI 0.171.0 | Five memory tools discovered, note appended, searched, loaded and verified | App server and ephemeral thread. No model turn. |
| Claude Code 2.1.329 | Five tools discovered. One client saved a random note and a second read-only client recovered the exact text. | Isolated profiles and a local simulated Messages provider. |
| Engine retrieval | 10 requests, five pages, byte-exact recovery | Synthetic read-only index. |
| Targeted proxy and storage tests | 239/239 on Node 26 | Four wire formats, local providers, SQLite, queue ordering, handover and usage tests. |
| Codex end to end | 11 passed, one skipped | Installed CLI and fake local provider, including compression and an under-window control. The external Docker proxy case was excluded. |

## Reproduce

From the repository root, `npm test` runs the six offline tests without installing dependencies. For the native client checks use `npm run check:clients`. The latter requires both CLIs and starts them under temporary profiles with synthetic credentials and disabled provider endpoints. Temporary test directories may remain. This is not OS-level network isolation.

To exercise the full Claude Code memory loop separately, run `node audit/verify-claude-mcp.mjs` with the CLI installed. It starts a temporary local provider on 127.0.0.1 and supplies synthetic credentials. Only the memory tools needed for the test are allowed. The first process saves a randomized note. The second searches and retrieves it without write access. The fixture controls the tool choices, so this measures integration and persistence. A real model may make different choices.

After `npm run setup:engine`, run the following in `engine` for the targeted engine selection.

```sh
node --import ./audit/preload-local.mjs audit/mcp-smoke.mjs
node --import ./audit/preload-local.mjs --import ./tests/preload-test-env.mjs --import tsx --test --test-concurrency=4 --test-timeout=90000 tests/bc2-proxy.test.ts tests/cache-fold-registration.test.ts tests/egress-fold-atomic.test.ts tests/server-issued-identity.test.ts tests/bc2-fold-wal.test.ts tests/session-lock-concurrency.test.ts tests/egress-usage.test.ts tests/egress-state.test.ts tests/egress-block.test.ts tests/egress-block-coord-carryforward.test.ts tests/issue3918-resident-eviction-refusal.test.ts tests/issue4788-resident-minimal.test.ts tests/issue7857-egress7table-nonpinned-persist.test.ts tests/session-gc.test.ts tests/storage-json-writer-off.test.ts tests/storage-json-writer-off-json-writes.test.ts
```

See [engine compatibility](engine/audit/compatibility.md), [host contracts](engine/docs/bc2/13-api-integrazioni.md) and [benchmark methodology](engine/docs/bc2/16-benchmark-test.md). Archived numbers in the engine refer to particular development revisions. Some comparisons require separate upstream checkouts, optional toolchains, authorization or external datasets.

## What to report

A reproducible comparison describes the model and revision, client, context limit, prompt, evidence, tool settings, retries, cost and elapsed time. Start new chats with and without BC2. Compare memory and compression separately. A correct answer should cite the right source and avoid unsupported details. Include unsuccessful attempts. Quality, savings and cross-platform coverage remain under evaluation.

Use the [feedback form](https://github.com/lorebotta/bc2-context-lab/issues/new/choose) for sanitized examples. Do not post private notes, live database files, API keys or raw transcripts.
