# Architettura target e moduli

Gateway esistente -> normalizzazione/identità -> orchestration -> retrieval/compaction/reasoning/verification -> rendering wire -> final budget gate -> provider. Il kernel resta responsabile dei fold e ledger; il nuovo livello cognitivo non muta direttamente stato kernel. Ingest persistente prima di render; retrieval e job asincroni leggono snapshot autorizzati. Output del modello è dato, non controllo privilegiato.

<architecture>
Clients (Claude, Codex, Gemini, Pi, OpenCode, local)
  -> Universal Context Gateway (existing adapters)
  -> Adaptive Context Orchestrator
     -> Retrieval / Compression / Recursive Reasoning / Verification
     -> memory: episodic, semantic, procedural, project, temporal graph, raw archive
     -> Storage: SQLite WAL + FTS5 + optional vector index + verified log
  -> final preflight / wire serializer -> provider
Evaluation & Optimization observes all stages (redacted telemetry)
</architecture>

| ID | Modulo richiesto | Implementazione / contratto |
|---|---|---|
| M01 | Adaptive Context Orchestrator | cognitive/orchestrator.ts; intent, budget, choose plan |
| M02 | Persistent Episodic Memory | memory/episodic.ts; raw event refs |
| M03 | Semantic Memory | memory/semantic.ts; grounded facts |
| M04 | Procedural Memory | memory/procedural.ts; verified workflows |
| M05 | Temporal Knowledge Graph | memory/temporal-graph.ts; bitemporal |
| M06 | Hybrid Retrieval Engine | retrieval/hybrid-search.ts; ACL + rank |
| M07 | Neural Reranker | retrieval/reranker.ts; optional bounded |
| M08 | Query Decomposition Engine | cognitive/query-planner.ts; bounded queries |
| M09 | Recursive Reasoning Engine | reasoning/recursive-engine.ts, task-partition.ts |
| M10 | Asynchronous Compression Engine | compression/async-compaction.ts |
| M11 | Emergency Context Recovery | compression/emergency-recovery.ts |
| M12 | Semantic Deduplication | memory/consolidation.ts |
| M13 | Context Cache Optimizer | compression/cache-optimizer.ts |
| M14 | Repository Intelligence Engine | code-intelligence/ast-index.ts, dependency-graph.ts, repository-map.ts |
| M15 | Evidence Verification Engine | reasoning/evidence-verifier.ts |
| M16 | Memory Conflict Resolver | memory/conflict-resolver.ts |
| M17 | Experience Learning Engine | memory/experience.ts |
| M18 | Dynamic Model Router | cognitive/model-router.ts |
| M19 | Memory Security Engine | security/memory-policy.ts, scope-isolation.ts |
| M20 | Evaluation Engine | evaluation/metrics.ts, ablation.ts |

<file_tree>
kernel/                 # originale, guard umano
src/
  cognitive/            # orchestrator, context-budget, query-planner, model-router
  memory/               # episodic, semantic, procedural, temporal-graph, consolidation, conflict-resolver, experience
  retrieval/            # hybrid-search, vector-index, reranker, rank-fusion
  compression/          # async-compaction, bookmarks, emergency-recovery, cache-optimizer
  reasoning/            # recursive-engine, task-partition, evidence-verifier
  code-intelligence/    # ast-index, dependency-graph, repository-map
  security/             # memory-policy, scope-isolation
  evaluation/           # metrics, ablation
  bc2/                  # adapter/wiring e config, evitare collisioni con file esistenti
native/                 # solo se ADR Rust accettato
tests/                  # aggiunte unit/integration/golden/security
benchmarks/             # baseline, ablations, reports
</file_tree>

La struttura riprende la proposta originale; verificare collisioni e preferire `src/bc2/<dominio>` se un nome esiste già. DIP: porte storage, clock, tokenizer, retriever, embeddings, summarizer, model client e verifier; tutte iniettabili per test. Un solo writer per DB, snapshot revision e CAS per commit. Feature disattivate mantengono legacy. Eventi provenienti da più host richiedono dedup idempotente, non doppia compaction. Nessuna dipendenza circolare: dominio -> port, adapter -> dominio; I/O fuori kernel.
