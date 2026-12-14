# Billion Context 2.0

<p align="center"><a href="./README.md">English</a> | <a href="./README.it.md">Italiano</a></p>

<p align="center"><strong>Memoria e compressione del contesto per agenti IA</strong><br>
<em>Inizia in Codex. Riprendi in Claude Code. Ritrova il perché di ogni scelta salvata.</em></p>

<p align="center"><sub>Memoria locale per progetto · Fonti verificabili · Conversazioni lunghe · 24 adattatori</sub></p>

<p align="center">
<a href="TESTING.md"><img src="https://img.shields.io/badge/stato-test%20iniziali-6366f1?style=flat-square" alt="Fase iniziale di test"></a>
<a href="https://github.com/lorebotta/bc2-context-lab/actions/workflows/checks.yml"><img src="https://github.com/lorebotta/bc2-context-lab/actions/workflows/checks.yml/badge.svg?branch=main" alt="Controlli su Windows e Linux"></a>
<a href="#installazione"><img src="https://img.shields.io/badge/Node.js-24%20%7C%2026-388050?style=flat-square&amp;logo=nodedotjs&amp;logoColor=white" alt="Node.js 24 / 26"></a>
<a href="NOTICE"><img src="https://img.shields.io/badge/BC2-Apache%202.0-2868b2?style=flat-square" alt="BC2 · Apache 2.0"></a>
<a href="https://github.com/lorebotta"><img src="https://img.shields.io/badge/GitHub-lorebotta-181717?style=flat-square&amp;logo=github" alt="GitHub · lorebotta"></a>
<a href="https://github.com/lorebotta/bc2-context-lab/issues/new/choose"><img src="https://img.shields.io/badge/Feedback-scrivi-0f766e?style=flat-square" alt="Feedback"></a>
</p>

<p align="center"><code>git clone https://github.com/lorebotta/bc2-context-lab.git</code></p>

<p align="center">
<a href="https://claude.com/product/claude-code" title="Claude Code"><img src="https://cdn.simpleicons.org/claude/D97757" height="26" alt="Claude Code"></a>&nbsp;
<a href="https://github.com/openai/codex" title="Codex"><picture><source media="(prefers-color-scheme: dark)" srcset="https://api.iconify.design/simple-icons/openai.svg?color=white"><img src="https://api.iconify.design/simple-icons/openai.svg" height="26" alt="Codex"></picture></a>&nbsp;
<a href="https://opencode.ai" title="OpenCode"><picture><source media="(prefers-color-scheme: dark)" srcset="https://cdn.simpleicons.org/opencode/FFFFFF"><img src="https://cdn.simpleicons.org/opencode/000000" height="26" alt="OpenCode"></picture></a>&nbsp;
<a href="https://pi.dev" title="pi"><picture><source media="(prefers-color-scheme: dark)" srcset="https://cdn.simpleicons.org/pi/FFFFFF"><img src="https://cdn.simpleicons.org/pi/000000" height="26" alt="pi"></picture></a>&nbsp;
<a href="https://github.com/google-gemini/gemini-cli" title="Gemini CLI"><img src="https://cdn.simpleicons.org/googlegemini/8E75B2" height="26" alt="Gemini CLI"></a>&nbsp;
<a href="https://www.kimi.com" title="Kimi"><picture><source media="(prefers-color-scheme: dark)" srcset="https://cdn.simpleicons.org/kimi/FFFFFF"><img src="https://cdn.simpleicons.org/kimi/000000" height="26" alt="Kimi"></picture></a>&nbsp;
<a href="https://github.com/QwenLM/qwen-code" title="Qwen Code"><img src="https://cdn.simpleicons.org/qwen/6950EF" height="26" alt="Qwen Code"></a>&nbsp;
<a href="https://github.com/github/copilot-cli" title="GitHub Copilot CLI"><picture><source media="(prefers-color-scheme: dark)" srcset="https://cdn.simpleicons.org/githubcopilot/FFFFFF"><img src="https://cdn.simpleicons.org/githubcopilot/000000" height="26" alt="GitHub Copilot CLI"></picture></a>&nbsp;
<a href="https://www.trae.ai" title="TRAE"><img src="https://cdn.simpleicons.org/trae/32F08C" height="26" alt="TRAE"></a>&nbsp;
<a href="https://www.codebuddy.cn" title="CodeBuddy"><img src="https://cdn.simpleicons.org/codebuddy/6C4DFF" height="26" alt="CodeBuddy"></a>&nbsp;
<a href="https://www.minimax.io" title="MiniMax Code (mcode)"><img src="https://cdn.simpleicons.org/minimax/E73562" height="26" alt="MiniMax Code"></a>&nbsp;
<a href="https://www.deepseek.com" title="deepseek-harness (dsh)"><img src="https://cdn.simpleicons.org/deepseek/5786FE" height="26" alt="deepseek-harness"></a>&nbsp;
<a href="https://zed.dev" title="Zed"><img src="https://icons.duckduckgo.com/ip3/zed.dev.ico" height="26" alt="Zed"></a>&nbsp;
<a href="https://aider.chat" title="aider"><img src="https://raw.githubusercontent.com/Aider-AI/aider/main/aider/website/assets/icons/favicon-32x32.png" height="26" alt="aider"></a>&nbsp;
<a href="https://github.com/aaif-goose/goose" title="goose"><picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/aaif-goose/goose/main/documentation/static/img/logo_dark.png"><img src="https://raw.githubusercontent.com/aaif-goose/goose/main/documentation/static/img/logo_light.png" height="26" alt="goose"></picture></a>&nbsp;
<a href="https://omp.sh" title="omp (oh-my-pi, Stencil Labs)"><img src="https://omp.sh/favicon.svg" height="26" alt="omp"></a>
</p>

