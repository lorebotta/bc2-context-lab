# BC2 · compatibilità verificata in locale

Pin upstream `935d3ae3255da49070e7916de7e779a2847b4fe7`. Windows x64, Node 26.13.1. Ogni riga distingue ciò che è stato eseguito dai limiti ancora aperti. Le esecuzioni si sovrappongono e i loro conteggi non vanno sommati. I risultati storici del pin restano in [offline-results.json](./offline-results.json). Le prove successive sono in [phase1-offline.json](./phase1-offline.json) e [guida alle prove pubbliche](../../TESTING.md).

## Proxy sperimentale

| Protocollo | Destinazione simulata | Riscontro in tests/bc2-proxy.test.ts | Limite |
|---|---|---|---|
| OpenAI Chat | /v1/chat/completions | Invio misurato e rifiuto 413. te_0, scadenza, conflitti, nuovo turno e rilettura SQLite | Nessun modello commerciale |
| OpenAI Responses | /v1/responses | Invio misurato e rifiuto 413 | te_0 su questo formato verificato nel recupero in memoria |
| Anthropic Messages | /v1/messages | Invio misurato e rifiuto 413 | Nessuna attestazione di costo per media e thinking |
| Google | /v1beta/models/bc2-test:generateContent e streamGenerateContent?alt=sse | Modello dal percorso e rifiuto 413 su generateContent. Ricevute e testo su SSE anche con il plugin | Provider sintetico locale, nessuna misura sul servizio Google |

