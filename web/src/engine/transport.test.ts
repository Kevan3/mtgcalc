import { describe, expect, it } from "vitest";

import type { FromWorker, ToWorker } from "./protocol.ts";
import type { Clock } from "./scheduler.ts";
import { probability } from "../test/wasm.ts";
import { createLiveEngine, split, type WorkerLike } from "./transport.ts";

class FakeWorker implements WorkerLike {
  onmessage: ((event: MessageEvent<FromWorker>) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  received: ToWorker[] = [];
  terminated = false;
  postMessage(message: ToWorker): void {
    this.received.push(message);
  }
  terminate(): void {
    this.terminated = true;
  }
  reply(message: FromWorker): void {
    this.onmessage?.({ data: message } as MessageEvent<FromWorker>);
  }
  fail(message: string, handled = true): void {
    let prevented = false;
    const preventDefault = (): void => {
      prevented = true;
    };
    this.onerror?.({ message, preventDefault } as unknown as ErrorEvent);
    expect(prevented).toBe(handled); // a handled error stays out of the browser console
  }
}

/** Timers run immediately: these tests are about routing, not timing. */
const instant: Clock = {
  now: () => 0,
  setTimeout: (fn) => {
    fn();
    return 0;
  },
  clearTimeout: () => undefined,
};

function setup() {
  const workers: FakeWorker[] = [];
  const results: { id: number; reply: string }[] = [];
  const engine = createLiveEngine(
    () => {
      const w = new FakeWorker();
      workers.push(w);
      return w;
    },
    { onResult: (id, reply) => results.push({ id, reply }), onBusy: () => undefined },
    instant,
  );
  const current = (): FakeWorker => {
    const w = workers.at(-1);
    if (w === undefined) throw new Error("no worker");
    return w;
  };
  return { engine, workers, results, current };
}

describe("worker transport", () => {
  it("sends requests to the worker and routes replies back", () => {
    const { engine, current, results } = setup();
    const id = engine.submit("question");
    expect(current().received).toEqual([{ id, request: "question" }]);
    current().reply({ id, reply: "answer" });
    expect(results).toEqual([{ id, reply: "answer" }]);
  });

  it("turns a crash inside the worker into an error answer and replaces the worker", () => {
    const { engine, workers, current, results } = setup();
    const id = engine.submit("question");
    const first = current();
    first.reply({ id, crash: "RuntimeError: unreachable" });
    expect(first.terminated).toBe(true);
    expect(workers).toHaveLength(2);
    expect(JSON.parse(results[0]?.reply ?? "{}")).toMatchObject({ type: "Error", kind: "internal" });
  });

  it("handles a worker that fails to load", () => {
    const { engine, current, results, workers } = setup();
    engine.submit("question");
    current().fail("");
    expect(workers).toHaveLength(2);
    expect(JSON.parse(results[0]?.reply ?? "{}")).toMatchObject({
      kind: "internal",
      message: "the calculation stopped",
    });
  });

  it("ignores anything a replaced worker still says", () => {
    const { engine, current, results } = setup();
    const id = engine.submit("question");
    const old = current();
    old.reply({ id, crash: "boom" }); // replaced
    const next = engine.submit("again");
    old.reply({ id: next, reply: "from the old worker" });
    old.fail("late error", false);
    expect(results).toHaveLength(1);
    current().reply({ id: next, reply: "fresh" });
    expect(results.at(-1)).toEqual({ id: next, reply: "fresh" });
  });

  it("terminates its worker when disposed", () => {
    const { engine, current } = setup();
    const w = current();
    engine.dispose();
    expect(w.terminated).toBe(true);
  });
});

// --- "How many should I play?" is shared between workers ------------------------------

/** Workers that answer with the real WebAssembly when `pump` delivers their replies. */
function realPool(size: number, answer: (request: string) => string = probability) {
  const workers: FakeWorker[] = [];
  const queue: { worker: FakeWorker; message: ToWorker }[] = [];
  const results: string[] = [];
  const engine = createLiveEngine(
    () => {
      const w = new FakeWorker();
      const post = w.postMessage.bind(w);
      w.postMessage = (message) => {
        post(message);
        queue.push({ worker: w, message });
      };
      workers.push(w);
      return w;
    },
    { onResult: (_, reply) => results.push(reply), onBusy: () => undefined },
    instant,
    size,
  );
  /** Delivers every reply (even a replaced worker's), newest first or oldest first. */
  const pump = (oldestFirst = false): void => {
    const next = () => (oldestFirst ? queue.shift() : queue.pop());
    for (let job = next(); job !== undefined; job = next()) {
      job.worker.reply({ id: job.message.id, reply: answer(job.message.request) });
    }
  };
  return { engine, workers, queue, results, pump };
}

const variable = (name: string, lo: number, hi: number) => ({
  type: "Variable",
  name,
  lo,
  hi,
  tags: { type: "frozenset", items: [] },
});
const atLeast = (tag: string, n: number) => ({
  type: "At",
  turn: 3,
  item: { type: "Compare", sel: { type: "Tag", name: tag }, op: ">=", value: n },
});
const atMost = (tag: string, n: number) => ({
  type: "At",
  turn: 5,
  item: { type: "Compare", sel: { type: "Tag", name: tag }, op: "<=", value: n },
});

function search(changes: Record<string, unknown>, extra: Record<string, unknown> = {}): string {
  const optimize = {
    type: "OptimizeProblem",
    deck_size: 60,
    variables: [variable("land", 14, 30), variable("ramp", 0, 12)],
    query: { type: "Query", condition: { type: "And", items: [atLeast("land", 3), atLeast("ramp", 1)] } },
    objective: "max_probability",
    budget: 40,
    ...changes,
  };
  return JSON.stringify({ optimize, ...extra });
}

const target = (percent: number) => ({ type: "Fraction", value: `${percent}/100` });
const oneVariable = { variables: [variable("land", 14, 30)] };
const lumpy = {
  query: {
    type: "Query",
    condition: { type: "And", items: [atLeast("land", 3), atLeast("ramp", 1), atMost("land", 5)] },
  },
};

describe("sharing a search between workers", () => {
  const cases: [string, string][] = [
    ["the best mix (every deck checked)", search({})],
    ["the fewest cards for a target", search({ objective: "min_total", target: target(75) })],
    [
      "a mix where more is not always better",
      search({ objective: "min_total", target: target(50), ...lumpy }),
    ],
    ["a step-by-step search", search({ exhaustive_limit: 0, ...lumpy })],
    [
      "one card type with one fewer",
      search({ objective: "min_count", target: target(80), ...oneVariable }, { one_fewer: true }),
    ],
    ["the best count of one type", search({ ...oneVariable, ...lumpy }, { one_fewer: true })],
    ["a target nothing reaches", search({ objective: "min_total", target: target(100) })],
    ["decks too big to work out", search({}, { limit: 1 })],
    ["a problem the engine refuses", search({ budget: -1 })],
  ];

  for (const [name, request] of cases) {
    it(`gives the one-worker answer: ${name}`, () => {
      const { engine, workers, results, pump } = realPool(3);
      engine.submit(request);
      pump();
      expect(results).toEqual([probability(request)]);
      expect(workers.length).toBeLessThanOrEqual(3);
    });
  }

  it("shares the decks of a step between every worker", () => {
    const { engine, workers, pump } = realPool(3);
    engine.submit(search({}));
    pump();
    expect(workers).toHaveLength(3);
    for (const w of workers) expect(w.received.some((m) => m.request.includes('"evaluate"'))).toBe(true);
    const asks = workers[0]?.received.filter((m) => m.request.includes('"known"')) ?? [];
    expect(asks.length).toBe(2); // what is needed, then the answer
  });

  it("runs everything else in one worker, unchanged", () => {
    const { engine, workers, pump, results } = realPool(3);
    const request = JSON.stringify({ decklist: "20 Forest\n40 Bear", rule: "Forest >= 1", turn: 1 });
    engine.submit(request);
    pump();
    expect(workers).toHaveLength(1);
    expect(workers[0]?.received.map((m) => m.request)).toEqual([request]);
    expect(results).toEqual([probability(request)]);
  });

  it("does not share with one worker", () => {
    const { engine, workers, pump, results } = realPool(1);
    const request = search({});
    engine.submit(request);
    pump();
    expect(workers).toHaveLength(1);
    expect(workers[0]?.received.map((m) => m.request)).toEqual([request]);
    expect(results).toEqual([probability(request)]);
  });

  it("stops the whole search when a helper crashes, and ignores the rest", () => {
    const { engine, workers, queue, results, pump } = realPool(3);
    const id = engine.submit(search({}));
    const ask = queue.pop(); // worker 0 says what it needs ...
    ask?.worker.reply({ id, reply: probability(ask.message.request) });
    expect(queue).toHaveLength(3); // ... and every worker gets a piece
    workers[1]?.reply({ id, crash: "RuntimeError: unreachable" });
    expect(results).toHaveLength(1);
    expect(JSON.parse(results[0] ?? "{}")).toMatchObject({ kind: "internal" });
    expect(workers.slice(0, 3).every((w) => w.terminated)).toBe(true);
    expect(workers).toHaveLength(4); // a fresh first worker
    // The next search starts before the old workers' last replies arrive: they change nothing.
    engine.submit(search({}));
    pump(true);
    expect(results).toEqual([results[0], probability(search({}))]);
  });

  it("answers with the first failing piece's problem, as one worker would", () => {
    const failing = (request: string): string => {
      const first = (JSON.parse(request) as { evaluate?: number[][] }).evaluate?.[0];
      if (first === undefined) return probability(request);
      return JSON.stringify({ type: "Error", kind: "too_large", field: "", message: first.join(",") });
    };
    const { engine, results, pump } = realPool(3, failing);
    engine.submit(search({}));
    pump();
    const need = JSON.parse(probability(search({}, { known: [] }))) as { points: number[][] };
    expect(JSON.parse(results[0] ?? "{}")).toMatchObject({ message: need.points[0]?.join(",") });
  });

  it("passes on the values the search worked out itself", () => {
    const { engine, workers, results, pump } = realPool(3);
    const request = search({ exhaustive_limit: 0, ...lumpy });
    engine.submit(request);
    pump();
    expect(results).toEqual([probability(request)]);
    const asks = (workers[0]?.received ?? [])
      .filter((m) => m.request.includes('"known"'))
      .map((m) => m.request);
    const computed = asks
      .slice(0, -1)
      .flatMap((ask) => (JSON.parse(probability(ask)) as { known: unknown[] }).known);
    expect(computed.length).toBeGreaterThan(0);
    const last = (JSON.parse(asks.at(-1) ?? "{}") as { known: unknown[] }).known;
    for (const k of computed) expect(last).toContainEqual(k);
  });
});

describe("split", () => {
  it("cuts a list into at most n even pieces, in order", () => {
    expect(split([1, 2, 3, 4, 5, 6, 7], 3)).toEqual([[1, 2, 3], [4, 5, 6], [7]]);
    expect(split([1, 2], 3)).toEqual([[1], [2]]);
    expect(split([1, 2, 3], 1)).toEqual([[1, 2, 3]]);
  });
});

describe("warming up", () => {
  it("starts every worker of a shared search once, before it runs", () => {
    const { engine, workers, results, pump } = realPool(3);
    engine.warmUp();
    expect(workers).toHaveLength(3);
    engine.warmUp();
    expect(workers).toHaveLength(3);
    engine.submit(search({}));
    pump();
    expect(workers).toHaveLength(3);
    expect(results).toEqual([probability(search({}))]);
  });
});
