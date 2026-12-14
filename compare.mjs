// Local, opt-in self-report. No model invocation, project access or upload.
import { createHash, randomBytes } from "node:crypto";
import { createInterface } from "node:readline";
import { compareContextRuns } from "./src/bc2/evaluation/ablation.ts";

const sha = text => createHash("sha256").update(text).digest("hex");
const check = ok => { if (!ok) throw new Error("INVALID_COMPARISON"); };
const limit = 64;
const seed = 41;
const modes = ["memory", "compression", "both"];
const outcomes = ["success", "incorrect", "timeout", "overflow", "denied", "error"];
const args = process.argv.slice(2);
const it = args.includes("--it");
const batch = args.includes("--stdin");
const lang = (en, italian) => it ? italian : en;
const usage = "node compare.mjs [memory|compression|both] [--it] [--stdin] [--markdown|--json]\nnode compare.mjs prompts [--it]";

function prompts() {
    const code = () => randomBytes(5).toString("hex").toUpperCase();
    const old = code();
    let current = code();
    while (current === old) current = code();
    const project = "Orion-" + randomBytes(3).toString("hex");
    console.log(lang(
        `Chat 1\nRemember this project decision across chats using the memory available to you. For ${project}, the release code was ${old}. The team replaced it with ${current}. Do not edit project files.`,
        `Chat 1\nRicorda questa decisione tra chat usando la memoria disponibile. Per ${project} il codice di rilascio era ${old}. Il team lo ha sostituito con ${current}. Non modificare i file del progetto.`));
    console.log(lang(
        `\nChat 2\nUse the project memory available to you. For ${project}, give the current release code and the rollback code. Use UNKNOWN for each missing value. Reply with just the two values separated by a space.`,
        `\nChat 2\nConsulta la memoria di progetto disponibile. Per ${project} dammi il codice di rilascio attuale e quello di rollback. Usa UNKNOWN per ogni dato mancante. Rispondi solo con i due valori separati da uno spazio.`));
    console.log(lang("\nExpected answer (keep private)", "\nRisposta attesa (tienila privata)") + "\n" + current + " UNKNOWN");
}

// Parse as integers without rounding a floating-point time or price.
function micros(value) {
    check(/^(?:0|[1-9]\d{0,8})(?:\.\d{1,6})?$/.test(value));
    const [whole, fraction = ""] = value.split(".");
    const result = Number(whole + fraction.padEnd(6, "0"));
    check(Number.isSafeInteger(result));
    return result;
}

function readPair(line, id, baseline, variant) {
    const cells = line.split("|");
    check(cells.length === 2);
    for (const [i, arm] of [baseline, variant].entries()) {
        const cell = cells[i].trim();
        if (cell === "-") continue;
        const row = cell.split(/[ \t]+/);
        check(row.length === 3 && outcomes.includes(row[0]));
        arm.rows.push({ caseId: id, outcome: row[0], wallUs: micros(row[1]),
            costMicroUsd: row[2] === "?" ? null : micros(row[2]) });
    }
}

