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

[Guida dell'anteprima pubblica](https://github.com/lorebotta/bc2-context-lab/blob/main/README.it.md). Il repository pubblico contiene solo il sottoinsieme per il recupero, con estensioni .ts, due costruttori adattati e caricamento diretto su Node 24 e 26. Il fork usa dist. Verificare sempre le due copie separatamente. Una sessione di test con entrambi i client elenca gli strumenti. Il test indipendente del protocollo verifica le chiamate effettive. Non implica uso del modello reale, compressione automatica o cattura delle conversazioni.
