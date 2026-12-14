# Ricerca scientifica e riferimenti implementativi

Ricerca verificata al 11 dicembre 2026 per le fonti principali, principalmente pagine abstract/HTML e documentazione, non replica indipendente. I paper sono ispirazione, non prova che BC2 ottenga gli stessi guadagni. Non sommare percentuali ottenute su modelli/dataset diversi.

| Fonte | Stato e applicazione |
|---|---|
| [RLM](https://arxiv.org/abs/2512.24601), 31/12/2025, v3 11/05/2026 | abstract verificato: contesto esterno e ricorsione, fino a 2 ordini di grandezza oltre window; risultati su quattro task. M08/M09, budget e DSL controllata. |
| [LCM](https://arxiv.org/abs/2605.04050), 2026 | abstract verificato: Opus 4.6/Volt meglio di Claude Code su OOLONG 32K–1M, summary DAG + parallel map; non superiorità generale. M10/M09. |
| [APEC / CompactionBench](https://www.preprints.org/manuscript/202611.0780), [Microsoft Research](https://www.microsoft.com/en-us/research/publication/benchmarking-long-horizon-agent-context-compaction-with-compactionbench/), 09/11/2026 | fonti verificate: 13,5M sessioni, 760M chiamate, 3,2M utenti; summary asincroni/prefix stabile. Allegato riporta -25,4% costi e -9,6% wall, da contestualizzare/replicare prima di claim. M10/M13. |
| [Context Bookmarking](https://arxiv.org/abs/2612.12493), 08/12/2026 | abstract verificato: cascade + pointer deterministico, quattro benchmark, vantaggio su osservazioni effimere. Preprint recente, M10/M11. |
| [Hindsight](https://arxiv.org/abs/2512.12818), 14/12/2025 | abstract verificato: world facts, experiences, entity summaries, beliefs, retain/recall/reflect. Allegato riporta 39%→83,6% (+44,6 pp) con modello 20B: verificare task/config/tabella prima di riutilizzare numero. M02–05/M17. |
| [SimpleMem](https://proceedings.mlr.press/v306/liu26dx.html), ICML 2026 | proceedings verificati: structured compression/synthesis/retrieval planning. Allegato riporta F1 +26,4% e fino a 30x meno token inference su LoCoMo; non target trasferibile. M03/M12/M08. |
| [Zep/Graphiti](https://arxiv.org/abs/2501.13956), 2025 | abstract verificato, grafo temporale con storico. M05/M16. |
| [ACON](https://proceedings.mlr.press/v306/kang26b.html), ICML 2026 | proceedings verificati; ottimizzazione compression sulle failure, offline tuning. |
| [ContextBench](https://arxiv.org/abs/2602.05892), 2026 | abstract verificato: 1.136 task, 66 repo, 8 linguaggi, gold contexts, scaffolding non garantisce guadagni. |
| [Agent Retrieval Bench](https://arxiv.org/abs/2607.24882), 2026 | abstract verificato: 427 sample, 25 repo, code2test/comment2context/trace2code/edit2ripple e no-gold controls. |
| [LongMemEval-V2](https://arxiv.org/abs/2605.12493), 2026 | abstract verificato: 451 domande e fino a 115M token di traiettorie; esperienza web. |
| [MINTEval](https://arxiv.org/abs/2605.18565), 2026 | versione v3 19/11/2026 verificata: titolo aggiornato rispetto a LongMINT nel testo; interferenza e aggregazione. |
| [Agent Memory Characterization](https://arxiv.org/abs/2606.06448), 2026 | arXiv non accessibile in verifica; [scheda](https://huggingface.co/papers/2606.06448) reperita, separare costi write/read. |
| [Unified Memory Agent / Learning to Remember](https://aclanthology.org/2026.emnlp-main.1299/), EMNLP 2026 | pagina ACL verificata: titolo Learning to Remember; RL/memory policy sperimentale, fuori MVP training-free. |
| [RRF](https://research.google/pubs/reciprocal-rank-fusion-outperforms-condorcet-and-individual-rank-learning-methods/), SIGIR 2009 | rank fusion baseline; weighted variant BC2 da validare. |
| [MemEval](https://github.com/ProsusAI/MemEval) | harness multi-sistema individuato nella nuova ricerca; candidato controllo indipendente, verificare commit, licenza e protocollo. |
| [MemoryAgentBench](https://proceedings.iclr.cc/paper_files/paper/2026/hash/fd1eff9dd295df50a41f2521942fa31d-Abstract.html), ICLR 2026 | benchmark memory agent, più competenze, nessun sistema risolve ogni aspetto. |

Priorità originali: RLM/LCM/APEC/Hindsight/SimpleMem/Graphiti altissima; Bookmarking, ACON, benchmark e systems characterization alta; RL sperimentale. Ordine ingegneristico diverso: preflight e retrieval prima di recursion. Fonti ufficiali controllate per [SQLite WAL](https://sqlite.org/wal.html), [FTS5](https://sqlite.org/fts5.html), [Qdrant indexing](https://qdrant.tech/documentation/manage-data/indexing/), [Node-API](https://nodejs.org/api/n-api.html), [napi-rs](https://napi.rs/docs/introduction/getting-started), [Claude hooks](https://code.claude.com/docs/en/hooks), [Claude caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching), [OpenAI caching](https://developers.openai.com/api/docs/guides/prompt-caching). Non assumere API/versioni future.

## Repository di riferimento (lista originale preservata, non auditati integralmente)
| Repo | Da studiare prima di riuso |
|---|---|
| [RLM](https://github.com/alexzhang13/rlm) | ricorsione, sandbox e budget |
| [Volt](https://github.com/Martian-Engineering/volt) | hierarchical context |
| [Lossless Claw](https://github.com/Martian-Engineering/lossless-claw) | DAG compaction/navigation |
| [Hindsight](https://github.com/hindsightai/hindsight) | retain, recall, reflect |
| [SimpleMem](https://github.com/aiming-lab/SimpleMem) | semantic consolidation |
| [Graphiti](https://github.com/getzep/graphiti) | temporal graph |
| [Letta](https://github.com/letta-ai/letta) | persistent agent memory |
| [Mem0](https://github.com/mem0ai/mem0) | memory extraction/update |
| [Qwen3 Embedding](https://github.com/QwenLM/Qwen3-Embedding) | embedding/reranking; Qwen3 Reranker candidate |
| [Aider](https://github.com/Aider-AI/aider) | repo map |
| [Tree-sitter](https://github.com/tree-sitter/tree-sitter) | syntax parsing |
| [SCIP](https://github.com/sourcegraph/scip) | symbol indexing |
| [Qdrant](https://github.com/qdrant/qdrant) | vector ANN/filter |
| [ContextBench](https://github.com/EuniAI/ContextBench) | code context eval |
| [MemoryAgentBench](https://github.com/HUST-AI-HYZ/MemoryAgentBench) | memory eval |
| [Code Compression Bench](https://github.com/daseinlabs/code-compression-bench) | code compaction evaluation |

Altri candidati del testo: Jina Reranker v3.5 (nome/release esatto da verificare), Vitest, HNSW compatibile, OpenTelemetry, MCP. Per ogni progetto registra commit, license/SPDX, NOTICE, file esaminati, behavior da riprodurre, differenze di schema, dipendenze, tradeoff, benchmark e rischio. Non copiare codice senza accertare licenza compatibile, inclusi pesi/model card/dataset. Verificare link e disponibilità repo prima di vendoring; ispirazione concettuale preferibile. Upstream LICENSE MIT + ulteriore attribution term: attribuzione visibile in home/docs/about e link a billion-context e acp-kernel se utilizzato; notice in shipped docs per embedded/server-side. Conservare LICENSE integrale e attribuzioni, non chiamarlo MIT standard puro. Fonte: https://github.com/ranxianglei/billion-context/blob/935d3ae3255da49070e7916de7e779a2847b4fe7/LICENSE.
