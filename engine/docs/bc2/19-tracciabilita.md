# Matrice di tracciabilità

Le sezioni del testo incollato sono tutte preservate nei file `originale/`, in ordine di riga, e trasformate in requisiti nei documenti indicati. Gli elementi grafici convertiti in testo (anche etichette dei simulatori, percentuali e link) restano nel sorgente. Non riprodurre widget interattivi in runtime salvo necessità: i valori sono configurazioni e fixture, non requisiti UI. Le scelte aggiunte sono segnalate come proposte.

| Sezione originale | Specifiche |
|---|---|
| Introduzione, obiettivo, 1 miliardo token | 01, 04, 15, 16 |
| 1, 1.1 inventario, architettura | 02, 04, 05 |
| 2, 2.1 baseline e overflow | 02, 07, 16, 17 |
| 3.1 hybrid / substring, esempi | 02, 09 |
| 3.2 semantic Map/FNV/cosine/cache/batch | 02, 09 |
| 3.3 role weights | 02, 06, 09 |
| 3.4 token stima/CJK/BPE | 02, 07 |
| 3.5 invarianti e SMT | 02, 06, 16 |
| 4.1 RLM | 12, 18 |
| 4.2 LCM | 08, 12, 18 |
| 4.3 APEC | 08, 16, 18 |
| 4.4 Bookmarking | 08, 18 |
| 4.5 Hindsight | 10, 12, 18 |
| 4.6 ulteriori paper, SimpleMem | 10, 16, 18 |
| 5 architettura cognitiva | 04, 05 |
| 6.1–6.20 tutti i moduli | 04 (M01–M20), 07–16 |
| 7 retrieval e simulatore pesi | 09 |
| 8 progetti, embedding, stack TS | 03, 09, 11, 18 |
| 9 quattro stati e simulatore token | 07 |
| 10 layout file | 04 |
| 11 benchmark, target, ablazioni | 16 |
| 12 sei fasi | 17 |
| 13 non-obiettivi | 01, 12 |
| 14 audit effettivo, licenza | 02, 18, 20 |
| Conclusione (RLM+LCM+APEC+Hindsight+SimpleMem+Graphiti+Code Intelligence) | 01, 04, 08–12, 18 |

## Requisiti verificabili
R01 storage integrity -> I1/I3, 05/06/08/16; R02 budget -> I4, 07/16; R03 ACL -> I2/I5, 14/16; R04 compatibility -> 02/06/13/16; R05 measured quality -> 16/17; R06 local-first/rollback -> 03/13/15/17. Moduli M01–M20 sono elencati individualmente in 04. Aggiornare matrice con test path, commit e risultato quando Claude Code implementa.

## Evidenza locale al 13 dicembre 2026

Queste righe collegano ciascun requisito P0 a un controllo rappresentativo del fork. Una prova parziale non chiude il requisito. I comandi, le esclusioni e le esecuzioni precedenti sono in [STATUS.md](../../STATUS.md), nella [matrice di compatibilità](../../audit/compatibility.md) e nel [report della fase 1](../../audit/phase1-offline.json).

| ID | Stato | Commit | Prova | Risultato osservato | Verifica mancante |
|---|---|---|---|---|---|
| R01 | parziale | de3b1e653 | tests/bc2-fold-wal.test.ts | Riavvio dopo uscita durante una transazione di messaggi, blocchi ed eventi F. Recuperato lo stato precedente o il gruppo intero | Conflitti persistenti, ripristino e revoche per tutti gli indici derivati |
| R02 | parziale | 78868f075 | tests/bc2-proxy.test.ts | Caso te_0 simulato con 121 originali, un invio entro budget e nessuna scrittura a costo invariato | Contatori reali per deployment, plugin nativi e percorsi oltre HTTP |
| R03 | parziale | e338ef975 | tests/bc2-consent.test.ts | Revoca prima del trasporto, canary e controllo DNS in tests/bc2-proxy.test.ts | Isolamento dei progetti, autorizzazioni e segreti in tutti gli indici e i job |
| R04 | parziale | 63d4574b8 | tests/bc2-orchestrator.test.ts | Quattro corpi HTTP invariati a destinazione, inclusi esempi di strumenti, media e firma | Copertura di tutti gli host e dei trasporti connessi |
| R05 | non eseguito | — | — | Il benchmark del proxy con provider simulato misura la latenza locale | Confronto a parità di modello con costo per successo e qualità |
| R06 | parziale | 63d4574b8 | tests/bc2-wire-budget.test.ts | Invii legacy isolati dal controllo BC2, nessun servizio a pagamento | Ripristino della configurazione e degli archivi su tutte le piattaforme |

