/**
 * Connects the scheduler to Web Workers: sends requests, routes replies and crashes,
 * and replaces the workers when the scheduler asks for a restart.
 *
 * Everything runs in one worker except "How many should I play?", which can check
 * thousands of decks: it is shared between several workers. The first worker runs the
 * search with the values known so far; the search either answers or names the decks it
 * needs next (`Need`, when there are several), which every worker works out a piece of
 * (`evaluate`), and the search runs again with them. The answer is exactly the
 * one-worker answer.
 */
import { internalError, type FromWorker, type ToWorker } from "./protocol.ts";
import { LiveScheduler, type Clock, type Listener, type Transport } from "./scheduler.ts";

/** The parts of `Worker` this module uses (tests pass a fake). */
export interface WorkerLike {
  postMessage(message: ToWorker): void;
  terminate(): void;
  onmessage: ((event: MessageEvent<FromWorker>) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
}

export type WorkerFactory = () => WorkerLike;

export interface LiveEngine {
  submit(request: string): number;
  cancel(): void;
  /** Starts every worker a shared search uses, so its first step need not wait for them. */
  warmUp(): void;
  dispose(): void;
}

/** A worker and the reply it owes (each worker works on one message at a time). */
interface Slot {
  readonly worker: WorkerLike;
  waiting: ((reply: string) => void) | null;
}

/** An optimize request as the form builds it (keys in this order, see `buildRequest`). */
const OPTIMIZE = '{"optimize":';

class WorkerTransport implements Transport {
  private slots: Slot[] = [];

  constructor(
    private readonly factory: WorkerFactory,
    private readonly scheduler: () => LiveScheduler,
    private readonly size: number,
  ) {
    this.grow(1);
  }

  send(id: number, request: string): void {
    const done = (reply: string): void => {
      this.scheduler().receive(id, reply);
    };
    if (this.size > 1 && request.startsWith(OPTIMIZE)) this.share(id, JSON.parse(request) as Search, done);
    else this.post(0, id, request, done);
  }

  restart(): void {
    this.dispose();
    this.slots = [];
    this.grow(1);
  }

  warmUp(): void {
    this.grow(this.size);
  }

  dispose(): void {
    for (const slot of this.slots) slot.worker.terminate();
  }

  /** Runs `search` in steps, sharing the decks each step needs between the workers. */
  private share(id: number, search: Search, done: (reply: string) => void): void {
    const known: Known[] = [];
    const problem = { ...search, one_fewer: undefined }; // what `evaluate` takes
    const step = (): void => {
      this.post(0, id, JSON.stringify({ ...search, known }), (reply) => {
        const need = needed(reply);
        if (need === null) {
          done(reply);
          return;
        }
        known.push(...need.known);
        const pieces = split(need.points, this.size);
        this.grow(pieces.length);
        const replies: string[] = [];
        let left = pieces.length;
        pieces.forEach((piece, i) => {
          this.post(i, id, JSON.stringify({ ...problem, evaluate: piece }), (values) => {
            replies[i] = values;
            left -= 1;
            if (left > 0) return;
            // In order, so a failure is the first failing deck's, as in one worker.
            for (const [j, r] of replies.entries()) {
              const data = JSON.parse(r) as { type: string; values?: unknown[] };
              if (data.type !== "Values" || data.values === undefined) {
                done(r);
                return;
              }
              const got = pieces[j] ?? [];
              data.values.forEach((value, k) => known.push({ point: got[k], value }));
            }
            step();
          });
        });
      });
    };
    step();
  }

  private post(slot: number, id: number, request: string, then: (reply: string) => void): void {
    const s = this.slots[slot];
    if (s === undefined) throw new Error(`no worker ${slot}`);
    s.waiting = then;
    s.worker.postMessage({ id, request });
  }

  /** Makes sure there are `n` workers. */
  private grow(n: number): void {
    while (this.slots.length < n) this.slots.push(this.spawn());
  }

  private spawn(): Slot {
    const worker = this.factory();
    const slot: Slot = { worker, waiting: null };
    const live = (): boolean => this.slots.includes(slot); // not a replaced worker's last words
    worker.onmessage = (event) => {
      if (!live()) return;
      const data = event.data;
      if ("reply" in data) {
        const then = slot.waiting;
        slot.waiting = null;
        then?.(data.reply);
      } else this.scheduler().crashed(internalError(data.crash));
    };
    worker.onerror = (event) => {
      if (!live()) return;
      event.preventDefault();
      this.scheduler().crashed(internalError(event.message || "the calculation stopped"));
    };
    return slot;
  }
}

/** An optimize request (only `optimize` and `one_fewer` matter here). */
interface Search {
  readonly optimize: unknown;
  readonly one_fewer?: boolean;
}

interface Known {
  readonly point: unknown;
  readonly value: unknown;
}

/** What a search step needs next (`points`), and the values it worked out itself. */
interface Need {
  readonly type: "Need";
  readonly points: unknown[];
  readonly known: Known[];
}

/** The reply as a `Need`, or `null` when it is the answer. */
function needed(reply: string): Need | null {
  const data = JSON.parse(reply) as { type?: string };
  return data.type === "Need" ? (data as Need) : null;
}

/** `items` in at most `n` pieces, in order, as even as can be. */
export function split<T>(items: readonly T[], n: number): T[][] {
  const size = Math.ceil(items.length / n);
  const pieces: T[][] = [];
  for (let i = 0; i < items.length; i += size) pieces.push(items.slice(i, i + size));
  return pieces;
}

/** How many workers share a search: one per processor, up to eight. */
export function poolSize(): number {
  const cores = typeof navigator === "undefined" ? 1 : navigator.hardwareConcurrency || 1;
  return Math.min(8, Math.max(1, cores));
}

/** A live engine on top of workers made by `factory`. */
export function createLiveEngine(
  factory: WorkerFactory,
  listener: Listener,
  clock?: Clock,
  size = poolSize(),
): LiveEngine {
  let scheduler: LiveScheduler | null = null;
  const transport = new WorkerTransport(
    factory,
    () => {
      if (scheduler === null) throw new Error("scheduler not ready");
      return scheduler;
    },
    size,
  );
  scheduler = new LiveScheduler(transport, listener, clock);
  const s = scheduler;
  return {
    submit: (request) => s.submit(request),
    cancel: () => {
      s.cancel();
    },
    warmUp: () => {
      transport.warmUp();
    },
    dispose: () => {
      s.dispose();
      transport.dispose();
    },
  };
}

/** The browser's calculation worker. */
export function browserWorker(): WorkerLike {
  return new Worker(new URL("./worker.ts", import.meta.url), { type: "module", name: "mtgcalc" });
}
