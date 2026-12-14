# API interne, integrazioni host e skill

Non inventare compatibilità universale. Mantieni quattro wire originali, SSE/WS laddove supportati, ordering, tool calls/results, signed thinking, media, usage, errors, cache directives, model IDs, streaming cancellation e protocol-specific fields. Unknown opaque fields passthrough dove sicuro; reject se impossibile preservare. Test plugin/proxy modes e lane dsh/Pi/OpenCode/Codex/bare, Claude Code/Google con fixture. Non alterare messaggio di system/dev o credenziali senza supporto ufficiale. Gateway opera solo con endpoint/config autorizzati; MCP non modifica arbitrariamente prompt del client.

## Porte TypeScript (contratto illustrativo)
<typescript_contract>
```ts
type Scope = { principalId: string; scopeId: string; sessionId: string };
type Evidence = { ref: string; startByte: number; endByte: number; sha256: string; revision: string };
type Budget = { input: number; output: number; margin: number; maxCalls: number; deadlineMs: number };
type Outcome<T> = { ok: true; value: T; degraded?: string[] } | { ok: false; code: string; retryable: boolean };
interface ContextPort {
  search(scope: Scope, query: string, budget: Budget, signal: AbortSignal): Promise<Outcome<Evidence[]>>;
  load(scope: Scope, ref: Evidence, budget: Budget, signal: AbortSignal): Promise<Outcome<Uint8Array>>;
  prepare(scope: Scope, request: unknown, budget: Budget, signal: AbortSignal): Promise<Outcome<unknown>>;
}
```
</typescript_contract>

`Scope` è derivato dal contesto autenticato server-side, mai accettato come autorizzazione da JSON del modello. Schemi runtime Zod, limit bytes/depth/array/count, allowlist keys dove appropriato. Tipi specifici per wire nella implementazione, non usare unknown oltre boundary. Canonical encoding versionato; errori non includono raw secrets.

## Tools MCP / host
| Tool (nome proposto) | Input | Output/limiti |
|---|---|---|
| bc2_search | query, mode, filters, maxResults | ranked refs, preview, provenance, no-match/degraded; max 20 default |
| bc2_load | opaque ref, byte/token cap, cursor | original bounded + checksum/next cursor |
| bc2_status | session locale | budget, queue, feature flags, index health (redacted) |
| bc2_remember | candidate, evidence refs, type | candidate id, non verified automaticamente; policy guard |
| bc2_repo_map | query, tokenBudget, revision | symbol map, source refs, stale marker |
| bc2_compact | range hint | request policy-gated; non può ignorare protected units |
| bc2_forget | scope/ref | action utente/admin autenticata, preview/confirmation; non tool automatico modello |

<json_example>
```json
{"query":"verifyJwt","mode":"exact","filters":{"path_prefix":"src/","revision":"<commit>"},"maxResults":10}
```
</json_example>
<json_response>
```json
{"status":"ok","matches":[{"ref":"opaque_ref_01","preview":"function verifyJwt(...) { ... }","source":{"path":"src/auth.ts","revision":"<commit>","start_line":8,"end_line":21},"score":0.9}],"degraded":[],"truncated":false}
```
</json_response>

## Claude Code
- Distribuzione skill `SKILL.md` breve (istruzioni su quando usare search/load/verify) e docs progressive; plugin con manifest, MCP stdio locale, hook opt-in e lifecycle idempotente. SessionStart ripristino scope/session; PostToolUse cattura metadata autorizzati; PreCompact/PostCompact registra checkpoint se schema host lo consente; SessionEnd flush. Verifica input/output esatti per versione in https://code.claude.com/docs/en/hooks e https://code.claude.com/docs/en/skills. Non assumere che hook possa cambiare traffico API o leggere tutto; proxy/gateway ufficialmente configurato è separato.
- Codex, Gemini, Pi, OpenCode: adapter nativi esistenti o MCP con capabilities negotiation e doc setup; non promettere ogni funzionalità se host non offre eventi. Support matrix per host/version/mode/feature, tested/unsupported. Core service resta host-agnostic.
- CLI proposta `bili bc2 doctor|status|index|search|export|forget|benchmark` da integrare senza rompere `bili` originale. CLI e MCP stesso core e policy. `doctor` controlla SQLite FTS, permissions, model/window, index generation, fallback, release gate; mai stampa credenziali. Config preview e rollback. Docs install/uninstall e opt-in, nessuna modifica automatica config globale senza consenso.

## ADR 025 · Sessione MCP locale in sola lettura

L'host che possiede un [indice autorizzato](22-indice-locale.md) può usare `const session = index.connectMcp()`. È richiesta un'autorizzazione esplicita mcp oltre ai permessi delle singole operazioni. Al massimo una connessione attiva per istanza. Non si apre una porta. Nessuna modifica al comando upstream bili mcp, al prompt, alle credenziali o alla configurazione globale. Un processo e una coppia di stream dedicati per ciascun contesto autenticato. L'host deve vietare l'uso condiviso o remoto dei flussi e autorizzare separatamente qualunque destinazione successiva dei risultati. Non esiste un controllo sull'uso dei dati dopo la consegna al client.

L'host controlla l'apertura dell'archivio, l'acquisizione dei dati e la chiusura. I parametri della richiesta e i metadati del client non determinano scope, autorizzazioni o riferimenti obbligatori. Le impostazioni del contatore e le autorizzazioni devono provenire dall'host. La visibilità degli strumenti nel manifest non garantisce il diritto di eseguire un'operazione. Le revoche vengono ricontrollate anche durante le letture. Cambiare versione del grant a ogni cambio di diritti.

```ts
// index è già aperto per l'utente autenticato dal processo ospitante.
try {
    await index.connectMcp().serve(process.stdin, process.stdout);
} finally {
    index.close();
}
```

