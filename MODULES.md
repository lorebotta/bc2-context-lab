# Test the BC2 engine

[Italiano](#italiano) · [Report a result](https://github.com/lorebotta/bc2-context-lab/issues/new?template=modules.md) · [Back to setup](README.md#get-started)

The public checkout contains the full experimental engine under [engine/](engine), including the compression kernel, Pi integration and all 20 BC2 modules. The lightweight [project memory server](src/project-memory.ts) uses a subset so it can start without a build. Launching a client does **not** enable every experimental feature.

## Run all 20 modules locally

From the repository root with Node 24.24+ on the 24 line or 26.13.1+ on the 26 line and npm, run the first command once per checkout or update. It downloads locked dependencies, replaces engine/node_modules and builds the engine.

```sh
npm run setup:engine
npm run test:modules
```

The second command checks the compiled [host example](engine/audit/host-roundtrip.mjs) and runs 16 TypeScript suites against the source. It needs no agent, model, key or paid account. It uses synthetic data, temporary storage and local servers. Allow several minutes and space for temporary V8 profiles. A Node socket guard limits TCP connections to numeric loopback addresses. It is not an OS sandbox.

The runner checks that every test passed without skips and that V8 observed a named function in each of the 25 principal files. The [historical report](engine/audit/module-execution.json) supplies only the suite names. Counts come from your run. A passing run demonstrates execution on fixtures. Real model quality, cost, latency and production readiness remain open.

On success, share only the three summary lines in an [engine issue](https://github.com/lorebotta/bc2-context-lab/issues/new?template=modules.md). On failure, include the step, test name, OS, Node version and a sanitized error. No results are uploaded automatically. The runner removes its temporary profile directory on normal exit. Keep leftover profiles, logs and databases private.

## Try your own workload

| What you want to test | Entry point | What to check |
|---|---|---|
| An actual decision across chats | [Project memory](README.md#project-memory) | Save an invented fact, recover it in another chat, correct it and check the new source. |
| A long conversation | [Compression](README.md#compression-engine) | Ask the agent to recover an exact earlier detail after compression. Check chronology and tool arguments. |
| Both together in Codex or Claude Code | [Combined mode](README.md#memory-and-compression) | Close the first client and use the same project in the second. Verify the note and its reference. |
| A custom host or model | [Host example](engine/audit/host-roundtrip.mjs) and [integration contracts](engine/docs/bc2/13-api-integrazioni.md) | Configure identity, permissions, source reads, tokenizer and deployment limits explicitly. The example uses an in-memory archive and a synthetic counter. |
| Results with and without BC2 | [Comparison guide](FEEDBACK.md) | Keep model and task fixed, include failures and review the summary before sharing. |

Real clients can send data to a provider, consume credits and retain conversations. Start with a disposable project and synthetic notes. Close the launched client and reopen your usual client to stop using this setup. See [storage and deletion](README.md#manage-your-notes).

## Italiano

Il codice completo del motore sperimentale è in [engine/](engine). Il server di memoria nella radice usa solo i componenti che gli servono. Avviare un agente non abilita automaticamente tutti i moduli.

Dalla radice del repository esegui `npm run setup:engine` dopo il download o un aggiornamento. Scarica le dipendenze e ricompila il motore. Con `npm run test:modules` verifichi l’API compilata e avvii 16 suite sui sorgenti. Non servono chiavi, account o agenti installati. La prova usa dati sintetici e server locali. Richiede alcuni minuti e spazio temporaneo. Il controllo passa solo se tutti i test riescono senza esclusioni e V8 rileva chiamate nei 25 file principali dei 20 moduli.

Per provare **il tuo agente** segui le guide per [memoria](README.it.md#memoria-tra-chat), [compressione](README.it.md#compressione-e-agenti) o [entrambe](README.it.md#memoria-e-compressione). Inizia con dati inventati. Il client può inviarli al provider e consumare credito. Le funzioni avanzate richiedono un host che configuri autorizzazioni, fonti e limiti. Per valutare la qualità usa il [confronto fra chat](FEEDBACK.md#italiano).

Nessun invio automatico di risultati. Nel [modulo di feedback](https://github.com/lorebotta/bc2-context-lab/issues/new?template=modules.md) puoi incollare le tre righe di riepilogo. In caso di errore indica sistema operativo, versione di Node, fase e nome del test. Tieni privati log, note, percorsi e profili V8.

## Module map · Mappa dei moduli

Each link opens an executable example in the test suite. Several modules share a suite. For the source files see the [architecture](engine/docs/bc2/04-architettura.md). All modules are experimental. The [acceptance criteria](engine/docs/bc2/17-roadmap.md) remain open.

| ID | Example | What remains to validate or implement |
|---|---|---|
| M01 | [Orchestration and budgets](engine/tests/bc2-orchestrator.test.ts) | Deployment counters and host coverage |
| M02 | [Persistent episodic memory](engine/tests/bc2-index-disk.test.ts) | Retention and revocation across real archives |
| M03 | [Semantic memory](engine/tests/bc2-temporal.test.ts) | Fact extraction, verification and catalog rotation |
| M04 | [Procedural memory](engine/tests/bc2-procedural.test.ts) | Independent validation on real projects |
| M05 | [Temporal graph](engine/tests/bc2-temporal.test.ts) | Entity resolution across catalogs |
| M06 | [Hybrid retrieval](engine/tests/bc2-vector.test.ts) | Recall on independent data and real embeddings |
| M07 | [Reranking](engine/tests/bc2-reranker.test.ts) | Real weights and relevance gains |
| M08 | [Query planning](engine/tests/bc2-query-plan.test.ts) | Semantic and multi-hop queries |
| M09 | [Partitioned counts](engine/tests/bc2-query-plan.test.ts) | More complex aggregations |
| M10 | [Asynchronous compaction](engine/tests/bc2-dag.test.ts) | Protocol integration and queue performance |
| M11 | [Emergency recovery](engine/tests/bc2-proxy.test.ts) | Live deployments and additional transports |
| M12 | [Consolidation](engine/tests/bc2-claims.test.ts) | Annotation quality and conflicting claims |
| M13 | [Cache optimization](engine/tests/bc2-provider-cache.test.ts) | Real prefix stability, cost and latency |
| M14 | [Code intelligence](engine/tests/bc2-ast.test.ts) | Other languages and semantic coverage |
| M15 | [Evidence verification](engine/tests/bc2-query-plan.test.ts) | Whether a source actually supports a claim |
| M16 | [Conflict resolution](engine/tests/bc2-temporal.test.ts) | Independent correction and dispute cases |
| M17 | [Learning from experience](engine/tests/bc2-experience.test.ts) | Usefulness on unseen tasks |
| M18 | [Model routing](engine/tests/bc2-model-router.test.ts) | Matched quality and cost comparisons |
| M19 | [Memory permissions](engine/tests/bc2-consent.test.ts) | Isolation across jobs and residual copies |
| M20 | [Evaluation](engine/tests/bc2-evaluation.test.ts) | Matched external trials and ablations |
