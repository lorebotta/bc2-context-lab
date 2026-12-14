# Billion Context 2.0

**Compressione delle conversazioni lunghe, memoria di progetto tra chat e recupero delle fonti per agenti IA.** In fase iniziale di test.

Sviluppo BC2 a cura di [@lorebotta](https://github.com/lorebotta). Il progetto usa [billion-context](https://github.com/ranxianglei/billion-context) e [acp-kernel](https://github.com/ranxianglei/acp-kernel) di ranxianglei.

## Da dove iniziare

Con Node 24.24 o 26.13, Git e il tuo client installato, apri un terminale e scarica il progetto.

```sh
git clone https://github.com/lorebotta/bc2-context-lab.git
cd bc2-context-lab
```

Per la memoria puoi iniziare subito. Per la compressione serve anche la compilazione descritta più avanti. Quando scrivi a un agente, il tuo account può inviare contenuti al provider e consumare credito.

## Memoria tra chat

Scegli una cartella di lavoro affidabile, per esempio `C:\Progetti\MiaApp`. Sostituiscila nei comandi. Usa la stessa cartella per le diverse chat. Se ometti `--project`, conta la directory corrente.

```powershell
node memory.mjs codex --project "C:\Progetti\MiaApp" --write
```

Chiedi di ricordare una decisione reale. Per esempio, «Usa bc2_remember per salvare questa decisione. La cache locale usa SQLite perché i portatili lavorano spesso offline. Restituisci l’ID della nota».

Chiudi la chat e aprine una nuova con Claude Code oppure con lo stesso client.

```powershell
node memory.mjs claude --project "C:\Progetti\MiaApp"
```

Scrivi «Cerca SQLite con bc2_search e leggi la fonte con bc2_load. Perché abbiamo scelto quel database? Cita il riferimento. Se mancano dati, dillo». Verifica il testo recuperato. Puoi invertire i due client.

- Senza `--write` l'agente può usare `bc2_search`, `bc2_load`, `bc2_pack` e `bc2_status`. I testi salvati restano dati da verificare.
- Con `--write` l'agente può anche aggiungere note tramite `bc2_remember`. Controlla le richieste di scrittura. La memoria non registra automaticamente l'intera chat.
- Su Windows l'avvio diretto usa le CLI installate con npm nel percorso globale standard. Claude Code riceve la sola configurazione MCP di questa sessione. Codex può caricare anche altri strumenti configurati.
- Per altri client MCP, `node memory.mjs config --project "C:\Progetti\MiaApp"` stampa la configurazione per il server locale stdio. Aggiungi `--write` per consentire il salvataggio. Copia la voce nella configurazione locale del tuo agente. Non pubblicarla con i tuoi percorsi.

## Controllare ed eliminare le note

```powershell
node memory.mjs remember --project "C:\Progetti\MiaApp"
node memory.mjs status --project "C:\Progetti\MiaApp"
node memory.mjs list --project "C:\Progetti\MiaApp"
node memory.mjs forget ID_NOTA --confirm --project "C:\Progetti\MiaApp"
```

Il primo comando chiede una riga di testo nel terminale. `list` mostra contenuti privati, data e ID. Controlla l'ID prima di cancellare. `forget` elimina il corpo della nota nell'archivio attivo e conserva un hash e la registrazione della cancellazione. Cronologia dei client, copie di sicurezza e contenuti già trasmessi restano separati. L'agente non ha uno strumento MCP per cancellare.

I dati sono in SQLite **senza cifratura** nella cartella `.bc2-context-lab` del tuo profilo utente, separati per directory del progetto. Proteggi i permessi del profilo. Spostare un progetto può cambiarne l'identità. Evita segreti, credenziali e dati personali. Il filtro dei segreti è parziale. Limiti attuali per progetto di 512 note attive e 8.192 eventi. Ogni nota accetta al massimo 2.048 unità UTF-16 e 4.096 byte UTF-8. Il conteggio di `bc2_pack` usa i byte come stima locale.

## Compressione e agenti

Dalla radice del repository esegui i primi due comandi, poi scegli il client. La configurazione ricrea le dipendenze in `engine/node_modules` e compila kernel, subagenti Pi e proxy.

```powershell
npm run setup:engine
node bili.mjs --help
node bili.mjs codex
node bili.mjs claude
node bili.mjs gemini
node bili.mjs opencode
node bili.mjs pi
```

Per lavorare in un altro progetto, apri il terminale nella sua cartella e indica il percorso assoluto di `bili.mjs`. Sono presenti anche adattatori per altri agenti. Consulta [l'elenco](README.md#compression-engine), [le istruzioni per client](engine/docs/clients.md) e [la configurazione](engine/docs/configuration.md). Il comando locale esegue questo fork con aggiornamenti automatici disattivati. Installando il pacchetto npm billion-context si ottiene invece il progetto originale.

Il motore può leggere richieste e risposte, salvare conversazioni ed effettuare chiamate di compressione. Alcuni client passano per un proxy HTTPS locale con certificato, altri usano un URL alternativo. Usa il proxy solo dove autorizzato. Chiudi il client avviato e riapri quello abituale per tornare all'uso ordinario. La memoria di progetto e il proxy si attivano separatamente. Le funzioni avanzate richiedono un host configurato. La finestra nativa del modello resta quella del provider.

## Aiutaci a misurare il risultato

Ripeti lo stesso compito con lo stesso modello, versione e impostazioni in due chat nuove. Usa prima il client abituale, poi attiva BC2. Per valutare la memoria scegli una decisione già salvata. Per la compressione usa una conversazione lunga con dettagli verificabili. Annota risposte corrette, omissioni, errori, tempi, token e costo se disponibile. [Invia un feedback](https://github.com/lorebotta/bc2-context-lab/issues/new/choose) senza dati privati.

[Verifiche e limiti](TESTING.md) · [Architettura](engine/docs/bc2/04-architettura.md) · [Codice del motore](engine) · [Piano di sviluppo](engine/docs/bc2/17-roadmap.md)

I contributi originali BC2 sono sotto [Apache 2.0](LICENSE). Il codice derivato mantiene [licenze e obblighi di attribuzione originali](engine/LICENSE). Vedi [NOTICE](NOTICE).
