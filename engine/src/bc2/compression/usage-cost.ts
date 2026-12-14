// Host-supplied USD per million tokens. No remote lookup or implicit tariff.
export interface VersionedPrices {
    version: string;
    input: number;
    cacheRead: number;
    cacheWrite: number;
    output: number;
}

export function snapshotPrices(prices: VersionedPrices, expected?: string) {
    try {
        const { version, input, cacheRead, cacheWrite, output } = prices;
        if (
            typeof version === "string" &&
            /^[A-Za-z0-9._-]{1,64}$/.test(version) &&
            (expected === undefined || version === expected) &&
            [input, cacheRead, cacheWrite, output].every(
                (n) => Number.isFinite(n) && n >= 0 && n <= 1e6 && Math.round(n * 1e6) / 1e6 === n,
            )
        )
            return Object.freeze({ version, input, cacheRead, cacheWrite, output });
    } catch {
        // Never propagate private host errors.
    }
    throw new Error("PROVIDER_LIMIT");
}

// A microdollar per million tokens is 10^-12 USD per token.
const charge = (tokens: number, price: number) => BigInt(tokens) * BigInt(Math.round(price * 1e6));
// The maximum rate over the input partition needs no cache-hit assumption.
export function ceilingMicroUsd(prices: VersionedPrices, input: number, output: number) {
    const rate = Math.max(prices.input, prices.cacheRead, prices.cacheWrite);
    return (charge(input, rate) + charge(output, prices.output) + 999999n) / 1000000n;
}
function usd(value: bigint) {
    const digits = value.toString().padStart(13, "0");
    const fraction = digits.slice(-12).replace(/0+$/, "");
    return digits.slice(0, -12) + (fraction ? "." + fraction : "");
}

export class UsageCost {
    #version?: string;
    #receipts = 0;
    #inputTokens = 0;
    #outputTokens = 0;
    #input = 0n;
    #read = 0n;
    #write = 0n;
    #output = 0n;

    // Input partition already checked by the paired receipt observer.
    record(prices: VersionedPrices, total: number, read: number, write: number, output: number) {
        if (!Number.isSafeInteger(this.#inputTokens + total) || !Number.isSafeInteger(this.#outputTokens + output))
            return;
        this.#version = prices.version;
        this.#receipts++;
        this.#inputTokens += total;
        this.#outputTokens += output;
        this.#input += charge(total - read - write, prices.input);
        this.#read += charge(read, prices.cacheRead);
        this.#write += charge(write, prices.cacheWrite);
        this.#output += charge(output, prices.output);
    }

    get snapshot() {
        if (!this.#version) return null;
        return Object.freeze({
            version: this.#version,
            receipts: this.#receipts,
            inputTokens: this.#inputTokens,
            outputTokens: this.#outputTokens,
            input: usd(this.#input),
            cacheRead: usd(this.#read),
            cacheWrite: usd(this.#write),
            output: usd(this.#output),
            total: usd(this.#input + this.#read + this.#write + this.#output),
        });
    }
}
