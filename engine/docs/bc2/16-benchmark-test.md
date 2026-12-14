# Valutazione, test e criteri di successo

Non massimizzare solo il numero di token conservati. Misurare qualità task, continuità, costo per successo, latenza e fedeltà delle fonti. Baseline A=nativo stesso modello/host senza BC; B=BC upstream pin; C=BC2 (flag state registrato); D=varianti per ablazione. Stesso model snapshot, provider/versione, host/tools/permissions, task, input, decoding, budget e judge; se confronto nativo ha contesto più ampio registrare capacità reale, non troncare unfairly. Se task non sta nel contesto riportare failure/overflow come esito. Isolare sessioni/DB, pulire harness (#8474), seed, versioni, hardware, parallelism, cache cold/warm, autorizzazioni e price snapshot. Usare subset comune e report missing/failure sul totale intention-to-test, non escludere casi difficili; judge blinded, human spot-check, paired bootstrap CI, più run quando nondeterministico. No benchmark leakage (train/dev/test separati); no tuning sul test.

| Benchmark | Misura | Fase |
|---|---|---|
| LongMemEval-S | memoria a lungo termine | 2+ |
| LongMemEval-V2 | esperienza e workflow | 4–6 |
| MemoryAgentBench | retrieval, apprendimento, conflitti, forgetting | 1–6 |
| LongMINT / MINTEval | interferenze, aggiornamenti, aggregazione | 4 |
| LoCoMo | conversazioni lunghe | 4 |
| OOLONG / OOLONG-Pairs | ragionamento e aggregazione | 5 |
| ContextBench | recall/precision del contesto codice | 2/5 |
| Agent Retrieval Bench | file selection, no-gold, repo mismatch | 2/5 |
| CompactionBench | long-horizon coding con compaction events | 3 |
| SWE-bench Verified | issue resolution end-to-end | 5–6 |
| CompAct-Bench | qualità compattazione | 3 (verifica artefatti/versione) |

## Target iniziali (proposti, non risultati)
| Metrica | Gate/target |
|---|---|
| LongMemEval-S | 90% (upstream 72,2%, full 80,2%) |
| MemoryAgentBench | 85% (upstream 71,2%, full 60,8%; denominatori non omogenei) |
| perdita involontaria raw | 0 nei test |
| overflow noto inviato | 0 nei test previsti; errori imprevisti bounded |
| retrieval non autorizzato | 0 nei test |
| Recall@20 gold evidence | >=95% su dataset dichiarato |
| costo per task risolto vs BC | riduzione >=30% |
| wall latency vs BC | riduzione >=50% |
| claim fattuali importanti tracciabili | >=95%, verifica relevance/entailment su campione annotato |

Se target non raggiunto, non falsificare, non ridurre benchmark: documenta scostamento e disabilita feature regressive. Costo per task risolto = tutti i costi del braccio (inclusi fallimenti, embedding, summary, subcall, cache read/write) / numero successi; se zero successi indefinito. Riporta anche costo totale, accuracy, p50/p95/p99 wall, TTFT, CPU/RSS, token cumulativi e richieste, cache hit rate, failure taxonomy, context precision/MRR/nDCG, storage/read-write. Comparare latenza sia end-to-end sia locale. Percentuali vs matched cohort e confidence intervals, non media di percentuali non pesata.

## Suite obbligatoria
- Unit deterministic: RRF, token guard, state machine, parse/schema, temporal valid-at, dedup, scheduler, job lease, cancellation, LRU, identity, ACL, hash.
- Property/fuzz: lossless range roundtrip, no cycles, monotonic shrink or terminate, idempotency, concurrent append vs summary, role/tool pairs, wire serialization, malformed input, Unicode, random embeddings, no cross-scope. Conservare upstream SMT + golden; non disabilitare guard.
- Integration: four wires, plugin/proxy modes, real SQLite migration/WAL/restore, ANN rebuild, crash fault injection after each commit step, mocked provider limits/rate/stream, branch switch, secret canary. Test all failures typed.
- E2E offline fake provider: te_0 reproduction, long sessions/restart, user correction, multi-hop code, tiny budgets, model switch, async queue backpressure, MCP tools. Upstream `npm run build`, `npm run typecheck`, `npm test`, `npm run test:e2e:fake`, `npm run gate:local` dopo verifica effettiva package e prerequisiti; full live e2e solo consenso.
- Ablations: baseline exact vs BM25 vs fuzzy vs embeddings vs graph vs temporal vs AST vs RRF vs reranker; async vs sync; cache stable vs not; DAG/bookmarks, semantic dedup, memory types, recursive controller, verifier, routing, Rust on/off. Modifica un fattore per volta, factorial solo se utile e budget. Misura tradeoffs Pareto, non somma improvement di paper.

<report_example>
```json
{"experiment_id":"example-not-run","commit":"<sha>","arm":"bc2","dataset":"LongMemEval-S","n_planned":500,"n_scored":0,"n_failed":0,"n_not_run":500,"accuracy":null,"total_cost":null,"wall_p95_ms":null,"model":"<pinned>","flags":{},"status":"not_run"}
```
</report_example>

## ADR 054 · Confronto appaiato offline

M20 sperimentale, fase 6. [Modulo](../../src/bc2/evaluation/ablation.ts) e [test](../../tests/bc2-evaluation.test.ts). compareContextRuns è una funzione locale sincrona. L'host la invoca fuori dal percorso delle richieste. Omettere la chiamata per disattivarla. Nessun accesso a DB, servizi, credenziali, logger o prompt. Nessuna migrazione.

- cases è il manifesto ordinato di 1–4096 digest SHA-256 distinti e pseudonimi. baseline e variant hanno lo stesso seed intero senza segno a 32 bit e lo stesso digest conditions. I digest treatment devono essere diversi. L'harness registra separatamente i file originali e attesta la parità delle condizioni includendo modello e snapshot, dataset e split, budget, autorizzazioni, ambiente, parallelismo, strumenti, giudice, tariffe e tutte le opzioni condivise. Il confronto controlla l'uguaglianza dei digest. Non verifica da solo il contenuto o l'effettivo isolamento delle esecuzioni.
- Ogni elemento di rows ha solo caseId, outcome, wallUs e costMicroUsd. Esiti ammessi success, incorrect, timeout, overflow, denied ed error. Si registrano anche le prove fallite e i loro consumi. I costi includono ogni tentativo, cache, generazione, embedding, sintesi e chiamate secondarie. Usare null quando mancano dati sul prezzo. Un'assenza indica un caso non eseguito. Durata e costo noto sono interi non negativi e le somme devono essere rappresentabili senza perdita. Duplicati, input estranei, condizioni incompatibili e misure invalide producono INVALID_COMPARISON.
- Ogni braccio riporta planned, scored (success più incorrect), success, failed per categoria e notRun. accuracy usa tutti i casi pianificati come denominatore quando almeno una prova è stata eseguita. Se mancano tutte le prove vale null. Le durate p50, p95 e p99 usano il rango superiore tra le prove eseguite. Un solo prezzo mancante rende indefiniti totale e costo per successo. Zero successi rende indefinito il costo per successo.
- paired considera l'intersezione dei casi eseguiti incluse le prove fallite, con n e complete espliciti. Le riduzioni sono uno meno il rapporto dei totali di durata o dei costi per successo, con null quando il rapporto non è definito. accuracyDelta e wallDeltaUs sono differenze medie variante meno base. Gli intervalli al 95% sono percentili su 2000 ricampionamenti di coppie con ripetizione, LCG a 32 bit inizializzato con seed. Con meno di due coppie non si riporta un intervallo. Conservare il manifesto e le condizioni fuori dal risultato aggregato.

### Riproduzione M10 sul campione di sviluppo

[Dati originali](../../audit/pack-bookmarks.json) e [verifica delle fonti](../../audit/pack-bookmarks.test.ts). Ogni riga è un caso con sei durate sommate. Si confrontano pack e packBookmarks entro ciascun budget, 32 coppie per configurazione, seed 42. Il successo indica che il testo obiettivo è presente. Nessun modello o giudizio di correttezza semantica. Il costo di inferenza è zero in entrambi i bracci. Le parentesi riportano gli intervalli percentili sui casi.

| Budget | Differenza di presenza in punti percentuali | Differenza di tempo in µs sulle sei ripetizioni |
|---|---|---|
| 256 | +37,50 [21,875, 56,25] | +431,69 [−73,00, 969,59] |
| 320 | +9,375 [0, 21,875] | +453,97 [25,41, 909,94] |
| 512 | 0 [0, 0] | +754,75 [122,72, 1437,28] |
| 1024 | 0 [0, 0] | +94,81 [−416,66, 560,34] |

Il beneficio osservato dipende dal budget. A 512 token l'aumento di durata non ha portato guadagni di presenza. Nessun cambio automatico di formato. Le quattro coorti riusano gli stessi casi e non vanno sommate come osservazioni indipendenti. Restano aperti R05 e il confronto A/B/C/D su attività reali.
