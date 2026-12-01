import { UserInputGenerator } from "./UserInputGenerator";
import { AbstractRunner, RunnerResult } from "../runners/AbstractRunner";
import * as ProgramFactory from "../analysis/ProgramFactory";
import { FuzzConfigStore } from "../FuzzConfigStore";

describe("fuzzer/generators/UserInputGenerator:", () => {
  const tsCode = `export function testFn(n: number, s: string): string { return s + n; }`;
  const program = ProgramFactory.fromSource(() => tsCode, "typescript");
  const fnDef = program.functionsExported["testFn"];

  it("metadata and initial state", () => {
    const gen = new UserInputGenerator(fnDef, "seed123");
    expect(gen.name).toBe("UserInputGenerator");
    expect(gen.humanName).toBe("User");
    expect(gen.isTransformable).toBe(false);
    expect(gen.nextable()).toBe(false);
    expect(() => gen.next()).toThrow();
  });

  it("produce inputs from runner and tags origin correctly", async () => {
    let passedInputs: unknown[] = [];
    const mockRunner = new MockRunner("testFnGenerator", async (inputs) => {
      passedInputs = inputs;
      return {
        result: {
          tag: "value",
          value: [42, "hello"],
          seq: 1,
        },
        env: {},
      };
    });

    const dftOptions = FuzzConfigStore.getDefaultFuzzOptions();
    const gen = new UserInputGenerator(fnDef, "seed123", mockRunner);
    gen.onRunStart(true, [], undefined, dftOptions, mockRunner);

    expect(gen.nextable()).toBe("soon");
    const input = await gen.nextSoon();

    expect(passedInputs.length).toBe(1);
    const firstArg = passedInputs[0];
    expect(
      firstArg !== null &&
        typeof firstArg === "object" &&
        "__nanofuzz_type" in firstArg &&
        Reflect.get(firstArg, "__nanofuzz_type") === "prng"
    ).toBeTrue();

    expect(input.value.length).toBe(2);
    expect<unknown>(input.value[0]).toEqual({
      tag: "ArgValueTypeWrapped",
      value: 42,
    });
    expect<unknown>(input.value[1]).toEqual({
      tag: "ArgValueTypeWrapped",
      value: "hello",
    });

    expect(input.source).toEqual({
      type: "generator",
      generator: "UserInputGenerator",
      fnName: "testFnGenerator",
    });
  });

  it("treat results.length === 0 as an internal failure", async () => {
    let callCount = 0;
    const mockRunner = new MockRunner("testFnGenerator", async () => {
      callCount++;
      if (callCount === 1) {
        return {
          result: {
            tag: "value",
            value: [99, "world"],
            seq: 1,
          },
          env: {},
        };
      }
      return {
        result: {
          tag: "value",
          value: undefined,
          seq: 2,
        },
        env: {},
      };
    });

    const dftOptions = FuzzConfigStore.getDefaultFuzzOptions();
    const gen = new UserInputGenerator(fnDef, "seed123", mockRunner);
    gen.onRunStart(true, [], undefined, dftOptions, mockRunner);

    expect(gen.nextable()).toBe("soon");
    const first = await gen.nextSoon();
    expect<unknown>(first.value[0].value).toBe(99);

    // The subsequent calls return results: [] which is an internal failure, not voluntary exhaustion.
    // After consecutive failures threshold is reached, nextSoon() throws an Error.
    let caughtError: unknown;
    while (gen.nextable() === "soon") {
      try {
        await gen.nextSoon();
      } catch (e: unknown) {
        caughtError = e;
        break;
      }
    }
    expect(caughtError instanceof Error).toBeTrue();
    if (caughtError instanceof Error) {
      expect(caughtError.message).toContain("failed to produce valid inputs");
    }
    expect(gen.nextable()).toBe(false);
    const cf: number = gen.consecutiveFailures;
    expect(cf).toBe(5);
  });

  it("treat results === undefined as an internal error rather than voluntary exhaustion", async () => {
    const mockRunner = new MockRunner("testFnGenerator", async () => {
      return {
        results: undefined!,
        seq: 1,
        env: {},
      };
    });

    const dftOptions = FuzzConfigStore.getDefaultFuzzOptions();
    const gen = new UserInputGenerator(fnDef, "seed123", mockRunner);
    gen.onRunStart(true, [], undefined, dftOptions, mockRunner);

    let caughtError: unknown;
    try {
      await gen.nextSoon();
    } catch (e: unknown) {
      caughtError = e;
    }

    expect(caughtError instanceof Error).toBeTrue();
    expect(gen.nextable()).toBe(false);
  });

  it("treat runner failure as an internal error", async () => {
    const mockRunner = new MockRunner("testFnGenerator", async () => {
      throw new Error(
        'Runner "testFnGenerator" IPC contract violation: requested 10 repetition(s) but host returned 0'
      );
    });

    const dftOptions = FuzzConfigStore.getDefaultFuzzOptions();
    const gen = new UserInputGenerator(fnDef, "seed123", mockRunner);
    gen.onRunStart(true, [], undefined, dftOptions, mockRunner);

    let caughtError: unknown;
    try {
      await gen.nextSoon();
    } catch (e: unknown) {
      caughtError = e;
    }

    expect(caughtError instanceof Error).toBeTrue();
    if (caughtError instanceof Error) {
      expect(caughtError.message).toContain("IPC contract violation");
    }
    expect(gen.nextable()).toBe(false);
  });

  it("throws error if user generator throws an exception", async () => {
    const mockRunner = new MockRunner("testFnGenerator", async () => {
      return {
        result: {
          tag: "error",
          name: "TypeError",
          message: "something exploded in generator",
          stack: "TypeError: something exploded",
          seq: 1,
        },
        env: {},
      };
    });

    const dftOptions = FuzzConfigStore.getDefaultFuzzOptions();
    const gen = new UserInputGenerator(fnDef, "seed123", mockRunner);
    gen.onRunStart(true, [], undefined, dftOptions, mockRunner);

    let caughtError: unknown;
    try {
      await gen.nextSoon();
    } catch (e: unknown) {
      caughtError = e;
    }

    expect(caughtError instanceof Error).toBeTrue();
    if (caughtError instanceof Error) {
      expect(caughtError.message).toContain("something exploded in generator");
    }
    const cf5: number = gen.consecutiveFailures;
    expect(cf5).toBe(5);
    const fc5: number = gen.failureCount;
    expect(fc5).toBe(5);
    const ticks = Array.from(gen.failureTicks);
    expect(ticks.length).toBe(5);
    expect(ticks[0]).toBe(1);
    expect(ticks[4]).toBe(5);
  });

  it("resets consecutive failure counter when a valid input is produced after an error", async () => {
    let callCount = 0;
    const mockRunner = new MockRunner("testFnGenerator", async () => {
      callCount++;
      if (callCount === 1) {
        return {
          result: {
            tag: "error",
            name: "TemporaryError",
            message: "transient network/timeout failure",
            seq: 1,
          },
          env: {},
        };
      }
      return {
        result: {
          tag: "value",
          value: [42, "recovered"],
          seq: 2,
        },
        env: {},
      };
    });

    const dftOptions = FuzzConfigStore.getDefaultFuzzOptions();
    const gen = new UserInputGenerator(fnDef, "seed123", mockRunner);
    gen.onRunStart(true, [], undefined, dftOptions, mockRunner);

    const input = await gen.nextSoon();
    expect<unknown>(input.value[0].value).toBe(42);
    expect<unknown>(input.value[1].value).toBe("recovered");

    const failCount: number = gen.failureCount;
    expect(failCount).toBe(1);
    const recoveredTicks: number[] = Array.from(gen.failureTicks);
    expect(recoveredTicks.length).toBe(1);
    expect(recoveredTicks[0]).toBe(1);
    const cf: number = gen.consecutiveFailures;
    expect(cf).toBe(0);
  });

  it("throws error if user generator throws UnsatisfiedAssumption", async () => {
    const mockRunner = new MockRunner("testFnGenerator", async () => {
      return {
        result: {
          tag: "skip",
          message: "Cannot assume this",
          seq: 1,
        },
        env: {},
      };
    });

    const dftOptions = FuzzConfigStore.getDefaultFuzzOptions();
    const gen = new UserInputGenerator(fnDef, "seed123", mockRunner);
    gen.onRunStart(true, [], undefined, dftOptions, mockRunner);

    let caughtError: unknown;
    try {
      await gen.nextSoon();
    } catch (e: unknown) {
      caughtError = e;
    }

    expect(caughtError instanceof Error).toBeTrue();
    if (caughtError instanceof Error) {
      expect(caughtError.message).toContain(
        "UnsatisfiedAssumption which is not allowed in input generators"
      );
    }
  });

  it("throws error if user generator times out", async () => {
    const mockRunner = new MockRunner("testFnGenerator", async () => {
      return {
        result: {
          tag: "timeout",
          seq: 1,
        },
        env: {},
      };
    });

    const dftOptions = FuzzConfigStore.getDefaultFuzzOptions();
    const gen = new UserInputGenerator(fnDef, "seed123", mockRunner);
    gen.onRunStart(true, [], undefined, dftOptions, mockRunner);

    let caughtError: unknown;
    try {
      await gen.nextSoon();
    } catch (e: unknown) {
      caughtError = e;
    }

    expect(caughtError instanceof Error).toBeTrue();
    if (caughtError instanceof Error) {
      expect(caughtError.message).toContain("timed out exceeding");
    }
  });

  it("throws error if user generator returns non-array and non-undefined value", async () => {
    const mockRunner = new MockRunner("testFnGenerator", async () => {
      return {
        result: {
          tag: "value",
          value: 12345, // invalid: should be [12345, ...]
          seq: 1,
        },
        env: {},
      };
    });

    const dftOptions = FuzzConfigStore.getDefaultFuzzOptions();
    const gen = new UserInputGenerator(fnDef, "seed123", mockRunner);
    gen.onRunStart(true, [], undefined, dftOptions, mockRunner);

    let caughtError: unknown;
    try {
      await gen.nextSoon();
    } catch (e: unknown) {
      caughtError = e;
    }

    expect(caughtError instanceof Error).toBeTrue();
    if (caughtError instanceof Error) {
      expect(caughtError.message).toContain("failed to produce valid inputs");
    }
  });
});

class MockRunner extends AbstractRunner {
  private _runFn: (inputs: unknown[]) => Promise<RunnerResult>;

  public constructor(
    name: string,
    runFn: (inputs: unknown[]) => Promise<RunnerResult>
  ) {
    super(name);
    this._runFn = runFn;
  } // fn: constructor

  public override killHost(): void {
    // No-op
  }

  public override async run(
    inputs: unknown[],
    _timeout?: number
  ): Promise<RunnerResult> {
    return this._runFn(inputs);
  } // fn: run
} // class: MockRunner
