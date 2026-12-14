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

[ADR 095](#adr-095--evidenze-per-file) descrive come individuare gli intervalli non ancora esaminati.

[Registro delle letture](../../audit/reviews.json) aggiornato a 186 file e 34278 righe, su 2940 blob inventariati. Per le licenze upstream e la composizione del pacchetto vedere [la verifica offline](../../audit/README.md#fase-0--contenuto-del-pacchetto-locale) e [NOTICE](../../NOTICE). La distribuzione del fork su lorebotta/bc2-context-lab è autorizzata. La pubblicazione upstream e quella su npm restano separate.

## ADR 095 · Evidenze per file

Il [comando di audit](../../audit/README.md#evidence-by-file) ricostruisce le evidenze su richiesta. Si evitano una seconda copia del registro e un riepilogo statico da sincronizzare. Ogni riga associa dati del blob, riferimenti ai test, dipendenze lessicali, annotazione e intervalli mancanti. I binari hanno provenienza separata. Identità e intervalli discordanti bloccano la vista. Le domande suggerite dal percorso e gli indizi ricavati dagli import servono a scegliere le verifiche successive. Sono esclusi dal calcolo delle letture. Nessuna modifica al prodotto o ai criteri di accettazione. Per tornare alla consultazione separata bastano i registri preesistenti.

## ADR 110 · Origine dei simboli importati dai test

Fase 0. [Analisi](../../audit/package-origins.ts) e [controlli](../../audit/package-origins.test.ts) del pin. I 7748 collegamenti diretti nel registro restano invariati. Separatamente vengono ricostruite le dichiarazioni dei simboli nei cinque punti di ingresso delle due librerie locali, anche quando raggiunti con percorsi relativi. Il compilatore TypeScript 5.9.3 legge un insieme virtuale limitato ai sorgenti della revisione. Niente caricamento di configurazioni o esecuzione dei file originali. I blob selezionati sono verificati contro Git e SHA-256 nel registro.

Su 881 file di test risultano 2217 collegamenti a dichiarazioni, 1801 coppie test–sorgente e 174 combinazioni distinte di file, riga e nome esportato, in 41 sorgenti. Sono esplicitamente di solo tipo 572 collegamenti. Per il namespace K sono state lette le due tabelle e i due accessi diretti di tests/wire-contract.test.ts, con 32 chiavi legate all'hash del file. Il caso dinamico è limitato a schemi riconosciuti sintatticamente, compresi gli indici stabili di Promise.all. Un uso sintattico non dimostra l'esercizio del codice o il suo corretto funzionamento. Nessun collegamento aumenta la lettura manuale.

I due riferimenti irrisolti sono gli import di tipo SessionState in kernel/tests/protected-latest.test.ts e kernel/tests/regression-features.test.ts. La verifica TypeScript separata riproduce 11 errori totali nelle due fixture, inclusi i due TS2305. Entrambi i file e l'entrypoint sono invariati rispetto al pin. Eseguite 18 prove su Node 24 e 26 senza errori a runtime. Le fixture richiedono review umana prima di ogni modifica in kernel/. Non rimuovere i casi o allentare il typecheck. La vista non modifica i pacchetti, la compilazione o il registro. Si può omettere per consultare i soli collegamenti diretti.

## ADR 111 · Compatibilità dei test del kernel

Fase 0. I 278 file del kernel pubblicati sono identici al pin, compresi 171 file di test. Nella verifica aggiuntiva [estesa ai test](../../audit/tsconfig.kernel-tests.json) TypeScript 5.9.3 e @types/node 22.20.1 rilevano 793 diagnostiche in 125 file. Fra queste, 363 TS18048 e 102 TS2532 indicano valori potenzialmente non definiti. Il [registro per riga](../../audit/kernel-fixtures.json) comprende anche i file senza rilievi. [Riproduzione](../../audit/README.md#kernel-fixture-compatibility). Il controllo ufficiale dei sorgenti passa. Il controllo aggiuntivo termina con codice 2 anche se il risultato coincide con il registro. Le due verifiche hanno insiemi di input diversi.

I job pubblici del kernel sono dedicati alla configurazione ufficiale e all'esecuzione di tutti i test TypeScript del pacchetto sui due sistemi e sulle due versioni Node. Il successo a runtime non elimina i difetti dei tipi. La correzione delle fixture sotto kernel/ richiede review umana, compresa la verifica che i nuovi valori di prova rispettino le intenzioni degli autori. Nessun cambiamento ai sorgenti, alle regole o ai contratti di compilazione upstream.