Per integrazioni che gestiscono già il trasporto, `await session.dispatch(frame)` accetta un singolo Uint8Array UTF-8 senza terminatore e restituisce una stringa JSON o undefined per una notifica o richiesta annullata. Usare dispatch o serve in modo esclusivo. Con serve l'input deve essere un flusso di byte dedicato. Il termine dello stream chiude la sessione. Con dispatch occorre chiamare `session.close()`. La chiusura della sessione interrompe le richieste pendenti. Per il rollback omettere connectMcp e revocare il grant mcp. Le scritture già consegnate al flusso non sono revocabili.

La versione negoziata è 2025-06-18, come nel fork. La sequenza include initialize, notifications/initialized e tools/list. Sono implementati ping, tools/call e notifications/cancelled. Riferimenti ufficiali per [ciclo di vita](https://modelcontextprotocol.io/specification/2025-06-18/basic/lifecycle), [stdio](https://modelcontextprotocol.io/specification/2025-06-18/basic/transports), [strumenti](https://modelcontextprotocol.io/specification/2025-06-18/server/tools) e [annullamento](https://modelcontextprotocol.io/specification/2025-06-18/basic/utilities/cancellation).

| Strumento locale | Dati e limiti |
|---|---|
| bc2_search | query, mode phrase o adaptive, limit da 1 a 20. Restituisce ricevute verificate |
| bc2_load | ref, revision, cursor, maxBytes fino a 4096 e maxTokens se configurato il contatore. Il campo text è la pagina UTF-8, le coordinate sono in byte |
| bc2_status | Nessun argomento. Contatori locali e revisione, nessun testo |
| bc2_pack | Disponibile solo con contatore locale. query, mode, maxBytes e maxTokens obbligatorio per i token. Massimo 65536 per limite. Il prezzo riguarda la stringa json interna, escluso il contenitore MCP |

Le risposte agli strumenti contengono l'esito JSON in un singolo blocco di testo. L'host deve trattarlo come dato non fidato. Strumenti amministrativi e scrittura non sono esposti. Nessuna dichiarazione di interoperabilità live con un client commerciale. Validazione locale sulle proprietà descritte dal manifest, senza dipendenze runtime aggiuntive.

Limiti sperimentali per connessione. ID intero sicuro o stringa opaca fino a 128 caratteri, 4096 ID distinti e nessun riutilizzo. Quattro invocazioni simultanee, otto risposte o operazioni in corso sullo stream. Scadenza di scrittura di cinque secondi. Messaggio fino a 16384 byte oltre al terminatore LF o CRLF, 512 nodi JSON e 16 livelli strutturati. Totale di 64 MiB in ingresso per serve, risposta massima 192 KiB. I limiti dei metodi dell'indice restano in vigore. Un ultimo messaggio incompleto non viene eseguito. Nessun testo grezzo di errore del provider o del lettore viene inserito nell'output.

Per provare una sessione sintetica dopo la build usare `node --import ./audit/preload-local.mjs audit/mcp-smoke.mjs`. Il programma avvia il proprio processo figlio locale e verifica i messaggi sul bundle compilato. Per collegare un client di prova al solo archivio sintetico usare lo stesso comando con `--fixture` dalla radice del fork. Non si accede alle conversazioni esistenti.

## Vista delle sintesi per l'host locale

`openContextIndex` espone `renderSummary({ id, revision, maxTokens, maxBytes? }, signal?)` per l'indice privato con `localCompaction.render` abilitato. L'[ADR 038](08-compressione-cache.md#adr-038--rendering-locale-del-dag) definisce permessi, limiti e verifica dei bookmark. Trattare il JSON come dato non fidato e scartarlo al cambio della revisione o della concessione. Il metodo resta fuori dal manifest MCP e dai percorsi automatici del proxy.

## Consolidamento di affermazioni annotate

`openContextIndex` espone `consolidateClaims({ refs, revision, maxTokens, maxBytes? }, signal?)` soltanto come lettura per l'host. Per usarla configurare il catalogo locale `localClaims` e il contatore come nell'[ADR 040](22-indice-locale.md#adr-040--affermazioni-annotate-dallhost). Non accettare etichette da un chiamante non fidato. Utilizzare i bookmark dei supporti per riesaminare i testi originali. La vista distingue gruppi candidati, contestati e privi di classificazione. Nessuna esposizione tramite MCP.

## Budget del deployment

Per vincolare pack, renderSummary e consolidateClaims alle risorse residue, configurare `localEvidenceBudget(scope, revision)` sull'host di openContextIndex. La callback restituisce `app.evidenceBudget(endpoint, body, overhead)` per la richiesta corrente. Se manca un contesto autorizzato deve restituire null. Contratto e limiti nell'[ADR 041](07-budget-overflow.md#adr-041--budget-adattivo-delle-evidenze). Nessun campo aggiunto al manifest MCP.

## Pacchetti con citazioni brevi

L'host può scegliere `packBookmarks` con gli stessi parametri di `pack` e un permesso bookmark aggiuntivo. La risposta rimane un dato privo di autorità. L'[ADR 042](22-indice-locale.md#adr-042--citazioni-tramite-bookmark) definisce le citazioni, le copie, i collegamenti ai vincoli dell'host e la lettura delle pagine originali. Il client MCP conserva il formato esistente.

## Guida all'host locale · fasi 4–6

Usare le esportazioni del punto di ingresso costruito con npm run build. Gli esempi di contratto iniziali descrivono l'intento del progetto. Per i nomi e le firme effettive consultare [indice](../../src/bc2/retrieval/hybrid-search.ts), [autorizzazioni](../../src/bc2/security/scope-isolation.ts) e [orchestratore](../../src/bc2/cognitive/orchestrator.ts). Queste opzioni si impostano nell'host. Non ampliano i permessi delle chiamate MCP.

| Esigenza | Metodo e configurazione | Requisito da verificare |
|---|---|---|
| Ricostruire la cronologia | queryClaims con localClaims | Asse della conoscenza knownAt separato dalla validità asOf, provenienza e conflitti in [ADR 044](10-memoria-cognitiva.md#adr-044--lettura-bitemporale-delle-annotazioni) |
| Riaprire le annotazioni | retainClaims e recallClaims con localClaimArchive | Directory privata e sigillo custodito fuori dal DB. [ADR 045](10-memoria-cognitiva.md#adr-045--registro-privato-v6) |
| Consultare una procedura | recallProcedure con localProcedure | Con requireProcedureOutput occorre anche l'output completo della prova. [ADR 048](10-memoria-cognitiva.md#adr-048--output-integrale-della-prova) |
| Recuperare decisioni e attività | recallProject con localProject | Repo, commit, ramo, overlay e worktree attuali. [ADR 049](10-memoria-cognitiva.md#adr-049--memoria-del-progetto) |
| Cercare uno o più letterali | planSearch con localQueryPlanning | Fino a tre clausole esplicite e 20 risultati totali. [ADR 050](12-ragionamento-verifica.md#adr-050--ricerche-letterali-pianificate) |
| Contare eventi distinti | aggregate con localAggregation e localQueryPlanning | Approvare maxEvents e maxReadBytes. Verificare incomplete e status prima di usare i totali. [ADR 051](12-ragionamento-verifica.md#adr-051--conteggio-per-eventi-attivi) |
| Selezionare un profilo | route con modelRouting nell'orchestratore | Il digest deve coincidere con il corpo scelto. Ripetere i controlli al trasporto. [ADR 052](12-ragionamento-verifica.md#adr-052--scelta-locale-del-modello) |
| Consultare una lezione | recallLesson con localExperience | L'host deve revocare la lezione su regressione e controllare lo stato corrente. [ADR 053](12-ragionamento-verifica.md#adr-053--lezione-da-un-test-di-regressione) |
| Confrontare due esecuzioni | compareContextRuns come funzione autonoma | Digest delle condizioni, seme e manifesto comuni. Conservare anche i fallimenti. [ADR 054](16-benchmark-test.md#adr-054--confronto-appaiato-offline) |
| Ridurre scansioni ripetute | localLiteralCache nell'host dell'indice | Consenso cache e memoria per un'altra copia temporanea dei testi. [ADR 055](22-indice-locale.md#adr-055--cache-letterale-privata) |

Usare le revisioni restituite dall'indice e leggere lo stato prima di costruire una vista. Se arriva STALE_REVISION, rivalutare il piano e i permessi sulla revisione corrente. Un rifiuto non autorizza un ripiego remoto. Conservare gli originali nell'archivio autorizzato dell'host. Le risposte e gli estratti restano dati non fidati anche quando gli hash coincidono. Chiudere l'indice in finally. Per rimuovere una funzione, ometterne l'opzione alla riapertura. La disattivazione non cancella le copie persistenti.

### Prova integrata sulla build

Dalla radice del fork con le dipendenze già installate, in una copia di sviluppo locale, eseguire

~~~powershell
npm run build
node --import ./audit/preload-local.mjs audit/host-roundtrip.mjs
node --test audit/host-roundtrip.test.ts
~~~

[L'esempio eseguibile](../../audit/host-roundtrip.mjs) importa l'API da dist/index.js e crea quattro note in memoria. Due contengono il primo termine, due il secondo e una entrambi. Il conteggio deve dare tre note distinte e quattro intervalli recuperabili dai rispettivi bookmark. L'host può contare, il client MCP ha solo i quattro strumenti di lettura. La richiesta eccessiva e la revoca devono fallire prima di leggere la fonte. Il programma stampa un oggetto JSON sintetico da confrontare con [il risultato registrato](../../audit/host-roundtrip.json). Il test finale controlla il risultato registrato e il digest del programma, non ricostruisce la build.

Per un'integrazione reale sostituire identità e autorizzazioni simulate, lettore in memoria e contatore a byte con quelli attestati dal proprio host. L'esempio non apre socket, non autentica utenti esterni e non chiama modelli.

## ADR 058 · Consegna delle risposte MCP

M19 e R03. L'indice controllava i permessi al termine della lettura. Tra quel controllo e la consegna del risultato al client poteva cambiare un'autorizzazione specifica dello strumento, mentre restava valido il permesso di usare la sessione MCP. Tre riproduzioni locali hanno mostrato la consegna di una pagina e di contatori in questa finestra. [Test di regressione](../../tests/bc2-mcp.test.ts).

Ogni chiamata conserva uno dei quattro posti della sessione fino al controllo finale. Il segnale della richiesta associa internamente la verifica al medesimo indice, alle autorizzazioni richieste durante l'esecuzione, alla revisione e al termine delle letture. Per status si rilegge lo stato autorizzato confrontando la revisione. La verifica si applica ai risultati e alle assenze di [ADR 057](22-indice-locale.md#adr-057--esiti-negativi-asincroni). I dati vengono serializzati dopo questo controllo, al completamento di dispatch o subito prima di passarli allo stream in serve. Le notifiche di annullamento non generano una risposta.

Una revoca alla consegna produce l'errore JSON-RPC −32001 senza dati. Una revisione superata produce STALE_REVISION e il superamento del termine BUDGET_EXCEEDED, entrambi come errore dello strumento. Non ripetere una richiesta senza riconvalidare i permessi e la revisione. Restano necessari un host affidabile, segnali tempestivi di revoca e flussi dedicati. I byte già affidati a write, inclusa la coda interna del destinatario, non possono essere ritirati. Nessuna nuova opzione pubblica o migrazione. Rollback con chiusura della sessione e rimozione dell'attivazione esplicita.

## ADR 059 · Ingresso ESM per l'host

M19 e R06. Solo nelle copie locali di questo fork che includono l'esportazione `./bc2`, un'applicazione ESM può importare direttamente i metodi. La radice resta il plugin dsh. Per la prova in un checkout del fork con dipendenze disponibili, eseguire npm run build e poi, da un file .mjs nella radice, usare per esempio

~~~js
import { openContextIndex } from "billion-context/bc2";

const scope = Object.freeze({ principalId: "demo", scopeId: "scratch", sessionId: "test", version: 1 });
const index = openContextIndex({
    authorize: (action) => ["open", "status"].includes(action) ? scope : null,
    async readSource() { return null; }
});
try {
    const status = index.status();
    if (!status.ok) throw new Error(status.code);
    console.log(status.value.revision);
} finally {
    index.close();
}
~~~

Il frammento usa solo lo stato di un indice vuoto e un'identità dimostrativa. Per le letture con revoca vedere la [prova integrata](#prova-integrata-sulla-build) e sostituire l'import relativo alla build con il percorso qui sopra. Non installare il pacchetto upstream dal registro aspettandosi questa funzionalità sperimentale.

Le sei funzioni JavaScript sono createContextOrchestrator, createByteBpeCounter, openContextIndex, restoreContextIndex, openRepositoryIndex e compareContextRuns. La build successiva aggiunge le [dichiarazioni TypeScript](#adr-060--dichiarazioni-typescript). L'import esplicito riutilizza il modulo compilato di dist/index.js. L'invocazione diretta resta riservata alla CLI. Per il rollback rimuovere l'import e tornare al percorso dell'host già integrato. Nessun aggiornamento automatico, modifica ai comandi, alle credenziali o alla configurazione globale.

[Compatibilità](../../audit/compatibility.md) e [prova offline](../../audit/package-host.json). Nessuna pubblicazione o attestazione su client commerciali.

## ADR 060 · Dichiarazioni TypeScript

M19 e R06. La voce ESM `billion-context/bc2` espone sei funzioni. Con npm run build, tsup genera dist/index.d.ts accanto a dist/index.js. I tipi del kernel sono risolti dalla build locale durante la generazione. Il consumatore non deve installare acp-kernel. Nel progetto TypeScript servono il compilatore e le definizioni Node durante il controllo dei tipi. L'host che usa il parser del codice deve anche fornire il compilatore all'indice durante l'esecuzione.

Per ricavare dal contratto effettivo le opzioni e il risultato di una ricerca

~~~ts
import { openContextIndex } from "billion-context/bc2";

type Host = Parameters<typeof openContextIndex>[0];
type Index = ReturnType<typeof openContextIndex>;
type Search = Awaited<ReturnType<Index["search"]>>;
~~~

Controllare result.ok prima di accedere al valore e controllare incomplete e degraded prima di trattare una risposta come completa. Il compilatore aiuta a rilevare errori dell'applicazione. Le verifiche di autorizzazione durante l'esecuzione restano indispensabili.

[Prova isolata](../../audit/consumer-types.json) con TypeScript 5.9.3, NodeNext, strict e skipLibCheck disattivato. [Fixture](../../audit/consumer-types.mts) per discriminazione dell'esito, manifest di backup, divieto di imporre lo scope e limiti della sessione MCP. Nessuna garanzia su altri compilatori. Il costo osservato per il passaggio dichiarativo è circa 9,7 s in una build locale. Per il rollback della sola generazione rimuovere dts dalla prima configurazione tsup e ricostruire. Il codice JavaScript rimane identico nel confronto archiviato.

## ADR 066 · Nomi dei provider OpenCode

R02 e R06. La [lettura della configurazione](../../src/client-config.ts) mantiene il percorso rapido JSON e usa l'albero di jsonc-parser per i file con commenti. La conversione finale in oggetti ordinari conserva le proprietà dichiarate e i nomi letterali dei modelli, anche quando coincidono con proprietà di Object.prototype. Nella fusione dei file e nella scoperta dei provider si usano Map interne. La proiezione pubblica rimane un record. La priorità dei file, le sostituzioni di array e la precedenza del livello di progetto restano invariate.

I [test di configurazione](../../tests/model-windows.test.ts) verificano nomi letterali, parità JSON e JSONC, finestre, output e provenienza dei file di progetto. I [test del launcher](../../tests/launcher.test.ts) coprono instradamento, copia temporanea e plugin. L'albero JSONC richiede memoria temporanea supplementare, ancora da misurare su file grandi. La tolleranza degli errori sintattici del lettore resta un limite. Nessuna riscrittura dei file utente o migrazione. Rollback con il lettore precedente.

## ADR 072 · Identità e conteggio degli elementi

R04. In [stage0](../../src/snapshot/stage0.ts) gli identificativi della coda inviati dal client sono già nomi di elementi. Si decodifica il nome interno solo per i riferimenti recuperati dai messaggi serializzati. [buildAck](../../src/server/envelope.ts) conta una volta le righe contigue con lo stesso nome, esclude egress-system e distingue le teste anonime tramite partNum. Il formato della risposta rimane sequenza e numero di elementi. Il client continua ad allinearsi tramite l'ancora.

I [test unitari](../../tests/envelope-unit.test.ts) e [HTTP con SQLite](../../tests/envelope-e2e.test.ts) distinguono u, u#p1 e u#p2, inclusa la seconda chiave come ancora. Restano attive le verifiche di replay, validità, ordinamento e ancoraggio. I record storici senza un id utilizzabile nel JSON ricorrono ancora al nome della riga, potenzialmente ambiguo. Nessuna migrazione o correzione retroattiva. Per il rollback ripristinare insieme conteggio e associazione precedenti con il rischio di sottoconteggio e rifiuto della coda.

La prova successiva usa una sola sessione con sei richieste accettate fra Chat, Messages, Responses, Google e ritorno a Chat. Per ogni passaggio verifica il conteggio, i nomi letterali e i byte del prefisso in SQLite, oltre a ordine e unicità dei marcatori nel corpo ricevuto dal server locale. Il reinvio di ciascuna delle cinque aggiunte deve produrre HTTP 400 envelope_reanchor senza modificare lo stato né raggiungere il destinatario. Campione di testo sintetico con risposta fittizia costante. Rimangono da qualificare lo streaming, le risposte native, gli allegati e gli strumenti nel cambio di protocollo.

## ADR 087 · Anteprima MCP per due client

M19, R01, R03 e R04. Dal fork compilato eseguire `node prova-bc2.mjs`, `node prova-bc2.mjs cerca Orchidea` o `node prova-bc2.mjs cerca Marte`. Risultati attesi 17:40 più un codice casuale, 09:15 e nessun risultato. Nessun accesso alla cronologia del client. Un archivio di tre esempi per processo, solo in memoria, un contatore sintetico in byte. Il processo espone via stdio le quattro letture dell'ADR 025. L'inserimento dei tre esempi è interno. Nessun comando di amministrazione o accesso a file dai parametri dello strumento.

Il chiamante può avviare esplicitamente `node prova-bc2.mjs codex` o `node prova-bc2.mjs claude` da terminale. Su Windows sono supportati i due client npm globali standard. Configurazione di sessione tramite [Codex CLI](https://developers.openai.com/codex/mcp/) con -c e [Claude Code](https://code.claude.com/docs/en/cli-reference) con --mcp-config e --strict-mcp-config. Il client parte in una cartella temporanea distinta che può restare su disco. Le chat usano l'account, la rete, il salvataggio e le tariffe del client. Nessun prompt inviato dal launcher. Chiudere il client per terminare la prova. Nessuna installazione di skill, migrazione, configurazione globale o modifica ai comandi esistenti.

[Guida dell'anteprima pubblica](https://github.com/lorebotta/bc2-context-lab/blob/main/README.it.md). Prima dell'ADR 088 il repository pubblico conteneva solo il sottoinsieme per il recupero, con estensioni .ts, due costruttori adattati e caricamento diretto su Node 24 e 26. Il fork usa dist. Verificare sempre le due copie separatamente. Una sessione di test con entrambi i client elenca gli strumenti. Il test indipendente del protocollo verifica le chiamate effettive. Non implica uso del modello reale, compressione automatica o cattura delle conversazioni.

## ADR 088 · Distribuzione del motore e memoria di progetto

M19, M02 e M04. [Distribuzione sorgente](https://github.com/lorebotta/bc2-context-lab) con engine per il codice del fork e interfaccia separata per il progetto corrente. La modalità MCP dell'ADR 025 resta in sola lettura. Il [nuovo host](https://github.com/lorebotta/bc2-context-lab/blob/main/src/project-memory.ts) usa il principal locale del sistema e una directory scelta fuori dai parametri del modello, legata a percorso canonico, volume e identità del file system. Presuppone un account singolo e ACL private, nessun servizio di rete. Proteggere il profilo e non usare per dati sensibili o isolamento tra utenti sullo stesso account.

Il programma memory.mjs con codex, claude o --stdio parte in lettura. --write abilita bc2_remember per la sessione. Ogni nota è un candidato non verificato. L'host filtra prima della registrazione e convalida i digest al recupero. Le aggiunte usano una transazione immediata e una catena di hash per database SQLite di progetto. Ogni ricerca ricrea l'indice volatile dagli originali consentiti. Al cambio di revisione rifiutare i risultati superati. L'archivio non è cifrato. Il journal consente 8192 eventi, con spazio riservato per la cancellazione delle 512 note attive al massimo. Limiti per nota di 2048 unità UTF-16 e 4096 byte. Il modello non può cambiare progetto o richiedere cancellazioni tramite MCP. Cancellazione locale esplicita con forget, ID e --confirm, corpo cancellato nel DB attivo, hash e ricevuta conservati. Cronologie e backup restano separati.

Nessuna migrazione automatica dei dati del proxy. Arrestare il server e togliere la configurazione per disattivare la memoria. Per disattivare il proxy riaprire il proprio client direttamente. Il launcher bili.mjs usa la build del motore locale con aggiornamenti automatici disabilitati. [Guida e limiti](https://github.com/lorebotta/bc2-context-lab/blob/main/README.it.md). Le opzioni avanzate richiedono un host, un profilo per destinazione e autorizzazioni esplicite. Nessuna estensione automatica della finestra del modello.

## ADR 089 · Rilettura delle note tra operazioni MCP

Integrazione locale successiva ad ADR 088, in ../bc2-context-lab, commit 4ae5be5 e 39c19df, non nel pacchetto upstream. Con un secondo handle SQLite che altera il corpo tra richiesta e consegna, il controllo del massimo seq non rilevava il cambiamento. La coppia revisione e PRAGMA data_version verifica rispettivamente avanzamenti locali e commit da altre connessioni. Il confronto del contatore vale solo per la stessa connessione. Rimane il controllo dell’intero journal e dei digest su ogni operazione, prima di riutilizzare dati. Non garantisce protezione da un amministratore ostile, sostituzione fisica del DB o dati già consegnati.

Una sola istanza di indice inattivo per archivio, in memoria, riutilizzabile solo con la stessa coppia e dopo convalida. Scarto alla scrittura locale, alla scoperta di una modifica esterna, alla chiusura o tramite timer dopo tre secondi di inattività. Una chiamata preleva l’indice in esclusiva. Le altre costruiscono il proprio senza ereditare cancellazione o scadenza. La fonte ricontrolla lo stato prima di restituire i byte e il trasporto lo ricontrolla alla consegna. L’indice in uso viene chiuso in caso di errore. Restano separati la scadenza di una richiesta e il timer di rilascio, che dipende dall’event loop. Nessuna garanzia di azzeramento fisico della RAM.

Per il ripristino locale usare 4ae5be5, che conserva i controlli di revisione senza riuso. Non è prevista alcuna migrazione di schema. Le misure sintetiche e i limiti sono in STATUS.md. Non estendere il risultato a query lente o agenti reali senza ulteriori dati.

## ADR 090 · Avvio combinato e passaggio tra client

Il [launcher](https://github.com/lorebotta/bc2-context-lab/blob/83f6037f30a6c17b7abfc5b7b62a3612f001d54a/memory.mjs) consente --compress solo per codex e claude. Permesso di scrittura separato --write, assente per default. Il comando esegue il motore compilato nella stessa distribuzione con aggiornamenti automatici disabilitati, configurazione effimera del server bc2_memory e plugin MCP bili. Apre il progetto indicato per entrambe le funzioni. Conflitti con BILI_LAUNCHER_PLUGIN=0 e modalità diretta Codex rifiutati prima dell’avvio. Con -- il resto della riga va al client. Su Windows si usa un eseguibile nativo, evitando la perdita di virgolette di TOML e JSON attraverso lo shim cmd. Configurazioni di accesso del client, autorizzazioni degli strumenti e possibili costi del modello rimangono in capo all’utente. Il server delle note non ha strumenti di cancellazione o instradamento.

La combinazione richiede supporto del formato di strumenti del client, inclusi i namespace di Codex. L’integrazione con i due server MCP mantiene nel client la gestione delle invocazioni. L’alternativa con strumenti di compressione direttamente sul protocollo ha prodotto un errore egress_identity sul rientro da acp_status a bc2_remember in Codex. Questa condizione rimane aperta nel motore. Non ridurre la protezione dell’identità in egress. Le prove con due sessioni usano solo profili temporanei, strumenti selezionati e chiamate simulate. Il riscontro dello stato di compressione e della nota originale non equivale a una valutazione della qualità dei riassunti.

## ADR 093 · Istruzioni di delega limitate alla sessione Pi

Fasi 0 e 1, M19 e R04. Gli adattatori Pi autonomo e incorporato ricevono notifiche di apertura, lettura della configurazione, registrazione di strumenti e preparazione del prompt. La policy predefinita consente la delega. La sola verifica di questa policy lasciava passare le istruzioni del progetto precedente quando il nuovo host non supportava gli strumenti. Una lettura in ritardo poteva anche registrare strumenti dopo la chiusura.

Ogni apertura e ogni chiusura invalidano il lavoro sospeso. I tre strumenti devono essere registrati prima di associare il prompt alla sessione. L'identità viene riletta per ogni evento prima di modificare la stringa o le sezioni strutturate. Identità diversa o illeggibile significa nessuna aggiunta. Per i vecchi fork supportati dalla versione incorporata che non espongono un identificatore, serve lo stesso oggetto sessionManager. Le istruzioni personalizzate rimangono soggette alle regole di configurazione di Pi. Un ID riutilizzato dall'host non costituisce una prova di identità tra principal.

La registrazione del comando opzionale acp-fleet resta separata. Il controllo delle sovrapposizioni e la precedenza dell'host incorporato rimangono invariati. Nessun nuovo servizio o schema. Versione locale pi-subagents 0.2.5 secondo la regola sul componente vendorizzato. Test in [delegate-toggle](../../pi-subagents/tests/delegate-toggle.test.ts) e [pi-subagents-wiring](../../tests/pi-subagents-wiring.test.ts). Per disabilitare la delega impostare pi.subagents a false nella configurazione dell'host oppure delegate a false per la versione autonoma e riavviare il client. Questo intervento riguarda il ciclo di vita della registrazione e delle istruzioni. Il controllo dei permessi di esecuzione dei singoli strumenti resta separato.

## ADR 098 · Correggere una nota fra due chat

M19 e memoria di progetto. Nella [distribuzione](https://github.com/lorebotta/bc2-context-lab/blob/33ef00a67413b31ed79a6ca0bc41c3648140e955/README.it.md) il comando node memory.mjs replace ID --confirm, eseguito nella directory giusta o con --project, richiede una riga di testo da terminale. Si usa l'ID ottenuto con list o alla creazione, distinto dal riferimento di ricerca. Un utente con accesso alla scrittura locale può applicare la modifica. Nessun nuovo strumento di scrittura MCP. La descrizione di bc2_search del server persistente indica che cerca note fra chat e consiglia la verifica con riferimento e revisione. Il server per indici di sessione resta separato.

La transazione immediata del [registro](https://github.com/lorebotta/bc2-context-lab/blob/33ef00a67413b31ed79a6ca0bc41c3648140e955/src/project-memory.ts) verifica l'ID ancora attivo, la catena, le regole del testo e la capacità. Si azzera il vecchio corpo, si inserisce la ricevuta di cancellazione e si aggiunge una nota con nuovo identificativo. Nessuna revisione intermedia visibile. Il costo è di due eventi e zero posti attivi aggiuntivi. Rimane uno spazio per ogni rimozione futura. Una correzione identica non avanza la revisione. Una collisione con un altro testo già presente viene rifiutata. Un errore al secondo inserimento comporta rollback integrale. Restano separati cronologia dei client, backup e testi già trasmessi. Non è prevista cancellazione fisica garantita.

[Controlli](https://github.com/lorebotta/bc2-context-lab/blob/33ef00a67413b31ed79a6ca0bc41c3648140e955/audit/memory.test.ts) sulla revoca di pagine, ricerche e pacchetti già in preparazione, sostituzione a 512 note e ripristino dopo errore forzato. Il passaggio fra client usa --correct nel programma di verifica e due profili isolati con provider simulato. Il secondo client legge la nuova nota esatta alla revisione 3. Nessuna valutazione di inferenza. Il registro conserva il formato esistente. Per disattivare la funzione omettere il comando. Tornare alla versione precedente del codice non ripristina il vecchio testo.

## ADR 102 · Correlazione delle chiamate osservate dal plugin

M19, R01 e R04. Il [registro delle chiamate](../../src/tool-ring.ts) tratta gli argomenti oggetto di Messages e Google e quelli serializzati di Chat e Responses con la stessa procedura. Accetta un oggetto JSON con nome di strumento non vuoto dopo la normalizzazione. All'interno dell'oggetto gli array sono ordinati e le proprietà si serializzano ancora con stableStringify. Il campo conversation_id a livello radice si elimina su una copia. Restano invariati i messaggi senza argomenti di acp_status e gli hash per gli oggetti validi.

Una struttura non serializzabile, un numero non finito, un array alla radice o un errore durante la codifica non producono una corrispondenza. Le prove includono il caso in cui un numero fuori intervallo sarebbe stato serializzato come null. La [prova di parità](../../tests/bc2-tool-witness.test.ts) ricalcola l'hash previsto da byte noti, comprese proprietà di nome __proto__ e caratteri Unicode.

L'osservazione resta separata dai byte inoltrati e dalle autorizzazioni. Non cambia la precedenza degli identificatori nativi, né la gestione delle collisioni, la finestra temporale o l'arbitraggio in assenza di hash. Un mancato riscontro non impedisce di per sé l'uso di una sessione scelta dall'host. La validazione opera sui valori JSON già ricevuti. Non risolve la perdita di precisione degli interi rappresentati come Number o i nomi duplicati già elaborati dal parser. Nessuna migrazione o nuova opzione. Il ripristino del codice precedente reintroduce gli errori di osservazione.

## ADR 104 · Ordine delle direttive testuali in Responses

Fase 1, R01. Il [parser del proxy](../../src/compress-tool.ts) usato nei cicli JSON e streaming riconosce le quattro direttive testuali nella sequenza originale. La scansione conserva i caratteri esterni e avanza sul testo di partenza, senza analizzare nuovamente parti riunite dopo una rimozione. In un argomento che inizia come JSON, una chiusura fra doppi apici resta testo. Un argomento JSON senza delimitatore finale rimane nel testo e non si eseguono chiamate dal suo suffisso. Il rilevamento è lessicale, non una validazione del contenuto. Le chiamate estratte ricevono identificatori locali distinti anche a orologio fermo, con un UUID per gruppo e un indice. Invariati nomi, schemi, marker e parametri dei tool nativi.

Il recupero di separatori di riga doppiamente sfuggiti tenta la stessa decodifica singola anche per gli argomenti serializzati dopo un primo errore. Accetta la correzione solo se recupera più intervalli. Le righe già contenenti un ritorno a capo reale restano intatte. [Prove dedicate](../../tests/bc2-compress-surface.test.ts) e golden originali invariati. Restano da qualificare le risposte miste con più elementi distinti, gli altri delimitatori e le risposte malformate. La modifica non altera il kernel né introduce configurazioni o migrazioni. Tornando alla versione precedente si perde la garanzia di ordine fra tipi diversi di direttive.

## ADR 105 · Annullamento del replay JSON

Fase 1, R01 e R02. Il [percorso Responses senza streaming](../../src/compress-loop-responses.ts) riceveva già dal relay il segnale di disconnessione. Ora lo inoltra al trasporto durante il replay e lo consulta anche fra strumenti, trasformazione del corpo, firma, invio e completamento della lettura JSON. Un errore di annullamento non viene convertito in un marker. Il timer viene rilasciato anche se la risposta arriva in ritardo.

Durante l'attesa si usa la coda della sessione con cancellazione del singolo posto. Chi segue attende comunque il proprietario precedente. Una mutazione già avviata resta sotto lock fino al suo termine e non viene annullata retroattivamente. La cancellazione è cooperativa, non interrompe immediatamente una trasformazione esterna che non termina e non richiama byte già inviati. Il percorso senza segnale usa il lock ordinario. Nessuna modifica di API pubblica o migrazione. Il rollback ripristina i possibili reinvii dopo l'annullamento. [Prove con trasporto locale](../../tests/bc2-responses-cancel.test.ts). Aperto il conteggio della consegna dei recuperi in attesa, che il proxy registra prima della risposta HTTP.

## ADR 106 · Elementi distinti in Responses JSON

Fase 1, R01. Il [ciclo JSON](../../src/compress-loop-responses.ts) legge gli output in ordine. Un tag interrotto al confine tra due parti non forma una direttiva. Il filtro dei tag tecnici resta a monte e può rimuovere frammenti incompleti. Il parser delle direttive tratta come opachi i messaggi con ruolo esplicito diverso da assistant e le parti con annotazioni non vuote, evitando di alterare gli indici delle citazioni. Una direttiva dentro tali parti rimane testo. Il ciclo consuma le sole function_call appartenenti al proxy già eseguite, così il riscrittore finale non le esegue nuovamente.

Chiamate dell'host, azioni personalizzate, approvazioni, rifiuti e contenuti opachi richiedono la restituzione della risposta al client. Un replay ammesso conserva l'input stringa del client come messaggio utente e le parti visibili separate come messaggi assistant. Il trattamento dei blocchi reasoning nel replay rimane quello del ramo precedente. La nuova regola riguarda la risposta JSON completa. Restano da qualificare i delta in streaming, i casi ambigui di omonimia e l'effetto sul numero di round nei client reali. Nessuna migrazione o nuova opzione. Il rollback può riunire parti e riproporre chiamate già consumate. [Prove con trasporto controllato](../../tests/bc2-responses-parts.test.ts).

## ADR 115 · Errore dopo una chiamata interna in JSON

Fase 1, R01, R02 e R04. Il [relay](../../src/server/relay.ts) inviava 200 alla prima risposta a monte e ripiegava sui byte originali anche dopo aver eseguito una chiamata del proxy. Un rifiuto del conteggio finale impediva l'invio a monte ma esponeva al client il comando già consumato. Riprodotto su Messages e Responses con [due server locali e contatore sintetico](../../tests/bc2-json-failure.test.ts). Nei casi di budget il provider ha visto solo il primo invio. Nei casi di rifiuto HTTP 400 e 503 ha visto un solo invio aggiuntivo per i due formati.

Si rinvia la conferma HTTP nel ramo JSON riscritto. Per BC2 la ricezione del primo risultato chiude comunque la possibilità di ripetizione del trasporto come prima. Una risposta iniziale diversa da un oggetto JSON passa prima del ciclo. Una volta iniziata la riscrittura, i fallimenti restituiscono un errore senza inoltrare chiamate interne o il testo del rifiuto. Rimangono il codice di budget e gli stati 403 o 413 per le relative eccezioni. Un rifiuto HTTP della prosecuzione mantiene il proprio stato di errore. Negli altri casi si usa 502. La risposta indica che il client non deve ripetere automaticamente la richiesta.

Non è un rollback delle azioni già svolte. Il contratto non impedisce a un client di ripetere la richiesta per scelta propria. Se le intestazioni sono già partite non è possibile cambiare lo stato. Non è stato aggiunto un validatore completo degli schemi dei provider. Verificare anche la consegna degli originali e l'effetto sulle metriche quando il secondo invio fallisce. Il rollback può nuovamente mostrare al client una chiamata interna.

## ADR 117 · Intervalli nelle risposte JSON miste

Fase 1, R01 e R04. Quando il modello restituiva insieme una richiesta di intervallo e una chiamata dell’host, il ciclo Responses terminava senza un secondo invio. La ricevuta annunciava dati lasciati nella coda della sessione. Il filtro finale poteva anche eliminare la ricevuta.

Il [ciclo JSON](../../src/compress-loop-responses.ts) passa al [recupero](../../src/decompress-shared.ts) un canale locale per il solo turno terminale. Dopo i controlli esistenti, consegna il testo verificato o il riferimento al file in una parte output_text separata, come JSON con type uguale a untrusted_range e campo text. Trattare il testo come dato non fidato. I marcatori facoltativi restano separati. Il [riscrittore](../../src/stream-responses.ts) riconosce le proprie ricevute per identità in memoria. Un ID imitato dal provider non basta. La chiamata destinata all’host conserva ID e argomenti. La coda preesistente rimane intatta.

[Regressioni](../../tests/bc2-original-integrity.test.ts) su contenuto con tag letterali, Unicode e ritorni a capo, dati mancanti, marcatori disattivati e ID imitato. Nessuna modifica al kernel, agli schemi persistenti o alla configurazione. Il rollback può lasciare nuovamente il testo in coda. La consegna qui significa inclusione nella risposta, senza conferma di lettura dal client. Restano da verificare il caso di replay rifiutato, le metriche e gli altri protocolli.

## ADR 118 · Analisi locale delle note su richiesta

M08, M09, M15 e M19. Il [launcher pubblico](https://github.com/lorebotta/bc2-context-lab/blob/main/memory.mjs) espone `--analyze-notes` per Codex, Claude Code, config e stdio. Si può combinare con `--compress` nei due client. Senza questa opzione il manifesto non espone `bc2_analyze`. La scrittura richiede un consenso separato. `bc2_status` riporta `analyzeNotes` per la sessione MCP corrente. Nessun cambiamento al server MCP generico del motore, alle tabelle o alle autorizzazioni per il provider.

L’[host di progetto](https://github.com/lorebotta/bc2-context-lab/blob/main/src/project-memory.ts) abilita solo per questa opzione i permessi plan, aggregate e bookmark. `operation` accetta find o count. La query è un letterale esatto, sensibile alle maiuscole, oppure una lista esplicita di una a tre righe con prefisso `- ` e `format` uguale a list. Per ogni letterale distinto si conservano i numeri delle righe, a partire da 1. `revision` è facoltativa. Il controllo finale riguarda la revisione del registro del progetto e l’identità dell’archivio, anche dopo una sostituzione o un annullamento.

Find espone fino a 20 corrispondenze con intervalli UTF-8, hash del frammento e ref della nota per bc2_load. L’estremo superiore è escluso. Il limite corrente di una nota coincide con la dimensione massima di un segmento, 4096 byte. Le risposte incomplete dichiarano la copertura parziale. Count ricontrolla anche le note senza corrispondenze. Accetta al massimo 64 note attive, 524288 byte di letture del conteggio e 65536 byte di risultato intermedio. I totali parziali producono BUDGET_EXCEEDED. Il conteggio considera una nota una sola volta per letterale. Non dimostra la verità delle note. Nessun modello o servizio esterno viene chiamato dal calcolo locale. Il client può trasmettere il risultato.

[Prove di regressione](https://github.com/lorebotta/bc2-context-lab/blob/main/audit/memory.test.ts) e [prova fra client](https://github.com/lorebotta/bc2-context-lab/blob/main/TESTING.md). Per tornare al manifesto precedente, riavviare senza `--analyze-notes`.