<p align="center"><a href="#installazione">Installazione</a> · <a href="#memoria-tra-chat">Memoria</a> · <a href="#compressione-e-agenti">Compressione</a> · <a href="engine/docs/clients.md">Agenti</a> · <a href="#feedback">Feedback</a></p>

---

## Come funziona

Hai appena deciso con Codex di usare SQLite per la cache. Il giorno dopo apri Claude Code. Come fai a recuperare il motivo della scelta?

![Codex salva una decisione in SQLite. Claude Code cerca la nota nello stesso progetto e ne legge il testo.](assets/memory.it.svg)

**Tra una chat e l’altra**, chiedi all’agente di salvare la decisione. La prossima volta potrà cercarla nella memoria del progetto e mostrarti la nota originale con il suo riferimento.

**Durante una conversazione lunga**, puoi avviare il motore di compressione. L’agente può riassumere una parte della cronologia e recuperare i messaggi originali quando serve un dettaglio preciso.

> [!NOTE]
> Billion Context 2.0 è in fase iniziale di test. Puoi usare la memoria da sola o [insieme alla compressione](#memoria-e-compressione) in Codex e Claude Code. [Risultati delle verifiche](TESTING.md) · [Segnala un problema](https://github.com/lorebotta/bc2-context-lab/issues/new/choose)

## Installazione

Usa Node 24 dalla versione 24.24 o Node 26 dalla 26.13.1, npm e Git. Per le prove con un agente installa anche il client che preferisci. Apri un terminale e scarica il progetto.

```sh
git clone https://github.com/lorebotta/bc2-context-lab.git
cd bc2-context-lab
```

Per la memoria puoi iniziare subito. Per la compressione serve anche la compilazione descritta più avanti. Quando scrivi a un agente, il tuo account può inviare contenuti al provider e consumare credito.

### Prova tutti i 20 moduli senza account

Il repository include [tutto il motore sperimentale](engine). Il comando per la sola memoria ne usa una parte. Per verificare l’API compilata ed eseguire i 20 moduli su dati di prova locali, dalla radice del repository usa questi comandi.

```sh
npm run setup:engine
npm run test:modules
```

[Guida e limiti dei moduli](MODULES.md#italiano) · [Invia un risultato](https://github.com/lorebotta/bc2-context-lab/issues/new?template=modules.md) · [Confronta sessioni con agenti reali](FEEDBACK.md#italiano)

## Memoria e compressione

Per usare entrambe le funzioni con **Codex** e **Claude Code**, compila il [motore di compressione](#compressione-e-agenti) una volta. Avvia un client alla volta nella stessa cartella di progetto. Il primo può salvare note. Il secondo può solo leggerle.

```powershell
npm run setup:engine
node memory.mjs codex --compress --project "C:\Progetti\MiaApp" --write
# Dopo aver chiuso Codex
node memory.mjs claude --compress --project "C:\Progetti\MiaApp"
```

Chiedi a Codex di ricordare la scelta di SQLite [come nell’esempio qui sotto](#memoria-tra-chat). In una nuova chat di Claude Code chiedi di recuperare la nota originale. Puoi invertire i client. L’agente potrebbe chiederti di confermare l’uso dei singoli strumenti.

Questa modalità avvia entrambi i server MCP e fa passare le richieste al modello attraverso il motore. Prima di iniziare controlla [le impostazioni del proxy](engine/docs/configuration.md). Può salvare conversazioni ed effettuare chiamate a pagamento. Usalo solo dove autorizzato. Su Windows il comando cerca gli eseguibili nativi nell’installazione globale standard di npm. Per altri percorsi imposta `BILI_CLIENT_BIN` sul percorso assoluto dell’eseguibile `.exe` del client scelto per quell’avvio.

### Analizza le note con il tuo agente

Con `--analyze-notes` puoi usare **bc2_analyze** in Codex, Claude Code o nella configurazione MCP generata. L’opzione funziona anche senza compressione o permessi di scrittura. Dopo la compilazione puoi combinare le tre funzioni con un solo comando.

```powershell
node memory.mjs codex --project "C:\Progetti\MiaApp" --compress --analyze-notes --write
```

Per Claude Code sostituisci `codex` con `claude`. Per la sola lettura togli `--write`. Dopo aver salvato qualche nota di prova, chiedi all’agente di fare questo controllo.

> Controlla analyzeNotes con bc2_status. Usa bc2_analyze con operazione count, formato list e due righe che iniziano con “- ”, una per SQLite e una per cache. Quante note distinte citano entrambe le parole? Usa find alla stessa revisione e verifica una corrispondenza con bc2_load. Segnala eventuali risultati mancanti.

La ricerca distingue maiuscole e minuscole e restituisce fino a 20 corrispondenze per un massimo di tre stringhe. Il conteggio esamina fino a 64 note attive e rifiuta i totali parziali. Una parola ripetuta nella stessa nota conta una sola volta. [Esempi e limiti](MODULES.md#analyze-notes)

## Memoria tra chat

**1. Salva una decisione con Codex**

Scegli una cartella di lavoro affidabile, per esempio `C:\Progetti\MiaApp`. Sostituiscila nei comandi. Usa la stessa cartella per le diverse chat. Se ometti `--project`, conta la directory corrente.

```powershell
node memory.mjs codex --project "C:\Progetti\MiaApp" --write
```

> Usa `bc2_remember` per salvare questa decisione. La cache locale usa SQLite perché i portatili lavorano spesso offline. Restituisci l’ID della nota.

**2. Recupera la nota in Claude Code**

Chiudi la chat e aprine una nuova con Claude Code oppure con lo stesso client.

```powershell
node memory.mjs claude --project "C:\Progetti\MiaApp"
```

> Cerca SQLite con `bc2_search` e leggi la fonte con `bc2_load`. Perché abbiamo scelto quel database? Cita il riferimento. Se mancano dati, dillo.

Confronta la risposta con la nota citata. Dovresti ritrovare il motivo della scelta, cioè la necessità di lavorare offline. Puoi anche invertire i due client.

**Ricordi solo alcune parole?** Chiedi di usare `bc2_search` con `mode: "adaptive"` e la ricerca `SQLite cache`. Può trovare parole vicine anche in ordine diverso. Per verificare un risultato `approximate`, chiedi di leggere la nota con `bc2_load` usando `ref` e `revision`. La ricerca predefinita cerca una frase.

<details>
<summary>Configurazione dei client e strumenti MCP disponibili</summary>

- Senza `--write` l'agente può usare `bc2_search`, `bc2_load`, `bc2_pack` e `bc2_status`. I testi salvati restano dati da verificare.
- Con `--write` l'agente può anche aggiungere note tramite `bc2_remember`. Controlla le richieste di scrittura. La memoria non registra automaticamente l'intera chat.
- Su Windows l'avvio diretto usa le CLI installate con npm nel percorso globale standard. Claude Code riceve la sola configurazione MCP di questa sessione. Codex può caricare anche altri strumenti configurati.

</details>

### Altri client MCP

```powershell
node memory.mjs config --project "C:\Progetti\MiaApp"
```

Il comando stampa la configurazione per il server locale stdio. Aggiungi `--write` per consentire il salvataggio. Copia la voce nella configurazione locale del tuo agente. Non pubblicarla con i tuoi percorsi.

### Controllare, correggere ed eliminare le note

```powershell
node memory.mjs remember --project "C:\Progetti\MiaApp"
node memory.mjs status --project "C:\Progetti\MiaApp"
node memory.mjs list --project "C:\Progetti\MiaApp"
node memory.mjs replace ID_NOTA --confirm --project "C:\Progetti\MiaApp"
node memory.mjs forget ID_NOTA --confirm --project "C:\Progetti\MiaApp"
```

`list` mostra contenuti privati, data e ID. Controlla l'ID prima di confermare una modifica. Sia `remember` sia `replace` chiedono una riga di testo nel terminale.

**Quando cambia una decisione**, usa `replace` con il vecchio ID. La correzione ritira la nota precedente e salva quella nuova con un altro ID nella stessa transazione. Ripeti la ricerca per aggiornare le citazioni. Se il testo è identico resta tutto invariato. Se coincide con un'altra nota, il comando rifiuta la sostituzione.

`forget` elimina una nota. Sia la sostituzione sia la cancellazione rimuovono il vecchio testo dall'archivio attivo e conservano un hash e la ricevuta della cancellazione. L’agente non dispone di strumenti MCP per queste operazioni. Cronologia dei client, copie di sicurezza e contenuti già trasmessi restano separati.

I dati sono in SQLite **senza cifratura** nella cartella `.bc2-context-lab` del tuo profilo utente, separati per directory del progetto. Proteggi i permessi del profilo. Spostare un progetto può cambiarne l'identità. Se il server rileva che la cartella è stata sostituita o che l’archivio ha cambiato identità o perso i permessi richiesti, rifiuta le richieste successive. Controlla la cartella e riavvia il client. La memoria resta associata al progetto scelto all'avvio. Prima di cambiare spazio di lavoro riavvia con il percorso corretto in `--project`. Evita segreti, credenziali e dati personali. Il filtro dei segreti è parziale. Limiti attuali per progetto di 512 note attive e 8.192 eventi. Ogni nota accetta al massimo 2.048 unità UTF-16 e 4.096 byte UTF-8. Il conteggio di `bc2_pack` usa i byte come stima locale.

## Compressione e agenti

![Un riepilogo sostituisce un intervallo di messaggi. Quelli recenti restano visibili. Le proporzioni sono illustrative.](assets/compression.it.svg)

Nelle integrazioni che lo consentono, l’agente può usare `compress` per riassumere i messaggi precedenti e `decompress` per rileggerli. [Schema del proxy](engine/docs/how-it-works.en.svg) · [Architettura](engine/docs/bc2/04-architettura.md) · [Codice e test](engine)

Dalla radice del repository esegui i primi due comandi, poi scegli il client. La configurazione ricrea le dipendenze in `engine/node_modules` e compila kernel, subagenti Pi e proxy.

```powershell
npm run setup:engine
node bili.mjs --help
```

Scegli una sola riga fra gli esempi seguenti.

```powershell
node bili.mjs codex
node bili.mjs claude
node bili.mjs gemini
node bili.mjs opencode
node bili.mjs pi
```

Per lavorare in un altro progetto, apri il terminale nella sua cartella e indica il percorso assoluto di `bili.mjs`. Sono presenti anche adattatori per altri agenti. Consulta [l'elenco](README.md#compression-engine), [le istruzioni per client](engine/docs/clients.md) e [la configurazione](engine/docs/configuration.md). Il comando locale esegue questo fork con aggiornamenti automatici disattivati. Installando il pacchetto npm billion-context si ottiene invece il progetto originale.

Il motore può leggere richieste e risposte, salvare conversazioni ed effettuare chiamate di compressione. Alcuni client passano per un proxy HTTPS locale con certificato, altri usano un URL alternativo. Usa il proxy solo dove autorizzato. Chiudi il client avviato e riapri quello abituale per tornare all'uso ordinario. Senza `--compress`, `memory.mjs` attiva solo la memoria. Con `bili.mjs` avvii il motore senza dare accesso alle note. Le funzioni avanzate richiedono un host configurato. La finestra nativa del modello resta quella del provider.

Lo strumento facoltativo `acp_retrieve` può salvare gli originali più lunghi in chiaro nella cartella di stato del proxy. Mantieni privata la cartella. Dopo l’aggiornamento, recupera di nuovo i vecchi file per ottenere un percorso specifico per la sessione. [Dettagli](TESTING.md#large-tool-results)

## Feedback

**Il tuo agente ha recuperato la decisione giusta?**

Con `node compare.mjs prompts --it` ottieni due messaggi e la risposta attesa da tenere privata. Il primo messaggio aggiorna una decisione. Il secondo chiede il codice di rilascio attuale e un dettaglio mai comunicato.

1. Usa gli stessi due messaggi con il client abituale e con BC2, in progetti e profili separati. Mantieni fissi modello e impostazioni. Per il secondo messaggio apri ogni volta una nuova chat nello stesso progetto.
2. Confronta le risposte con quella attesa. Conta anche i fallimenti e annota tempi e costi se disponibili. Puoi usare anche un tuo compito con una risposta verificabile.
3. Esegui `node compare.mjs --it` per ottenere una tabella locale. [Consulta il metodo](FEEDBACK.md#italiano) e [condividi i risultati](https://github.com/lorebotta/bc2-context-lab/issues/new/choose). Il comando non invia dati e non chiama modelli.

[Verifiche e limiti](TESTING.md) · [Architettura](engine/docs/bc2/04-architettura.md) · [Codice del motore](engine) · [Piano di sviluppo](engine/docs/bc2/17-roadmap.md)

## Autori e licenze

Sviluppo e integrazioni BC2 a cura di [@lorebotta](https://github.com/lorebotta). Questo fork usa [billion-context](https://github.com/ranxianglei/billion-context) e [acp-kernel](https://github.com/ranxianglei/acp-kernel) di ranxianglei, inclusa l’integrazione dei subagenti Pi.

I contributi originali BC2 sono sotto [Apache 2.0](LICENSE). Il codice derivato mantiene [licenze e obblighi di attribuzione originali](engine/LICENSE). Vedi [NOTICE](NOTICE).