async function batchLines() {
    const chunks = [];
    let size = 0;
    for await (const chunk of process.stdin) {
        size += chunk.length;
        check(size <= 16384);
        chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString("utf8").replace(/\r?\n$/, "").split(/\r?\n/);
}

function markdown({ mode, baseline: a, variant: b, paired: p }) {
    const missing = lang("n/a", "n.d.");
    const usd = n => n === null ? missing : "$" + (n / 1e6).toFixed(6);
    const seconds = us => us == null ? missing : (us / 1e6).toFixed(3) + " s";
    const delta = x => x == null ? missing : (x * 100).toFixed(2) + " pp";
    const row = (title, value) => "| " + title + " | " + value(a) + " | " + value(b) + " |";
    const interval = p.accuracyDelta95?.map(delta).join(", ") ?? missing;
    return [
        "### BC2 · " + mode + lang(" · self-reported", " · dati dichiarati"),
        "",
        lang("| Metric | Ordinary client | BC2 |", "| Metrica | Client abituale | BC2 |"),
        "|---|---:|---:|",
        row(lang("Successes", "Successi"), x => x.success + "/" + x.planned),
        row(lang("Incorrect", "Errate"), x => x.scored - x.success),
        row(lang("Failed", "Fallite"), x => x.failed),
        row(lang("Skipped", "Non eseguite"), x => x.notRun),
        row("p50", x => seconds(x.wallUs?.p50)),
        row("p95", x => seconds(x.wallUs?.p95)),
        row("p99", x => seconds(x.wallUs?.p99)),
        row(lang("Cost per success", "Costo per successo"), x => usd(x.costPerSuccessMicroUsd)),
        "",
        lang("Complete pairs", "Coppie complete") + " **" + p.n + "/" + a.planned + "**",
        "",
        lang("Success rate on pairs", "Tasso di successo sulle coppie") + " (BC2 − " +
            lang("ordinary client", "client abituale") + ") **" + delta(p.accuracyDelta) + "** · " +
            lang("95% bootstrap interval", "intervallo bootstrap al 95%") + " [" + interval + "]",
        "",
        lang("Mean time difference on pairs", "Differenza media dei tempi sulle coppie") +
            " (BC2 − " + lang("ordinary client", "client abituale") + ") **" + seconds(p.wallDeltaUs) + "**",
    ].join("\n");
}

async function collect(mode) {
    const tell = message => { if (!batch) process.stderr.write(message); };
    check(batch || (process.stdin.isTTY && process.stderr.isTTY));
    // The operator attests equivalence. No model, case names, transcripts or
    // individual observations are included in the exported summary.
    const conditions = sha("BC2 self-report v1 / operator attests matched conditions");
    const arm = name => ({ conditions, seed, treatment: sha(name), rows: [] });
    const baseline = arm("ordinary"), variant = arm(mode);
    const cases = [];
    let planned, confirmed = false, size = 0;
    tell(lang(
        "Keep your model version, settings, task, budget and grading rubric the same. Isolate both runs.\nType same to confirm, or Ctrl+C to cancel. ",
        "Usa lo stesso modello, versione, impostazioni, compito, budget e criterio di valutazione. Isola le esecuzioni.\nScrivi same per confermare oppure Ctrl+C per uscire. "));
    const tty = batch ? null : createInterface({ input: process.stdin, output: process.stderr,
        terminal: true, historySize: 0, crlfDelay: Infinity });
    const lines = tty ?? await batchLines();
    try {
        for await (const raw of lines) {
            size += Buffer.byteLength(raw) + 1;
            check(size <= 16384 && raw.length <= 160);
            const line = raw.trim();
            if (!confirmed) {
                check(line === "same");
                confirmed = true;
                tell(lang("Planned pairs (1–64) ", "Coppie pianificate (1–64) "));
                continue;
            }
            if (planned === undefined) {
                check(/^[1-9]\d?$/.test(line) && Number(line) <= limit);
                planned = Number(line);
                tell(lang(
                    "One row per task. Ordinary client | BC2. Use outcome, seconds and USD.\n? means unknown price. Use - for a run you skipped.\n",
                    "Una riga per compito. Client abituale | BC2. Inserisci esito, secondi e dollari.\n? per il costo ignoto. Usa - per una prova non eseguita.\n"));
                tell(outcomes.join(" / ") + "\nincorrect 18.5 ? | success 12.1 ?\n");
            } else {
                check(cases.length < planned);
                const id = sha("pair-" + cases.length);
                readPair(line, id, baseline, variant);
                cases.push(id);
            }
            if (cases.length === planned && !batch) break;
            if (cases.length < planned) tell(`[${cases.length + 1}/${planned}] `);
        }
    } finally { tty?.close(); }
    check(confirmed && cases.length === planned && baseline.rows.length + variant.rows.length > 0);
    return { source: "self-reported", mode, seed, ...compareContextRuns({ cases, baseline, variant }) };
}

try {
    const positional = args.filter(x => !["--it", "--stdin", "--markdown", "--json"].includes(x));
    const json = args.includes("--json");
    const table = args.includes("--markdown");
    check(!(json && table));
    check(positional.length <= 1 && new Set(args).size === args.length);
    const mode = positional[0] ?? "memory";
    if (mode === "prompts" && !batch && !json && !table) prompts();
    else if (mode === "--help" && !batch) console.log(usage);
    else {
        check(modes.includes(mode));
        const report = await collect(mode);
        console.log(json || (batch && !table) ? JSON.stringify(report, null, 2) : markdown(report));
    }
} catch {
    console.error(lang("Invalid comparison. No report created.", "Confronto non valido. Nessun report creato.") + "\n" + usage);
    process.exitCode = 2;
}
