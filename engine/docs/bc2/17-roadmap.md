# Roadmap e definition of done

Le sei fasi originali sono preservate, con fase 0 obbligatoria. Ogni fase ha branch/commit locali piccoli, status, test, rollback flag e report; no release upstream senza consenso. Security e test trasversali, non rinviarli alla fine.

| Fase | Deliverable | Gate |
|---|---|---|
| 0 audit | fork/pin, ledger file-per-file, license/NOTICE, baseline offline, model/provider support matrix, profiling plan | coverage dichiarata, build e test upstream riproducibili o blocchi documentati, nessuna riscrittura |
| 1 stabilità | #8536 repro e fix, final budget guard, tokenizer calibration, bounded emergency, queue caps | te_0 mock, all wires, zero known over-budget sends, termination, invariant/golden parity |
| 2 retrieval | FTS5, persistent embeddings opt-in, ANN, weighted RRF, rerank, granular fetch, AST foundation | no-match exact parity, ACL, index recovery, gold/no-gold, latency measured |
| 3 efficienza | async compaction, DAG refs/bookmarks, cache optimizer, adaptive budgets, dedup | lossless coverage, stale CAS, crash, stable prefix, fewer extra calls/latency on measured cohort |
| 4 memoria | episodic/semantic/procedural/project, temporal graph, conflict resolver | provenance, time travel, correction, purge, no contamination, benchmark |
| 5 ragionamento | bounded RLM-inspired map/reduce, query decomposition, subagents, verification, code intelligence, model router | no unbounded recursion, evidence/cost, end-to-end quality |
| 6 ottimizzazione | experience lessons, ablations, profiling/Rust spike if justified, tuning offline, evaluation/report | honest matched comparative report, no regressions, targets or documented gaps |

## Definition of done per ticket
- Requirements ID/module, test fail-before/pass-after, typecheck/lint as repo, security cases, documented API/schema and migration, observable metrics, feature flag + fallback, release gate, review of upstream constraints. No placeholder success, no hidden skips. Code review human for kernel changes. New tests shouldn't disable upstream protections.
- `STATUS.md` records commit/ref, phase, tasks done/not-run/blocked, commands exit codes, test counts, perf evidence, known risks, changed files, next task. Append decision records ADRs. If benchmark needs funds/auth/hardware, mark blocked and continue offline with fake provider; no claim live success.
- Final delivery: buildable code, install guide, plugin/skill/MCP integration docs, compatibility matrix, SQL migrations and restore, fixtures, CI, benchmark harness + raw results, security threat model, LICENSE/NOTICE, changelog, known limitations and rollback instructions. Product release only after approval. No automatic push to original repo.