[Recupero esplicito a caldo](../docs/bc2/07-budget-overflow.md#adr-084--recupero-esplicito-della-sessione-residente) in tests/bc2-proxy.test.ts su Node 24.24.0 e 26.13.1. Per ciascun protocollo tre casi positivi con la stessa connessione SQLite e un rifiuto per sorgente modificata. Il chiamante è interno al fork. Nessuna operazione amministrativa esposta al client.

La [matrice SSE](../tests/bc2-proxy.test.ts) copre i quattro protocolli con e senza plugin e con e senza testo visibile. Sedici ricevute di 8000 token di ingresso ciascuna e otto campioni del primo testo, con prezzi di prova. Il protocollo di rete è reale su loopback, i contenuti del provider sono sintetici.

Le quattro prove HTTP verificano che il corpo accettato corrisponda ai byte misurati e che il provider simulato non riceva il corpo respinto. Con campioni testuali sintetici, le quattro risposte riportano 8000 token di contesto inclusa la cache una sola volta. Il recupero te_0 di [bc2-budget.test.ts](../tests/bc2-budget.test.ts) usa sui quattro formati un archivio in memoria e un contatore simulato. [La prova da 5,5 MB](../docs/bc2/07-budget-overflow.md#adr-092--segmenti-residui-nella-compressione-locale) con coda satura, persistenza e invio su loopback copre ora anche Responses, Messages e Google. In ogni protocollo sono stati riletti 121 messaggi originali. I valori del contatore sono sintetici.

## Client, trasporti e modelli

| Superficie | Riscontro | Cosa resta aperto |
|---|---|---|
| Codex CLI 0.171.0 | Launcher upstream con provider Responses simulato, home isolate, compressione e controllo, history, profili e concorrenza. 11/12 con uscita naturale, 1 skip Docker | Non attiva il misuratore BC2. Da verificare il caso di vecchie variabili del launcher senza configurazione del client |
| Plugin e protocollo envelope | Fixture HTTP locali e matrice delle decisioni upstream. 198/198 plugin, 17/17 envelope | Installazione e comportamento con utenti reali |
| Claude Code 2.1.329 e Codex 0.171.0 | [MCP con memoria di progetto e proxy](https://github.com/lorebotta/bc2-context-lab/blob/cc42da2b1a5726ac91e2e070ccbbe91838eb38a3/TESTING.md) con provider locali simulati. Trasferita una nota esatta tra i due client in entrambe le direzioni | Nessun confronto di qualità reale o misuratore BC2 di produzione |
| Pi 0.83.0 | [Selezione su Pi CLI](https://github.com/lorebotta/bc2-context-lab/actions/runs/49213786830), sei casi con provider simulato su Ubuntu, integrazione e componente su Ubuntu e Windows | Nessuna misura di qualità con modello reale |
| Gemini CLI, dsh, OpenCode | Nessuna convalida completa di BC2 sul client reale | Integrazione e parità da verificare separatamente per client |
| Trasporto | Server HTTP locale opzionale, invio diretto e trasporto iniettato | MITM, upgrade WebSocket e richieste fuori dal trasporto misurato esclusi dal risultato |
| qwen4-35b-a3b | Solo numeri della segnalazione #8536 e simulazione | Inferenza, template, tokenizer, costo reale, benchmark same-model |
| ByteLevel BPE | Tokenizer sintetico fissato da SHA-256, confronto con tokenizers 0.23.3, solo testo fino a 1 MiB | Nessun template del provider convalidato. Il callback di rendering è fidato |
| Sistema | Windows x64 locale e [selezione CI](https://github.com/lorebotta/bc2-context-lab/actions/runs/49214496272) su Windows e Ubuntu, Node 24 e 26 | macOS, arm64, Bun e isolamento di rete del processo nativo |

## Ripetizione e rollback

Usare la procedura di [audit](./README.md) e i comandi dei singoli controlli nel file JSON. Le prove Codex che eseguono il binario nativo richiedono un ambiente di test dedicato. Il filtro dei socket copre Node. Per Git dei processi figli del test è ammesso solo il protocollo file. Questi accorgimenti non offrono l'isolamento della rete del sistema operativo.

Il percorso BC2 si attiva esplicitamente con `createContextOrchestrator` e un profilo per destinazione e revisione. Per sospenderlo, fermare il listener sperimentale e usare il percorso originale senza questo wrapper. Ciò non annulla le modifiche condivise del fork come gli indici e le correzioni host. Per confrontare con il pin avviare il pin separatamente su un archivio di prova indipendente. Non sovrascrivere database attivi.

## Conteggio e proiezione prima del fold

Per ciascuno dei quattro protocolli, tests/bc2-proxy.test.ts usa un provider locale il cui prompt è il JSON canonico e un tokenizer ByteLevel sintetico. La prova copre il caso in cui solo il conteggio sul deployment attiva il recupero. Cinque scenari per protocollo con 12 messaggi lunghi e un ultimo messaggio breve, coda satura e digest abilitato.

- 6000 caratteri ripetuti per messaggio, invio invariato.
- 22000 e 28000, rispettivamente un fold e due fold con confronto dei corpi completi.
- 23000 e 24000, rispettivamente misura mancante e costo costante simulati al posto del normale conteggio. Nessun blocco applicato e nessun invio.

Nel report checks.foldProjection il campo exact indica l'indice della prima misurazione su byte identici per ciascuna lettura. Il valore null rappresenta una misura indisponibile. Prima di ogni prova si rileva la sequenza egress effettiva nella prima lettura del contatore. Il log iniziale di Responses può avere una riga di sistema in meno rispetto a Chat. Verifica del report con node --test audit/fold-projection.test.ts. La prova riguarda richieste solo testuali e non convalida i template commerciali o le trasformazioni dinamiche degli altri percorsi.

## Più intervalli · Chat te_0

Con il registro egress attivo, la coda piena e il digest abilitato, la prova confronta l'intera prima proiezione con digest e il corpo inviato. Ripete il confronto quando rimane un solo token libero. Il contatore a gradini è sintetico e la lunghezza esatta dipende dal rendering. Il test richiede parità tra i due corpi nella stessa esecuzione. Se la proiezione resta a 362186 token, richiede HTTP 413. Se la revisione cambia durante il conteggio della proiezione, richiede HTTP 409. Entrambi i casi verificano zero blocchi, zero credito, nessun contenuto di blocco in cache e nessun invio. L'originale prima della compressione rimane consultabile nel log. Il test non simula un crash durante la scrittura né un CAS tra processi.

## Sintesi del provider e passaggio di livello

In tests/bc2-proxy.test.ts il limite costante dopo le sintesi produce 413. Il server locale distingue le richieste di sintesi dal corpo principale e conta solo quattro POST di sintesi. In tests/issue2952-preflight-tier-recovery.test.ts il contatore del trasporto e la decisione sulla proiezione sono simulati separatamente. La misura del livello prova la separazione fra stato ipotetico e blocchi reali. La prova non copre la corrispondenza dei byte per le sintesi di livello superiore. In tests/preflight-transport-recovery.test.ts tre risposte vuote con stop regolare rendono disponibile una sola prova alla chiamata successiva. Un rifiuto strutturale forzato verifica l'identità di ogni sessione consegnata al salvataggio.

## Consumatore ESM locale del fork

Controllo della build 9354c5c0-dirty prodotta su Windows x64 con Node 26.13.1. Consumo su Node 24.24.0 e 26.13.1 con TypeScript 5.9.3 verificato in locale, 9/9 prove del manifesto e del postbuild più esecuzione isolata dello stesso pacchetto. Il comando npm.cmd può usare il Node della propria installazione. Il riscontro non copre build native su Node 24, Node 22, Linux o macOS. Vedere [controllo CI](README.md#m19--verifica-offline-della-build-corrente).

[ADR 059](../docs/bc2/13-api-integrazioni.md#adr-059--ingresso-esm-per-lhost). [Risultato](package-host.json) su Windows x64, Node 26.13.1. L'ingresso `billion-context/bc2` risolve a dist/index.js e restituisce le sei funzioni JavaScript. L'ingresso radice continua a risolvere al plugin dsh. Le prove importano l'host e controllano gli argomenti della CLI, la negoziazione MCP, le letture con citazioni, i conteggi e la revoca con un archivio sintetico. Nessuna installazione di dipendenze nell'applicazione di prova. La [verifica TypeScript](consumer-types.json) aggiunge dist/index.d.ts su TypeScript 5.9.3, NodeNext e strict. Restano aperti altri compilatori, matrice Node e sistemi operativi, installazione da registro e client reali.

## Prima richiesta dopo il recupero

[ADR 086](../docs/bc2/07-budget-overflow.md#adr-086--primo-turno-dopo-il-recupero). Per ciascuno dei quattro protocolli, avanzamento della sola sequenza dei blocchi e nuova risposta durante la coda su SQLite locale. Otto rifiuti prima delle modifiche locali, nessun invio. Dopo il primo commit valido, quattro turni ulteriori riusciti. Verificato su Node 24 e 26.

## Anteprima M19 per due client

[ADR 087](../docs/bc2/13-api-integrazioni.md#adr-087--anteprima-mcp-per-due-client). Windows x64, Codex CLI 0.171.0 tramite app-server e Claude Code 2.1.329 tramite canale di controllo. Quattro strumenti rilevati da ciascun client su clone isolato con Node 24.24.0 e 26.13.1. Test su protocollo e dati sintetici con `node --test audit/preview.test.ts` e verifica opzionale `node audit/preview-clients.mjs` sul clone pubblico. I client nativi non sono in una sandbox di rete. Nessuna sessione di modello verificata. La prova riguarda le CLI da terminale.
