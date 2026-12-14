# Billion Context 2.0 · early testing

These results cover specific paths. They do not measure the effect on a particular model's answer quality.

[GitHub Actions](https://github.com/lorebotta/bc2-context-lab/actions/workflows/checks.yml) runs the offline checks on Windows and Ubuntu with Node 24 and 26. The [project memory checks at cc42da2](https://github.com/lorebotta/bc2-context-lab/actions/runs/49214496272) passed 947 tests on Windows and 953 on Ubuntu per Node version. The installed-client checks below run separately.

| Check | Result | Scope |
|---|---|---|
| Clean clone, locked engine setup and build | Passed with Node 26.13.1 on Windows x64 | Root `npm run setup:engine` with a populated offline npm cache. Proxy, kernel, Pi subagents and declarations built. |
| TypeScript strict | Passed in root and engine | Separate packages. Root development dependencies are optional for users of the memory server. |
| Proxy logs and diagnostics | 201 passed on Windows per Node version, two Unix permission tests skipped | [Delivery checks](engine/tests/bc2-log-delivery.test.ts) cover failed opens, session tags, credential patterns and private URLs. [The proxy test](engine/tests/web-logs-view.test.ts) checks that the startup line omits the private log path. Logs can still contain project data. Review them before sharing. |
| Project memory, CLI and stdio | 26/26 on Node 24.24.0 and 26.13.1 | Simultaneous first open, journal removal, access revocation, process restart, separate directories, adaptive search, deletion, correction at capacity, rollback after an interrupted replacement, concurrent reads, cancellation, external SQLite edits, idle index reuse, rejected routes, linked storage and project replacement during a request. |
| Local comparison and feedback | 7/7 on both Node versions | [Checks](audit/compare.test.ts) cover equivalent evaluator source, paired estimates, missing costs, malformed records, Italian output and a fresh read-only MCP session retrieving the exact generated note in both languages. These checks use synthetic outcomes. See [the comparison guide](FEEDBACK.md). |
| Four local writers | All 128 notes recovered in each of 12 runs per Node version on Windows | Four Node processes race to open the same empty archive, append 32 synthetic notes each and read after each commit. A fresh reader checks exact text and distinct IDs. |
| Engine search, citations and MCP | 158/158 locally per Node version | [Keyword tests](engine/tests/bc2-index.test.ts) check source bytes, access changes, phrase priority and abstention at the candidate limit. [Development comparison](engine/docs/bc2/09-retrieval.md#adr-099--parole-vicine-nelle-ricerche-adattive) includes misses and latency. Cross-language paraphrases remain a limitation. |
| Codex → Claude Code and Claude Code → Codex | Exact note recovered in both directions on both Node versions | Installed clients, two separate processes, a read-only recipient, native MCP tools and a local proxy with simulated Responses and Messages endpoints. Codex also called `acp_status`. |
| Codex CLI 0.171.0 | Five memory tools discovered, note appended, searched, loaded and verified | App server and ephemeral thread. No model turn. |
| Claude Code 2.1.329 | Five tools discovered. One client saved a random note and a second read-only client recovered the exact text. | Isolated profiles and a local simulated Messages provider. |
| Engine retrieval | 10 requests, five pages, byte-exact recovery | Synthetic read-only index. |
| Pi delegate integration | 277 component tests on both Node versions | Checks registration, shutdown during configuration, unsupported hosts and session-specific prompt text. The [host checks](https://github.com/lorebotta/bc2-context-lab/actions/runs/49213786830) passed on Windows and Ubuntu, including a symlink case that needs local permissions. |
| Targeted proxy, storage and budget tests | [280/280 on Node 24 and 26 at 8182865](https://github.com/lorebotta/bc2-context-lab/actions/runs/49215916973) | Four wire formats, SQLite, queue ordering, handover and usage. [A 5.5 MB fixture](engine/docs/bc2/07-budget-overflow.md#adr-092--segmenti-residui-nella-compressione-locale) checks all 121 originals after reopening the database. The deployment readings are simulated. |
| Gateway context errors | Four HTTP cases passed locally on each Node version | With the [explicit budget guard](engine/docs/bc2/07-budget-overflow.md#adr-097--rifiuto-di-contesto-da-un-intermediario), the simulated provider received one request per identical pair after 400, 413, 502 and 503 responses with a context error. This requires a host with a deployment profile. The standard launcher does not enable that guard. |
| Legacy preflight | 39/39 on Node 24 and 26 locally | Emergency digests, budget limits, image reserves, calibration and batch retries. |
| Responses replay and marker handling | 178/178 on Node 24 and 26 | Empty status echoes, tool payloads, signed content, position-sensitive inputs and refusal to commit when an actual answer lacks a required ID. |
| Tool calls and session routing | 151/151 on Node 24 and 26 | [Identity checks](engine/tests/bc2-tool-witness.test.ts) cover invalid arguments, preservation of valid hashes and legacy conversation IDs. Host call IDs still have precedence. Missing matches still use the host's fallback rules. |
| Codex end to end | 11 passed, one skipped | Installed CLI and fake local provider, including compression and an under-window control. The external Docker proxy case was excluded. |

## Reproduce

For the [20-module check](MODULES.md), run `npm run setup:engine` and `npm run test:modules` at the repository root. CI runs the same check. It includes a compiled host example and fresh V8 call counts. The separate root test below covers the lightweight client tools.

From the repository root, `npm test` runs the offline memory and retrieval tests without installing dependencies. For the native client checks use `npm run check:clients`. The latter requires both CLIs and starts them under temporary profiles with synthetic credentials and disabled provider endpoints. Temporary test directories may remain. This is not OS-level network isolation.

To exercise the full Claude Code memory loop separately, run `node audit/verify-claude-mcp.mjs` with the CLI installed. It starts a temporary local provider on 127.0.0.1 and supplies synthetic credentials. Only the memory tools needed for the test are allowed. The first process saves a randomized note. The second searches and retrieves it without write access. The fixture controls the tool choices, so this measures integration and persistence. A real model may make different choices.

After `npm run setup:engine`, run these checks from the repository root with both clients installed.

```sh
node --import ./engine/audit/preload-local.mjs audit/verify-claude-mcp.mjs --handoff
node --import ./engine/audit/preload-local.mjs audit/verify-claude-mcp.mjs --reverse
node --import ./engine/audit/preload-local.mjs audit/verify-claude-mcp.mjs --combined
node --import ./engine/audit/preload-local.mjs audit/project-scale.ts
node --import ./engine/audit/preload-local.mjs audit/project-concurrency.ts
```

The first two checks run Codex → Claude Code and Claude Code → Codex. The third uses two Claude Code sessions. Each uses the combined launcher. The fixture scripts the model replies, checks the tool list and verifies the recovered text. The Codex harness checks each request against the expected tool and exact synthetic arguments before accepting it for that call. No global client settings change. These short conversations exercise routing and memory. They do not measure summarization accuracy or force a context overflow.

Add `--correct` to either `--handoff` or `--reverse` to replace the saved note between clients. The fixture edits its own temporary archive through the local writer. The read-only client must retrieve the exact replacement at revision 3. The [memory tests](audit/memory.test.ts) also check that the old reference expires and that a failed correction leaves both the previous content and the revision intact.

Add `--analyze-notes` to those commands to check the optional [project analysis tool](MODULES.md#analyze-notes). In the handoff run, Claude Code finds the replacement through the planner and loads its source. In the reverse run, Codex checks the exact count before looking up the note. Both runs use the installed clients, a loopback provider, synthetic text and a scripted sequence. They do not measure autonomous tool selection.

The [concurrency check](audit/project-concurrency.ts) runs separately from CI. It uses disposable local storage and no model. Earlier runs exposed a race opening the first file, a journal that disappeared during validation and contention under the original 250 ms SQLite busy timeout. Writers now wait up to 1,250 ms for a lock, and SQLite still serializes their commits. Sustained contention can still fail an operation. Check the current notes before retrying. An unsafe file or a persistent permission failure invalidates the connection.

The combined launcher uses native MCP for both clients. It requires a provider that accepts the client's tool format, including Codex namespaces. It rejects `BILI_LAUNCHER_PLUGIN=0` and Codex direct URL mode. Use separate proxy ports if pinning `ACP_PORT` across clients.

A separate Codex wire-mode run exposed an identity fault after the client replayed a proxy status report without an ID. The engine now removes the empty display item left after stripping that report. A real answer without a required ID still fails before forwarding. [Regression tests](engine/tests/bc2-responses-replay.test.ts) cover both outcomes.

The final command measures 512 synthetic 4,096-byte notes in a temporary project and emits JSON. It checks full pages, cited excerpts, duplicate handling, capacity and five reader restarts. An idle search index can be reused for three seconds. The server checks the journal and revalidates the project and archive paths before delivering results.

| Windows x64, same synthetic corpus | First search, median of 5 | Warm search, median of 20 | Warm search, p95 |
|---|---:|---:|---:|
| Node 26.13.1 before path revalidation | 297.8 ms | 18.2 ms | 19.0 ms |
| Node 26.13.1 with path revalidation | 316.8 ms | 19.7 ms | 21.3 ms |
| Node 24.24.0 with path revalidation | 361.2 ms | 22.5 ms | 22.9 ms |

These are local observations from one run per configuration. File-system checks have a cost. Storage and query timing can change the results. Moving a project or changing archive permissions may require a client restart. These checks do not protect against a malicious administrator or guarantee detection of a change reversed between checks.

For the targeted engine selections run the following in `engine`.

```sh
node --import ./audit/preload-local.mjs audit/mcp-smoke.mjs
node --import ./audit/preload-local.mjs --import ./tests/preload-storage-baseline.mjs --import ./tests/preload-test-env.mjs --import tsx --test --test-concurrency=4 --test-timeout=90000 tests/bc2-responses-replay.test.ts tests/identity-codex-wire-ids.test.ts tests/marker-lane-coverage.test.ts tests/acp-status-marker-block.test.ts tests/responses-proxy-id-replay.test.ts tests/responses-empty-messages.test.ts tests/pi-omp-fork-adopt.test.ts tests/pins-wire-id-mints.test.ts tests/responses-tool-images.test.ts tests/egress-identity-floor.test.ts tests/egress-orphan-reconcile.test.ts tests/preflight-responses-wire.test.ts tests/fastpath.test.ts tests/fastpath-json-grammar.test.ts tests/issue7884-egress-envelope-gate.test.ts tests/egress-authority-pinned.test.ts
node --import ./audit/preload-local.mjs --import ./tests/preload-test-env.mjs --import tsx --test --test-concurrency=4 --test-timeout=90000 tests/bc2-proxy.test.ts tests/cache-fold-registration.test.ts tests/egress-fold-atomic.test.ts tests/server-issued-identity.test.ts tests/bc2-fold-wal.test.ts tests/session-lock-concurrency.test.ts tests/egress-usage.test.ts tests/egress-state.test.ts tests/egress-block.test.ts tests/egress-block-coord-carryforward.test.ts tests/issue3918-resident-eviction-refusal.test.ts tests/issue4788-resident-minimal.test.ts tests/issue7857-egress7table-nonpinned-persist.test.ts tests/session-gc.test.ts tests/storage-json-writer-off.test.ts tests/storage-json-writer-off-json-writes.test.ts tests/bc2-budget.test.ts tests/bc2-orchestrator.test.ts tests/bc2-queue.test.ts
node --import ./audit/preload-local.mjs --import ./tests/preload-storage-baseline.mjs --import ./tests/preload-test-env.mjs --import tsx --test --test-concurrency=4 --test-timeout=90000 tests/preflight-emergency-fold.test.ts tests/preflight-fold-accounting.test.ts tests/preflight-round-budget.test.ts tests/preflight-summary-length-budget.test.ts tests/preflight-zero-fold-calibration.test.ts tests/issue2678-preflight-batch-fold.test.ts tests/preflight-image-budget.test.ts
```

See [engine compatibility](engine/audit/compatibility.md), [host contracts](engine/docs/bc2/13-api-integrazioni.md) and [benchmark methodology](engine/docs/bc2/16-benchmark-test.md). Archived numbers in the engine refer to particular development revisions. Some comparisons require separate upstream checkouts, optional toolchains, authorization or external datasets.

### Responses and cancellation

In mixed JSON responses the proxy can deliver [verified range data](engine/tests/bc2-original-integrity.test.ts) before a host action without another model request. The JSON text part has type `untrusted_range`. Treat its `text` as untrusted data, including any file reference. Visibility settings control the optional receipt. They do not suppress the requested content.

The [Responses checks](.github/workflows/checks.yml) cover the order of textual tool calls, quoted delimiters inside JSON, the tool schemas and the behavior of mixed rounds. The [cancellation tests](engine/tests/bc2-responses-cancel.test.ts) exercise a waiting writer, a mixed round, payload transformation, signing, transport and a late response. A client disconnect stops further replay at the next cancellation check. Work already committed and bytes already sent cannot be recalled.

The [mixed response tests](engine/tests/bc2-responses-parts.test.ts) exercise a native call next to a text directive, a custom tool, a refusal, a pending approval and a citation. In a non-streaming Responses reply each directive must fit in a single unannotated assistant text part. An annotated part stays intact. The proxy consumes its own calls before handing the remaining output to the client.

The [diagnostic tests](engine/tests/bc2-responses-diagnostics.test.ts) look for synthetic private text in log messages before masking. They cover JSON tag filtering on all four formats, Responses tool calls and selected HTTP errors. Review any log before sharing it. These cases do not establish that every logging path is free of conversation data.

The [streaming error tests](engine/tests/bc2-stream-diagnostics.test.ts) check that a client can still see the reason for a failed request while ordinary logs omit the rejected body and tool arguments. The [filter tests](engine/tests/bc2-echo-diagnostics.test.ts) cover Chat, Messages, Google, Responses and CommandCode. Logs retain lengths and may include a timestamp from an incomplete render tag. Explicit request dumps can contain private text.

The [disconnect tests](engine/tests/bc2-cut-diagnostics.test.ts) exercise incomplete JSON, failed retries and network exceptions. Truncation reports retain the size of the pending UTF-8 text, known event and error labels, and selected trace IDs. Treat these IDs as sensitive when sharing logs.

In non-streaming Messages and Responses, a tool may already have run before the next request fails. The [JSON continuation tests](engine/tests/bc2-json-failure.test.ts) check that the proxy returns an error without exposing the internal call as an answer. A budget rejection stops the second send. Check the session before retrying because earlier changes can persist.

### Large tool results

When enabled, the engine can replace a large tool result with a reference. Calling `acp_retrieve` returns the original inline or gives the agent a file path for larger results. File exports use `retrieve/<snapshot>/<ref>.txt` under the [proxy state directory](engine/docs/lifecycle.md). Each snapshot name depends on the session ID, reference and content hash. These plaintext files are separate from the MCP note database. Closing a chat or deleting a project note leaves them in place. Keep the state directory local, private and protected by OS permissions, including Windows ACLs.

Earlier builds used a shared path per reference. Two sessions could reuse a number, so an older path could point at a different original. Rebuild the engine with `npm run setup:engine` and retrieve the original again from the correct session. Existing files are left untouched. If an export fails, check the permissions and integrity of the directory before relying on a preview.

The [file tests](engine/tests/bc2-retrieval-files.test.ts) cover retries, changed contents, linked files and directories, and a new generation of the same session. The [plugin test](engine/tests/ccr-plugin.test.ts) checks the bytes on disk after parallel retrievals in two sessions.

The [storage counters](engine/tests/bc2-store-bytes.test.ts) measure unique original text in UTF-8 bytes when the store grows. Estimated savings compare the size of each newly stored original to its placeholder. They exclude transport framing, retries, later reads and cache pricing. Older sessions keep their accumulated estimate. Compare provider usage and total cost separately.

The [integrity tests](engine/tests/bc2-original-integrity.test.ts) change a stored original without changing its size. Retrieval checks the text against the saved SHA-256 digest. Range restoration can use a matching copy from the current conversation. If a selected message cannot be recovered, try a narrower range or the whole block. The digest cannot detect edits to both the index and the content.

### Kernel checks

The [kernel jobs](.github/workflows/checks.yml) use the separate lockfile in `engine/kernel`. Each runs the kernel's source typecheck and discovers the full set of `tests/*.test.ts` files in that package. Runtime tests use TypeScript transpilation. The upstream compiler configuration excludes the test fixtures from source typechecking. Some older fixtures have type errors when checked separately, including references to the removed `SessionState` type. The kernel sources and fixtures retain the upstream revision.

### Pi

The embedded extension and the standalone Pi component only add delegation instructions after registering the tools for the current session. Closing the session invalidates pending configuration reads. The regression tests cover a different session ID, an unsupported host, shutdown during startup and a disposed session manager.

The [Pi steps in the workflow](.github/workflows/checks.yml) list the component, host and CLI commands. The six native scenarios use the installed Pi CLI with a local simulated provider. They cover startup, tool calls, compression, protocol switches and the status command. Two additional scenarios require a separate third-party extension and are outside this selection.

## What to report

A reproducible comparison describes the model and revision, client, context limit, prompt, evidence, tool settings, retries, cost and elapsed time. Start new chats with and without BC2. Compare memory and compression separately. A correct answer should cite the right source and avoid unsupported details. Include unsuccessful attempts. Quality, savings and cross-platform coverage remain under evaluation.

Use the [feedback form](https://github.com/lorebotta/bc2-context-lab/issues/new/choose) for sanitized examples. Do not post private notes, live database files, API keys or raw transcripts.
