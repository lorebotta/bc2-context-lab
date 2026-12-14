# Retrieval multicanale e reranking

Conserva search_context substring storico come modalità exact e no-match. Introduci modalità adaptive opt-in con search granular su raw chunk, fatti e summary. Intenti: code symbol, concept, historical decision/as-of, general, exact/error, multi-hop. Esempi originali da testare: JWT authentication middleware ↔ come viene verificata l'identità; SQLite WAL contention ↔ perché il database si blocca; race condition ↔ problema di concorrenza; user authorization ↔ controllo dei permessi.

## Algoritmo
1. Autorizzazione, snapshot, normalizzazione (preserva case/simboli per exact), query intent deterministico prima di LLM; al massimo 3 subquery se necessario. Detect filters path, commit, scope, date, symbol.
2. Parallel bounded: BM25/FTS5 (fuzzy separato o lexical), semantic ANN, graph neighbors, temporal valid-at, AST/SCIP, exact match. Filtra prima del retrieval e dopo fetch; no score/timing leak per scope. Cap di 50 per canale, 100 candidati unici, 20 risultati iniziali; default proposti. Graph depth 2, <=200 nodi, deadline; query cancellation.
3. Weighted Reciprocal Rank Fusion: `RRF(d)=sum_i w_i(q)/(k+r_i(d))`, rank 1-based, k=60 iniziale, missing contribution=0, tie stabile per ID. RRF originale 2009 non impone questi pesi; sono ipotesi.

| Intento | BM25 | Semantico | Grafo | Temporale | AST | Exact |
|---|---:|---:|---:|---:|---:|---:|
| codice (originale) | 30% | 15% | 20% | 5% | 20% | 10% |
| concetto (proposta) | 20% | 45% | 15% | 5% | 5% | 10% |
| decisione (proposta) | 20% | 20% | 20% | 30% | 0% | 10% |
| generale (proposta) | 30% | 30% | 10% | 10% | 10% | 10% |

4. Rerank top 30 con cross-encoder solo se budget/beneficio; exact verified match e provenance prior; se timeout, fallback RRF. Rerank non trasforma una fonte non autorizzata in accessibile. Per doc senza evidenza o score insufficiente, abstain; calibra soglia su query con gold e no-gold, non restituire false positive fuzzy. Preserve original terms e score debug senza sensitive text.
5. Fetch original ranges; dedup by hash e overlapping ranges, diverse fonti/epoche, dependency-aware expansion; verifica checksum, conflict e commit. Pack token-bound con pinned facts/requirements, recency/diversity, marginal relevance per token; evita grandi summary quando snippet basta. Includi citations e incomplete/degraded flag.

## Embeddings e indice
- Embedding provider local-first optional (Qwen3 Embedding o alternative validate; Qwen3 Reranker/Jina candidate); non scaricare pesi o inviare testo senza consenso. Validare batch count, finite, dimension, norm>0; normalizza se metric cosine. Batches max 64 o token cap, concurrency 2, deadline, retry bound.
- Persist model ID/revision, dimension, preprocess version, content SHA-256; reindex nuova generation, non mescolare modelli/dim. LRU cache cap 128 MiB configurabile. Exact vector scan baseline per piccoli dataset; HNSW candidato locale persistente, valida libreria/packaging/licenza. Qdrant opzionale, scope filter, payload ACL, deletion/tombstone/rebuild. Qdrant local server non equivale a embedded TS. ANN recall vs brute-force e RAM/disco, non scegliere sulla moda.
- Ruolo non è verità: authority(user instructions) distinta da trust factual. Aumenta peso test/compilatore/file verificato, freshness/valid-at, relevance, provenance; output assistant ipotesi, tool output non automaticamente attendibile. Non penalizzare tool verificato solo per peso 0,6 upstream.
- Test: cross-language EN/IT/CJK, typos, code exact, duplicate, no-match, irrelevant fuzzy, outdated fact, scoped ANN, adversarial index, model dim mismatch/NaN, timeout/fallback. Metriche Recall@20, MRR, nDCG, precision, abstention, latency, context tokens.

Il primo esperimento M12 conserva le occorrenze distinte con testo identico. Vedere [ADR 032](22-indice-locale.md#adr-032--occorrenze-identiche-nelle-evidenze).

Per una vista separata dei riferimenti con annotazioni dell'host vedere [ADR 040](22-indice-locale.md#adr-040--affermazioni-annotate-dallhost). La deduplica semantica non espande il recupero a eventi esclusi dalla ricerca. Per conservare le copie esatte passare anche le ref delle singole occorrenze dell'ADR 032.
