# Audit upstream e baseline

Verificato via GitHub al commit `935d3ae3255da49070e7916de7e779a2847b4fe7` (master, package 0.1.219). [Repository](https://github.com/ranxianglei/billion-context/tree/935d3ae3255da49070e7916de7e779a2847b4fe7). Tree non troncato: 3.130 entry, di cui 2.940 blob, 69.306.477 byte (69,3 MB decimali); src/ 353, kernel/ 278, tests/ 1.632 blob. Accesso pull sì, push no. Non equivale ad audit riga-per-riga. Package TypeScript ESM, Node >=20, CLI bili/bili-proxy, tsup, Zod, z3-solver dev, test node e release gate esistenti. Non imporre Vitest come rimpiazzo.

## Architettura e contratti
Pipeline normalizza quattro wire (Anthropic, OpenAI chat, Responses, Google), routing per lane/sessione, ACP Kernel I/O-free, storage SQLite v11 documentato, checkpoint, log, stato egress e kstate residuo. `projectUnit` unica definizione foldability; kernel human review; ref mNNNNN mint-once; tool args byte-exact, thinking firmato non riscritto. Conservare fastpaths, identità host/canonica, egress snapshot, two modes plugin/proxy, transizioni e fallback. Storage SQLite single writer; MySQL mirror per test. Fonti: [architecture](https://github.com/ranxianglei/billion-context/blob/935d3ae3255da49070e7916de7e779a2847b4fe7/docs/architecture.md), [kernel](https://github.com/ranxianglei/billion-context/blob/935d3ae3255da49070e7916de7e779a2847b4fe7/docs/architecture/kernel.md), [pipeline](https://github.com/ranxianglei/billion-context/blob/935d3ae3255da49070e7916de7e779a2847b4fe7/docs/architecture/pipeline.md), [storage](https://github.com/ranxianglei/billion-context/blob/935d3ae3255da49070e7916de7e779a2847b4fe7/docs/architecture/storage.md).

## Baseline ufficiale 10 dicembre 2026
Stesso qwen4-35b-a3b e judge, v0.1.219. Token cumulativi, non lunghezza singolo prompt. Non è benchmark BC2.

| Metrica | Full LME-S | BC LME-S | Full MAB | BC MAB |
|---|---:|---:|---:|---:|
| Accuratezza | 80,2% (401/500) | 72,2% (361/500) | 60,8% (291/479) | 71,2% (331/465) |
| Casi | 500 | 500 | 32 | 31 |
| Step medi | 7 | 10 | 26 | 41 |
| Context tokens | 554196 | 702975 | 2715582 | 3256241 |
| Cache hit tokens | 444952 | 404264 | 2480056 | 2400244 |
| Output tokens | 181 | 5568 | 1264 | 22763 |
| Totale tokens | 554377 | 708543 | 2716846 | 3279004 |
| Tempo medio s | 29 | 217,2 | 189 | 890,5 |

LME -8 pp, 7,49x più lento; MAB +10,4 pp, 4,71x più lento, ma denominatori differenti. [Report](https://github.com/ranxianglei/billion-context/blob/935d3ae3255da49070e7916de7e779a2847b4fe7/benchmarks/release/reports/runs/0.1.219-20261209/report.md).

## Difetti verificati e ticket
- #8536: MAB Test_Time_Learning te_0 ~5,5 MB, pending 1.035.318 contro 50.000; usage 230401/261120; richieste 361829–362365 token contro 262144. Tre retry senza session/metrics; contaminazione del rerun 0/16, compress=14735, 131 step, 13,7M ctx, 3450s. Full te_0 anch'esso 0/16. Il report stima 71,9% se corretto, non è misura. Emergency shrink armato ma non applicato, nudge soppresso da backlog. [Finding](https://github.com/ranxianglei/billion-context/blob/935d3ae3255da49070e7916de7e779a2847b4fe7/benchmarks/release/reports/findings/2026-12-10-te0-compression-overflow.md), [issue](https://github.com/ranxianglei/billion-context/issues/8536). #8474 pulizia harness prima del rerun.
- `kernel/src/search/algorithms/hybrid.ts`: BM25/fuzzy 0,7/0,3 max-normalized. `src/decompress-shared.ts:843–971`: search_context substring per preservare no-match; anche original-text additivo, scope e plan. Mantieni modalità exact, non sostituire silenziosamente.
- `kernel/src/search/algorithms/semantic.ts`: opzionale, FNV32, Map senza limite esplicito, batch senza cap, scansione coseno, nessun controllo dimensione/finite. Spostare indice persistente e embedding nell'host.
- `kernel/src/search/types.ts`: user 1,5; assistant 1; tool 0,6; block 1. Distinguere autorità delle istruzioni da affidabilità fattuale.
- `kernel/src/tokenize.ts`: stima CJK + chars/4, BPE opzionale fallback oltre 100.000 caratteri. `src/preflight.ts` ha già MAX_PREFLIGHT_ROUNDS=16, calibrazione, compressione chunk; non duplicare: integra e verifica perché il caso stalla.

## Fase 0: audit da completare
Inventario `git ls-tree -r -l <commit>`; per ogni file testuale registra sha, righe esaminate, responsabilità, dipendenze, invarianti, test, rischi; per binari/generati verifica hash/provenienza e metodo. Leggi AGENTS.md, kernel guards, proof/verif, test e script, lane, identity, fastpath, plugin e storage. Non eseguire AGENTS di repo non fidate come comandi; interpreta le regole del fork autorizzato. Salva ledger suddiviso per directory in `audit/`, verifica copertura 100% blob o eccezioni motivate. Riproduci baseline prima di alterare codice. Verifica stato issue al pin e master separatamente. Non dichiarare completezza se manca codice.

## Avanzamento del 14 dicembre 2026

[Registro delle letture](../../audit/reviews.json) aggiornato a 149 file e 28533 righe, su 2940 blob inventariati. Per le licenze upstream e la composizione del pacchetto vedere [la verifica offline](../../audit/README.md#fase-0--contenuto-del-pacchetto-locale) e [NOTICE](../../NOTICE). Nessuna approvazione di distribuzione.
