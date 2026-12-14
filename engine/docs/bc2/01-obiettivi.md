# Obiettivo e perimetro

BC2 deve aumentare la capacità effettiva di agenti Claude Code, Codex, Gemini, Pi, OpenCode e modelli locali di lavorare su repository e sessioni lunghe: continuità, recupero a lungo termine tra sessioni, accuratezza su evidenze distanti, meno allucinazioni, apprendimento da errori verificati, efficienza di token, cache, latenza e risorse. Non modificare o riaddestrare i pesi. Un miliardo di token archiviati non equivale a un miliardo di token simultaneamente nell'attention.

## Requisiti P0
- R01: nessuna perdita involontaria di originali, recupero byte-esatto dei contenuti archiviati consentiti, identificativi immutabili.
- R02: no invio di payload oltre il budget noto; overflow imprevisti gestiti in modo limitato e recuperabile; nessun deadlock o retry identico.
- R03: nessuna lettura cross-project non autorizzata; segreti esclusi da indici e chiamate esterne; locale per default.
- R04: preserva contratti wire, coppie tool-call/result, ragionamento firmato, media, aree protette, identità, ordine e cache dove possibile.
- R05: verifica comparativa same-model; nessuna affermazione di superiorità universale.
- R06: comportamento nativo/legacy accessibile tramite rollback e feature flag, nessun servizio esterno obbligatorio per l'MVP.

## Non-obiettivi
No fine-tuning continuo, modifiche attention, compressione KV-cache di provider proprietari, swarm indiscriminati, nuove dipendenze kernel, grafi remoti obbligatori. Non intercettare traffico senza consenso, non aggirare policy di host o provider, non usare credenziali di abbonamento come API non autorizzate. La skill è una superficie di accesso; il motore è un'infrastruttura separata.
