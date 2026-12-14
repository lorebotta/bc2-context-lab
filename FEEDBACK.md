# Does project memory help your agent?

[English](#english) · [Italiano](#italiano) · [GitHub feedback](https://github.com/lorebotta/bc2-context-lab/issues/new/choose)

## English

### A decision that changed

Run `node compare.mjs prompts` once from this repository. It generates two messages and an answer key locally. Keep the key and this terminal out of the agent's context. The first message gives an obsolete code and its replacement. The follow-up asks for the current code and a missing rollback code. Score a success only for the current code followed by `UNKNOWN`.

1. Prepare two isolated projects with the same starting files and separate client profiles. Keep native memory settings identical. Disable cross-project history if available. If the agent can read the other session or the answer key, discard the comparison and record why.
2. Run the two messages in the ordinary client without BC2. Start a fresh chat for the second message in the same project.
3. Repeat with [BC2 project memory](README.md#project-memory). Allow the synthetic note to be saved in the first chat. Start a fresh read-only session for the second. Use exactly the same messages. If the agent fails to save or retrieve the decision, count the outcome. Check whether it consulted the source.
4. Treat the two chats together as one task. Measure the same interval on both sides, including attempts and tool calls. Record costs including cache, embeddings, summaries and retries where applicable. These are your own agent sessions and may incur provider charges. The comparison command does not start them.
5. For each new pair, generate a fresh scenario and alternate which client goes first. Keep the model snapshot, decoding, budget, unrelated tools, client version and grading rule constant. Record cold and warm runs in separate reports. For compression, use long conversations with known answers and the same original messages on both sides.

### Make the table

Run `node compare.mjs` for memory, `node compare.mjs compression` for the engine alone or `node compare.mjs both` for both features. Type `same` to confirm matched conditions. Enter the number of planned pairs (1–64). Enter one row per pair, ordinary client on the left and BC2 on the right, even when BC2 went first.

```text
incorrect 18.5 ? | success 12.1 ?
```

Each side contains an outcome, seconds and USD, with a decimal point and up to six fractional digits. Choose `success`, `incorrect`, `timeout`, `overflow`, `denied` or `error`. Use `?` for unknown cost and `-` for a run you never started. Use zero only for an actual zero. If time was not measured, describe the result manually in the issue.

The table covers all planned tasks. Deltas use only pairs attempted on both sides, including failures. Positive success points mean more correct answers with BC2. Negative time differences mean less elapsed time with BC2. A single pair has no confidence interval. A small or self-selected sample cannot establish a general advantage.

## Italiano

### Una decisione cambiata

Esegui una volta `node compare.mjs prompts --it` nella cartella del repository. Tieni il terminale e la soluzione fuori dal contesto dell'agente. Il primo messaggio contiene un vecchio codice e quello che lo sostituisce. Il secondo chiede il codice attuale e quello di rollback, mai fornito. Conta come successo soltanto il codice aggiornato seguito da `UNKNOWN`.

1. Prepara due progetti isolati con gli stessi file iniziali e profili distinti. Mantieni uguali le impostazioni della memoria nativa. Disattiva la cronologia condivisa fra progetti se possibile. Se il client vede la soluzione o l'altra sessione, registra il motivo ed escludi il confronto contaminato.
2. Usa i due messaggi nel client abituale senza BC2. Apri una nuova chat nello stesso progetto per il secondo messaggio.
3. Ripeti gli stessi messaggi con la [memoria di BC2](README.it.md). Consenti il salvataggio della nota sintetica nella prima chat. Avvia la seconda in sola lettura. Conta anche i casi in cui l'agente non salva o non recupera la decisione. Controlla se ha consultato la fonte.
4. Le due chat insieme valgono un compito. Misura lo stesso intervallo per entrambi i client, includendo tentativi e strumenti. Se conosci il costo, includi cache, embedding, riassunti e tentativi falliti. Le sessioni con il tuo agente possono avere un costo. Il comando di confronto non le avvia.
5. Per ogni nuova coppia genera un nuovo scenario e alterna il client che parte per primo. Mantieni costanti versione del modello, impostazioni, budget, altri strumenti, versione del client e criterio di valutazione. Separa le prove a freddo da quelle a caldo. Per la compressione usa conversazioni lunghe con risposte verificabili e messaggi iniziali identici.

### Crea la tabella

Esegui `node compare.mjs --it` per la memoria, `node compare.mjs compression --it` per il solo motore o `node compare.mjs both --it` per entrambi. Scrivi `same` per confermare che le condizioni sono equivalenti. Inserisci il numero di coppie previste (1–64). Per ogni coppia scrivi una riga con il client abituale a sinistra e BC2 a destra, anche quando inizi da BC2.

```text
incorrect 18.5 ? | success 12.1 ?
```

Per ogni lato inserisci esito, secondi e dollari con punto decimale e al massimo sei cifre decimali. Usa `success` per una risposta corretta, `incorrect` per una errata, `timeout` per tempo esaurito, `overflow` per superamento del contesto, `denied` per accesso negato ed `error` per altri errori. Usa `?` se non conosci il costo, `-` se non hai eseguito la prova e zero soltanto per uno zero reale. Se non hai misurato i tempi descrivi il risultato direttamente nella segnalazione.

I conteggi riguardano tutti i compiti previsti. Le differenze riguardano solo le coppie eseguite da entrambi i lati, inclusi i fallimenti. Un valore positivo in punti percentuali indica più successi con BC2. Un tempo negativo indica che BC2 è stato più veloce. Con una sola coppia non c'è intervallo di confidenza. Un campione piccolo o scelto dagli utenti non dimostra un vantaggio generale.

## Input and output

For scripts, `node compare.mjs memory --stdin` reads up to 16 KiB from standard input. The following numbers illustrate the input format.

```text
same
3
incorrect 18.5 ? | success 12.1 ?
success 9 0.02 | timeout 30 0.03
- | error 2 ?
```

Interactive mode prints Markdown by default. Batch mode prints JSON. Override with `--markdown` or `--json`. JSON times are microseconds and costs are millionths of a US dollar. Missing prices leave the total and the cost per success undefined. The [evaluator](src/bc2/evaluation/ablation.ts) uses 2,000 paired bootstrap resamples with seed 41. The operator attests the shared conditions. Record the manifest, versions, settings and individual outcomes separately for reproducibility.

The command does not read your project, save responses or contact a service. The report includes aggregate counts, timing and costs. Small groups may reveal individual results. Review before sharing. Add the client and model versions, BC2 commit and limitations. Keep case details, credentials, paths and logs private.