M01, M02, M03, M04, M05, M06, M07, M08, M09, M10, M11, M12, M13, M14, M15, M16, M17, M18, M19 e M20 sono sperimentali. Per M19 e R03, [ADR 058](13-api-integrazioni.md#adr-058--consegna-delle-risposte-mcp) e tests/bc2-mcp.test.ts verificano la revoca durante la consegna al trasporto. Per M02, M19 e R03, [ADR 057](22-indice-locale.md#adr-057--esiti-negativi-asincroni) e tests/bc2-literal-cache.test.ts e tests/bc2-mcp.test.ts verificano la revoca prima della restituzione di un esito negativo. Per M02 e R03, [ADR 055](22-indice-locale.md#adr-055--cache-letterale-privata) e tests/bc2-literal-cache.test.ts coprono equivalenza con SQLite, revoca e scadenza. Per M20, [ADR 054](16-benchmark-test.md#adr-054--confronto-appaiato-offline) e tests/bc2-evaluation.test.ts coprono denominatori, costi e incertezza sui casi appaiati. R05 resta aperto. Per M17, [ADR 053](12-ragionamento-verifica.md#adr-053--lezione-da-un-test-di-regressione) e tests/bc2-experience.test.ts verificano la catena di evidenze, la scadenza e il ritiro. Per M18, [ADR 052](12-ragionamento-verifica.md#adr-052--scelta-locale-del-modello) e tests/bc2-model-router.test.ts verificano la scelta in base a capacità, costo e consenso. Per M09, [ADR 051](12-ragionamento-verifica.md#adr-051--conteggio-per-eventi-attivi) e tests/bc2-query-plan.test.ts verificano conteggi, terminazione, copertura e revoca. Per M08 e M15, tests/bc2-query-plan.test.ts e [ADR 050](12-ragionamento-verifica.md#adr-050--ricerche-letterali-pianificate) coprono ricerca limitata e verifica degli intervalli. Per M03, M14 e R03, tests/bc2-project.test.ts e [ADR 049](10-memoria-cognitiva.md#adr-049--memoria-del-progetto) verificano la corrispondenza di progetto e checkout. Per M04 [ADR 046](10-memoria-cognitiva.md#adr-046--procedure-con-prova-di-test) e tests/bc2-procedural.test.ts coprono la verifica e l'invalidazione di una procedura. [ADR 048](10-memoria-cognitiva.md#adr-048--output-integrale-della-prova) lega la prova al digest dell'output. Per M03, M05 e M16, tests/bc2-temporal.test.ts e [ADR 044](10-memoria-cognitiva.md#adr-044--lettura-bitemporale-delle-annotazioni) verificano la conoscenza alla data richiesta, la validità, i ritiri e le fonti. [ADR 045](10-memoria-cognitiva.md#adr-045--registro-privato-v6) tratta la persistenza e le prove di ripristino per R03 e R06. Per M01, M10 e M12, tests/bc2-evidence-budget.test.ts e [ADR 041](07-budget-overflow.md#adr-041--budget-adattivo-delle-evidenze) verificano la riserva disponibile per le evidenze. [ADR 047](07-budget-overflow.md#adr-047--budget-dopo-la-rilettura) copre il cambio di budget durante le letture finali anche per M03, M04 e M05. Per M10 vedere anche [ADR 042](22-indice-locale.md#adr-042--citazioni-tramite-bookmark) e audit/pack-bookmarks.test.ts sulla conservazione degli estratti. Per M10, R02 e R06, tests/bc2-dag.test.ts copre il [rendering locale](08-compressione-cache.md#adr-038--rendering-locale-del-dag) con contatore sintetico, revoca, mutazione e recupero dei byte. La [priorità limitata](08-compressione-cache.md#adr-037--precedenza-limitata-del-preflight) è coperta da tests/bc2-queue.test.ts per R02 e R06. Per M12 vedere tests/bc2-pack.test.ts a 76a409fef sull'identità esatta e [ADR 039](22-indice-locale.md#adr-039--verifica-delle-citazioni-dopo-la-misura) per la rilettura dopo il conteggio. Le affermazioni annotate e gli intervalli in tests/bc2-claims.test.ts sono descritti in [ADR 040](22-indice-locale.md#adr-040--affermazioni-annotate-dallhost). Per M13 vedere tests/bc2-provider-cache.test.ts a 728ae5a93 e [ADR 035](08-compressione-cache.md#adr-035--prezzo-delle-ricevute-e-tempo-al-primo-testo) sulla copertura parziale del costo e del primo testo. [ADR 036](08-compressione-cache.md#adr-036--ricevute-per-tentativo-sse) collega R03–R06 alle prove delle continuazioni in tests/bc2-proxy.test.ts. Per M02 e M19 vedere [ADR 043](22-indice-locale.md#adr-043--rilettura-delle-pagine-misurate) e tests/bc2-index.test.ts per la convalida finale delle pagine. Il ripristino a fa67ec7dc e la cancellazione a d94145275 sono verificati in tests/bc2-index-disk.test.ts. Per M06 e M07 vedere tests/bc2-vector.test.ts a c019e9411 e tests/bc2-reranker.test.ts a f539ef066. Per M14 e R03, [ADR 056](23-indice-codice.md#adr-056--ricerca-per-termini-dei-simboli) e tests/bc2-ast.test.ts verificano la ricerca per termini e la revoca anche in assenza di risultati. Per M14 il grafo sintattico e la lettura a pagine sono verificati in tests/bc2-ast.test.ts a 3bd6615e4. I limiti dei test locali sono descritti in [22](22-indice-locale.md) e [23](23-indice-codice.md). Il filtro TCP dell'harness è verificato in audit/local-sockets.test.ts a 16be25109. Il controllo sulle fonti di 2ed63deec è verificato in tests/preflight-transport-recovery.test.ts e tests/issue2952-preflight-tier-recovery.test.ts. La gestione delle risorse di M10 comprende tests/bc2-queue.test.ts a fc0c0fc09. Il confronto delle revisioni in memoria precede la pubblicazione. Con entrambi i registri egress, tests/bc2-proxy.test.ts a de3b1e653 verifica anche il commit congiunto, il rifiuto e il nuovo tentativo su quattro protocolli. tests/egress-fold-atomic.test.ts a b4ee8637b controlla le scritture ignorate. Per il ripristino dopo rifiuto in prelettura rimane la prova tests/issue5219-bounded-boot-decode-cap.test.ts a 4761e5292. Nessuno dei venti moduli ha superato tutti i criteri di accettazione.
