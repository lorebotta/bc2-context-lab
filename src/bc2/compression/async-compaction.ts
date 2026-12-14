interface Job {
    readonly scope: string;
    readonly session: string;
    readonly id: string;
    readonly tokens: number;
    readonly bytes: number;
}
type Lease = Readonly<Job & { signal: AbortSignal; advanced?: true }>;
export type PreflightQueueMetrics = { started: number; advanced: number };
interface Lane {
    waiting: Job[];
    running?: { lease: Lease; controller: AbortController };
    tokens: number;
}
const key = (scope: string, session: string) => JSON.stringify([scope, session]);
const validId = (id: string) => typeof id === "string" && id.length > 0 && id.length <= 256;
const size = (n: number) => Number.isSafeInteger(n) && n > 0;

export class CompactionQueue {
    readonly #lanes = new Map<string, Lane>();
    readonly #ready = new Set<string>();
    readonly #urgent = new Set<Job>();
    #overtakes = 0;
    #jobs = 0;
    #tokens = 0;
    #bytes = 0;
    #running = 0;

    get stats() {
        return { jobs: this.#jobs, tokens: this.#tokens, bytes: this.#bytes, running: this.#running };
    }

    // Even the smallest valid job cannot be admitted at this point.
    saturated(scope: string, session: string) {
        return this.#full(this.#lanes.get(key(scope, session)), 1, 1);
    }

    #full(lane: Lane | undefined, tokens: number, bytes: number) {
        return (
            this.#jobs >= 128 ||
            (lane?.waiting.length ?? 0) + Number(!!lane?.running) >= 32 ||
            (lane?.tokens ?? 0) + tokens > 50000 ||
            this.#tokens + tokens > 200000 ||
            this.#bytes + bytes > 64 * 1024 ** 2
        );
    }

    enqueue({ id, scope, session, tokens, bytes }: Job, urgent = false) {
        if (![id, scope, session].every(validId) || !size(tokens) || !size(bytes)) return "invalid";
        const k = key(scope, session);
        const lane: Lane = this.#lanes.get(k) ?? { waiting: [], tokens: 0 };
        const existing = lane.running?.lease.id === id ? lane.running.lease : lane.waiting.find((j) => j.id === id);
        if (existing) return existing.tokens === tokens && existing.bytes === bytes ? "duplicate" : "conflict";
        if (this.#full(lane, tokens, bytes)) return "full";
        const job = { id, scope, session, tokens, bytes };
        lane.waiting.push(job);
        if (urgent === true) this.#urgent.add(job);
        lane.tokens += tokens;
        this.#tokens += tokens;
        this.#bytes += bytes;
        this.#jobs++;
        this.#lanes.set(k, lane);
        if (!lane.running) this.#ready.add(k);
        return "queued";
    }

    take(): Lease | undefined {
        const oldest = this.#ready.values().next().value;
        if (oldest === undefined || this.#running >= 2) return;
        // Consider only each ready session's head. At least one in three
        // grants serves the oldest, even under continuous preflight traffic.
        let k = oldest;
        if (this.#urgent.size && this.#overtakes < 2) {
            for (const candidate of this.#ready) {
                if (!this.#urgent.has(this.#lanes.get(candidate)!.waiting[0])) continue;
                k = candidate;
                break;
            }
        }
        this.#overtakes = k === oldest ? 0 : this.#overtakes + 1;
        this.#ready.delete(k);
        const lane = this.#lanes.get(k)!;
        const controller = new AbortController();
        const job = lane.waiting.shift()!;
        this.#urgent.delete(job);
        const lease: Lease = Object.freeze({
            ...job, signal: controller.signal, ...(k === oldest ? {} : { advanced: true as const }),
        });
        lane.running = { lease, controller };
        this.#running++;
        return lease;
    }

    #release(lane: Lane, job: Job) {
        this.#urgent.delete(job);
        lane.tokens -= job.tokens;
        this.#tokens -= job.tokens;
        this.#bytes -= job.bytes;
        this.#jobs--;
        if (!this.#jobs) this.#overtakes = 0;
    }

    settle(lease: Lease) {
        const k = key(lease.scope, lease.session);
        const lane = this.#lanes.get(k);
        if (!lane || lane.running?.lease !== lease) return false;
        this.#release(lane, lease);
        this.#running--;
        delete lane.running;
        if (lane.waiting.length) this.#ready.add(k);
        else this.#lanes.delete(k);
        return true;
    }

    withdraw({ scope, session, id }: Job) {
        const k = key(scope, session);
        const lane = this.#lanes.get(k);
        if (!lane) return false;
        const i = lane.waiting.findIndex((j) => j.id === id);
        if (i < 0) return false;
        this.#release(lane, lane.waiting.splice(i, 1)[0]);
        if (!lane.waiting.length) {
            this.#ready.delete(k);
            if (!lane.running) this.#lanes.delete(k);
        }
        return true;
    }

    cancel(scope: string, session: string) {
        const k = key(scope, session);
        const lane = this.#lanes.get(k);
        if (!lane) return 0;
        this.#ready.delete(k);
        const pending = lane.waiting.splice(0);
        for (const job of pending) this.#release(lane, job);
        if (!lane.running) this.#lanes.delete(k);
        else lane.running.controller.abort();
        return pending.length;
    }
}

const identity = ({ scope, session, id }: Job) => JSON.stringify([scope, session, id]);
type Release = () => void;

export class SummaryPool {
    readonly #queue = new CompactionQueue();
    readonly #waiting = new Map<string, (lease: Lease) => void>();
    get stats() {
        return this.#queue.stats;
    }

    saturated(scope: string, session: string) {
        return this.#queue.saturated(scope, session);
    }

    acquire(source: Job, signal: AbortSignal, onFull?: () => void, priority?: PreflightQueueMetrics): Promise<Release | null> {
        const job = { ...source };
        if (signal.aborted) return Promise.resolve(null);
        const admission = this.#queue.enqueue(job, priority !== undefined);
        if (admission === "full") onFull?.();
        if (admission !== "queued") return Promise.resolve(null);
        const id = identity(job);
        return new Promise((resolve) => {
            const cancel = () => {
                if (!this.#queue.withdraw(job)) return;
                this.#waiting.delete(id);
                resolve(null);
            };
            this.#waiting.set(id, (lease) => {
                signal.removeEventListener("abort", cancel);
                if (priority) {
                    if (priority.started < Number.MAX_SAFE_INTEGER) priority.started++;
                    if (lease.advanced && priority.advanced < Number.MAX_SAFE_INTEGER) priority.advanced++;
                }
                resolve(() => {
                    if (this.#queue.settle(lease)) this.#pump();
                });
            });
            signal.addEventListener("abort", cancel, { once: true });
            this.#pump();
        });
    }

    #pump() {
        for (let lease = this.#queue.take(); lease; lease = this.#queue.take()) {
            const id = identity(lease);
            const admit = this.#waiting.get(id)!;
            this.#waiting.delete(id);
            admit(lease);
        }
    }
}

export const summaryPool = new SummaryPool();
