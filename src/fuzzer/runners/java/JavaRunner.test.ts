import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { isCoverageHits } from "../../measures/CoverageMeasure";
import { JavaRunner } from "./JavaRunner";
import { JavaHost } from "./JavaHost";
import { RunnerFactory } from "../RunnerFactory";
import { FunctionDef } from "../../analysis/FunctionDef";
import { ArgDef } from "../../analysis/ArgDef";
import * as ProgramFactory from "../../analysis/ProgramFactory";
import * as Parser from "../../adapters/ParserAdapter";
import { FuzzEnv } from "../../Types";
import { getDefaultFuzzExecutionOptions } from "../../FuzzerFactory";
import * as JSONN from "../../../Jsonn";

describe("fuzzer/runners/java/JavaRunner: ", () => {
  let tempDir: string;

  beforeAll(async () => {
    await Parser.init();
  });

  beforeEach(() => {
    tempDir = fs.mkdtempSync(
      path.join(fs.realpathSync(os.tmpdir()), "nanofuzz-javarunner-test-")
    );
  });

  afterEach(() => {
    if (fs.existsSync(tempDir)) {
      try {
        fs.rmSync(tempDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup error
      }
    }
  });

  it("executes basic Java functions with numbers and return values", async () => {
    const javaPath = path.join(tempDir, "Calculator.java");
    fs.writeFileSync(
      javaPath,
      `public class Calculator {
    public static int add(int a, int b) {
        return a + b;
    }
}
`
    );

    const program = ProgramFactory.fromFile(javaPath, "java");
    const fnDef = program.functionsExported["add"];
    const env = createTestEnv(fnDef);

    const runner = new JavaRunner(javaPath, "add", env);
    await runner.onRunStart();

    const res = await runner.run([10, 32], 5000);
    expect(res.results[0].tag).toBe("value");
    if (res.results[0].tag === "value") {
      expect(res.results[0].value).toBe(42);
    }

    await runner.onRunEnd();
  });

  it("round-trips enum values through runner IPC", async () => {
    const javaPath = path.join(tempDir, "EnumRoundTrip.java");
    fs.writeFileSync(
      javaPath,
      `public class EnumRoundTrip {
    public enum Color { RED, GREEN, BLUE }
    public static Color echo(Color color) { return color; }
}
`
    );

    const program = ProgramFactory.fromFile(javaPath, "java");
    const env = createTestEnv(program.functionsExported["echo"]);
    const runner = new JavaRunner(javaPath, "echo", env);
    await runner.onRunStart();

    const res = await runner.run(["GREEN"], 5000);
    expect(res.results[0].tag).toBe("value");
    if (res.results[0].tag === "value") {
      expect(res.results[0].value).toBe("GREEN");
    }

    await runner.onRunEnd();
  });

  it("round-trips UUID values through runner IPC", async () => {
    const javaPath = path.join(tempDir, "UuidRoundTrip.java");
    fs.writeFileSync(
      javaPath,
      `import java.util.UUID;
public class UuidRoundTrip {
    public static UUID echo(UUID id) { return id; }
}
`
    );

    const program = ProgramFactory.fromFile(javaPath, "java");
    const env = createTestEnv(program.functionsExported["echo"]);
    const runner = new JavaRunner(javaPath, "echo", env);
    await runner.onRunStart();

    const uuid = "9d3e7a10-24b5-4c6d-8e9f-0123456789ab";
    const res = await runner.run([uuid], 5000);
    expect(res.results[0].tag).toBe("value");
    if (res.results[0].tag === "value") {
      expect(res.results[0].value).toBe(uuid);
    }

    await runner.onRunEnd();
  });

  it("round-trips nested record components through runner IPC", async () => {
    const javaPath = path.join(tempDir, "RecordRoundTrip.java");
    fs.writeFileSync(
      javaPath,
      `import java.util.UUID;
public class RecordRoundTrip {
    public enum Color { RED, BLUE }
    public record Inner(UUID id) {}
    public record Point(Color color, Inner inner, int x) {}
    public static Point echo(Point point) { return point; }
}
`
    );

    const program = ProgramFactory.fromFile(javaPath, "java");
    const env = createTestEnv(program.functionsExported["echo"]);
    const runner = new JavaRunner(javaPath, "echo", env);
    await runner.onRunStart();

    const input = {
      color: "BLUE",
      inner: { id: "9d3e7a10-24b5-4c6d-8e9f-0123456789ab" },
      x: 17,
    };
    const res = await runner.run([input], 5000);
    expect(res.results[0].tag).toBe("value");
    if (res.results[0].tag === "value") {
      expect(res.results[0].value).toEqual(input);
    }

    await runner.onRunEnd();
  });

  it("round-trips nested generic collection values through runner IPC", async () => {
    const javaPath = path.join(tempDir, "GenericCollectionsRoundTrip.java");
    fs.writeFileSync(
      javaPath,
      `import java.util.Collection;
import java.util.Deque;
    import java.util.ArrayDeque;
import java.util.List;
import java.util.NavigableMap;
import java.util.NavigableSet;
import java.util.Optional;
import java.util.Queue;
import java.util.Set;
import java.util.UUID;
public class GenericCollectionsRoundTrip {
    public enum Color { RED, BLUE }
    public static List<String> inspect(
        Collection<UUID> ids,
    Iterable<UUID> iterable,
        ArrayDeque<UUID> arrayDeque,
        Queue<Color> queue,
        Deque<Integer> deque,
        NavigableSet<Color> sorted,
        NavigableMap<String, List<UUID>> grouped,
        Optional<Set<Color>> optional
    ) {
        return List.of(
            ids.iterator().next().toString(),
            iterable.iterator().next().toString(),
            arrayDeque.removeFirst().toString(),
            queue.remove().name(),
            String.valueOf(deque.removeFirst()),
            sorted.first().name(),
            grouped.get("ids").get(0).toString(),
            String.valueOf(optional.orElseThrow().contains(Color.BLUE))
        );
    }
}
`
    );

    const program = ProgramFactory.fromFile(javaPath, "java");
    const env = createTestEnv(program.functionsExported["inspect"]);
    const runner = new JavaRunner(javaPath, "inspect", env);
    await runner.onRunStart();

    const uuid = "9d3e7a10-24b5-4c6d-8e9f-0123456789ab";
    const res = await runner.run(
      [
        [uuid],
        [uuid],
        [uuid],
        ["BLUE"],
        [17],
        ["BLUE", "RED"],
        { ids: [uuid] },
        ["BLUE"],
      ],
      5000
    );
    expect(res.results[0].tag).toBe("value");
    if (res.results[0].tag === "value") {
      expect(res.results[0].value).toEqual([
        uuid,
        uuid,
        uuid,
        "BLUE",
        "17",
        "RED",
        uuid,
        "true",
      ]);
    }

    await runner.onRunEnd();
  });

  it("executes functions with strings, booleans, and arrays", async () => {
    const javaPath = path.join(tempDir, "Greeter.java");
    fs.writeFileSync(
      javaPath,
      `public class Greeter {
    public static String greet(String name, int count, boolean uppercase, int[] items) {
        int sum = 0;
        if (items != null) {
            for (int x : items) sum += x;
        }
        String msg = "Hello, " + name + "! count=" + count + " sum=" + sum;
        if (uppercase) {
            msg = msg.toUpperCase();
        }
        return msg;
    }
}
`
    );

    const program = ProgramFactory.fromFile(javaPath, "java");
    const fnDef = program.functionsExported["greet"];
    const env = createTestEnv(fnDef);

    const runner = new JavaRunner(javaPath, "greet", env);
    await runner.onRunStart();

    const res = await runner.run(["Alice", 3, true, [1, 2, 3]], 5000);
    expect(res.results[0].tag).toBe("value");
    if (res.results[0].tag === "value") {
      expect(res.results[0].value).toBe("HELLO, ALICE! COUNT=3 SUM=6");
    }

    await runner.onRunEnd();
  });

  it("executes instance methods on classes with default constructor", async () => {
    const javaPath = path.join(tempDir, "Counter.java");
    fs.writeFileSync(
      javaPath,
      `public class Counter {
    private int base = 100;
    public int offset(int delta) {
        return base + delta;
    }
}
`
    );

    const program = ProgramFactory.fromFile(javaPath, "java");
    expect(program.functionsNotSupported["offset"]).toBeDefined();
    const fnRef = program.functionsNotSupported["offset"].function!;
    const fnDef = FunctionDef.fromFunctionRef(fnRef);
    const env = createTestEnv(fnDef);

    const runner = new JavaRunner(javaPath, "offset", env);
    await runner.onRunStart();

    const res = await runner.run([25], 5000);
    expect(res.results[0].tag).toBe("value");
    if (res.results[0].tag === "value") {
      expect(res.results[0].value).toBe(125);
    }

    await runner.onRunEnd();
  });

  it("catches exceptions without terminating the host process", async () => {
    const javaPath = path.join(tempDir, "Divider.java");
    fs.writeFileSync(
      javaPath,
      `public class Divider {
    public static int divide(int a, int b) {
        if (b == 0) {
            throw new IllegalArgumentException("division by zero");
        }
        return a / b;
    }
}
`
    );

    const program = ProgramFactory.fromFile(javaPath, "java");
    const fnDef = program.functionsExported["divide"];
    const env = createTestEnv(fnDef);

    const runner = new JavaRunner(javaPath, "divide", env);
    await runner.onRunStart();

    // Normal invocation
    const okRes = await runner.run([10, 2], 5000);
    expect(okRes.results[0].tag).toBe("value");
    if (okRes.results[0].tag === "value") {
      expect(okRes.results[0].value).toBe(5);
    }

    // Exception invocation
    const errRes = await runner.run([10, 0], 5000);
    expect(errRes.results[0].tag).toBe("error");
    if (errRes.results[0].tag === "error") {
      expect(errRes.results[0].name).toBe("IllegalArgumentException");
      expect(errRes.results[0].message).toContain("division by zero");
      expect(errRes.results[0].source).toBe("put");
    }

    // Process is still alive and responds to subsequent invocations
    const recoverRes = await runner.run([100, 4], 5000);
    expect(recoverRes.results[0].tag).toBe("value");
    if (recoverRes.results[0].tag === "value") {
      expect(recoverRes.results[0].value).toBe(25);
    }

    await runner.onRunEnd();
  });

  it("catches UnsatisfiedAssumptionException and reports skip", async () => {
    const javaPath = path.join(tempDir, "Filtered.java");
    fs.writeFileSync(
      javaPath,
      `import static com.nanofuzz.runtime.Assume.assume;

public class Filtered {
    public static int mustBePositive(int x) {
        assume(x > 0, "x must be positive");
        return x * 2;
    }
}
`
    );

    const program = ProgramFactory.fromFile(javaPath, "java");
    const fnDef = program.functionsExported["mustBePositive"];
    const env = createTestEnv(fnDef);

    const runner = new JavaRunner(javaPath, "mustBePositive", env);
    await runner.onRunStart();

    // Valid input
    const okRes = await runner.run([5], 5000);
    expect(okRes.results[0].tag).toBe("value");
    if (okRes.results[0].tag === "value") {
      expect(okRes.results[0].value).toBe(10);
    }

    // Skipped input (unsatisfied assumption)
    const skipRes = await runner.run([-3], 5000);
    expect(skipRes.results[0].tag).toBe("skip");
    if (skipRes.results[0].tag === "skip") {
      expect(skipRes.results[0].message).toBe("x must be positive");
    }

    await runner.onRunEnd();
  });

  it("executes property validators in-host", async () => {
    const javaPath = path.join(tempDir, "ValidatorTest.java");
    fs.writeFileSync(
      javaPath,
      `import com.nanofuzz.runtime.FuzzTestResult;
import com.nanofuzz.runtime.ValidatorResult;

public class ValidatorTest {
    public static int doubleVal(int x) {
        return x * 2;
    }

    public static ValidatorResult doubleValValidator(FuzzTestResult r) {
        int inVal = r.getIn(0);
        int outVal = r.getOut();
        return ValidatorResult.from(outVal == inVal * 2);
    }
}
`
    );

    const program = ProgramFactory.fromFile(javaPath, "java");
    const fnDef = program.functionsExported["doubleVal"];
    const validatorDef = program.functionsExported["doubleValValidator"];
    const env = createTestEnv(fnDef, [validatorDef.getRef()]);

    const runner = new JavaRunner(javaPath, "doubleVal", env);
    await runner.onRunStart();

    const res = await runner.run([7], 5000, ["doubleValValidator"]);
    expect(res.results[0].tag).toBe("value");
    if (res.results[0].tag === "value") {
      expect(res.results[0].value).toBe(14);
      expect(res.results[0].validators).toBeDefined();
      expect(res.results[0].validators!["doubleValValidator"]).toEqual({
        tag: "value",
        value: ["pass"],
      });
    }

    // Batch run with repetitions > 1 and validators
    const batchRes = await runner.run([7], 5000, ["doubleValValidator"], {}, 3);
    expect(batchRes.results.length).toBe(3);
    for (let i = 0; i < batchRes.results.length; i++) {
      expect(batchRes.results[i].validators).toBeDefined();
      expect(batchRes.results[i].validators!["doubleValValidator"]).toEqual({
        tag: "value",
        value: ["pass"],
      });
    }

    await runner.onRunEnd();
  });

  it("captures java assert statements and reports them as fail tuple", async () => {
    const javaPath = path.join(tempDir, "AssertValidatorTest.java");
    fs.writeFileSync(
      javaPath,
      `import com.nanofuzz.runtime.FuzzTestResult;

public class AssertValidatorTest {
    public static int identity(int x) {
        return x;
    }

    public static String assertValidator(FuzzTestResult r) {
        int inVal = r.getIn(0);
        assert inVal > 10 : "inVal must be greater than 10";
        return "pass";
    }
}
`
    );

    const program = ProgramFactory.fromFile(javaPath, "java");
    const fnDef = program.functionsExported["identity"];
    const validatorDef = program.functionsExported["assertValidator"];
    const env = createTestEnv(fnDef, [validatorDef.getRef()]);

    const runner = new JavaRunner(javaPath, "identity", env);
    await runner.onRunStart();

    const res = await runner.run([5], 5000, ["assertValidator"]);
    expect(res.results[0].tag).toBe("value");
    if (res.results[0].tag === "value") {
      expect(res.results[0].validators).toBeDefined();
      expect(res.results[0].validators!["assertValidator"]).toEqual({
        tag: "value",
        value: ["fail", "inVal must be greater than 10"],
      });
    }

    // Batch run with repetitions > 1 and validators asserting exact failure tuple
    const batchRes = await runner.run([5], 5000, ["assertValidator"], {}, 3);
    expect(batchRes.results.length).toBe(3);
    for (let i = 0; i < batchRes.results.length; i++) {
      expect(batchRes.results[i].validators).toBeDefined();
      expect(batchRes.results[i].validators!["assertValidator"]).toEqual({
        tag: "value",
        value: ["fail", "inVal must be greater than 10"],
      });
    }

    // Batch run with repetitions > 1 where validator passes
    const batchPassRes = await runner.run(
      [20],
      5000,
      ["assertValidator"],
      {},
      3
    );
    expect(batchPassRes.results.length).toBe(3);
    for (let i = 0; i < batchPassRes.results.length; i++) {
      expect(batchPassRes.results[i].validators).toBeDefined();
      expect(batchPassRes.results[i].validators!["assertValidator"]).toEqual({
        tag: "value",
        value: ["pass"],
      });
    }

    await runner.onRunEnd();
  });

  it("evaluates property validators per-repetition on varying outputs in batch mode", async () => {
    const javaPath = path.join(tempDir, "BatchVaryingTest.java");
    fs.writeFileSync(
      javaPath,
      `import com.nanofuzz.runtime.FuzzTestResult;

public class BatchVaryingTest {
    private static int counter = 0;
    public static int nextVal() {
        counter++;
        if (counter == 1) return 20;
        return 5;
    }

    public static String isGreaterThanTen(FuzzTestResult r) {
        int outVal = r.getOut();
        if (outVal > 10) return "pass";
        return "fail";
    }
}
`
    );

    const program = ProgramFactory.fromFile(javaPath, "java");
    const fnDef = program.functionsExported["nextVal"];
    const valDef = program.functionsExported["isGreaterThanTen"];
    const env = createTestEnv(fnDef, [valDef.getRef()]);

    const runner = new JavaRunner(javaPath, "nextVal", env);
    await runner.onRunStart();

    const batchRes = await runner.run([], 5000, ["isGreaterThanTen"], {}, 2);
    expect(batchRes.results.length).toBe(2);
    expect(batchRes.results[0].validators?.["isGreaterThanTen"]).toEqual({
      tag: "value",
      value: ["pass"],
    });
    expect(batchRes.results[1].validators?.["isGreaterThanTen"]).toEqual({
      tag: "value",
      value: ["fail"],
    });

    await runner.onRunEnd();
  });

  it("handles Java validators validating PUT exceptions and structured exception details", async () => {
    const javaPath = path.join(tempDir, "ExceptionValidatorTest.java");
    fs.writeFileSync(
      javaPath,
      `import com.nanofuzz.runtime.FuzzTestResult;
import com.nanofuzz.runtime.ValidatorResult;

public class ExceptionValidatorTest {
    public static int throwsOnNegative(int x) {
        if (x < 0) {
            throw new IllegalArgumentException("negative value rejected");
        }
        return x * 2;
    }

    public static ValidatorResult exnValidator(FuzzTestResult r) {
        if (r.isException()) {
            if (r.getExceptionDetails() != null &&
                "java.lang.IllegalArgumentException".equals(r.getExceptionDetails().getName()) &&
                r.getExceptionDetails().getMessage().contains("negative value rejected")) {
                return ValidatorResult.PASS;
            }
            return ValidatorResult.FAIL;
        }
        int outVal = r.getOut();
        return ValidatorResult.from(outVal >= 0);
    }

    public static String failValidator(FuzzTestResult r) {
        return "fail";
    }

    public static String unknownValidator(FuzzTestResult r) {
        return "unknown";
    }
}
`
    );

    const program = ProgramFactory.fromFile(javaPath, "java");
    const fnDef = program.functionsExported["throwsOnNegative"];
    const exnVal = program.functionsExported["exnValidator"];
    const failVal = program.functionsExported["failValidator"];
    const unkVal = program.functionsExported["unknownValidator"];
    const env = createTestEnv(fnDef, [
      exnVal.getRef(),
      failVal.getRef(),
      unkVal.getRef(),
    ]);

    const runner = new JavaRunner(javaPath, "throwsOnNegative", env);
    await runner.onRunStart();

    const res = await runner.run([-5], 5000, [
      "exnValidator",
      "failValidator",
      "unknownValidator",
    ]);

    expect(res.results[0].tag).toBe("error");
    expect(res.results[0].validators).toBeDefined();
    expect(res.results[0].validators!["exnValidator"]).toEqual({
      tag: "value",
      value: ["pass"],
    });
    expect(res.results[0].validators!["failValidator"]).toEqual({
      tag: "value",
      value: ["fail"],
    });
    expect(res.results[0].validators!["unknownValidator"]).toEqual({
      tag: "value",
      value: ["unknown"],
    });

    await runner.onRunEnd();
  });

  it("captures unhandled exception in Java property validator without terminating host", async () => {
    const javaPath = path.join(tempDir, "BuggyValidatorTest.java");
    fs.writeFileSync(
      javaPath,
      `import com.nanofuzz.runtime.FuzzTestResult;

public class BuggyValidatorTest {
    public static int identity(int x) {
        return x;
    }

    public static String buggyValidator(FuzzTestResult r) {
        throw new NullPointerException("unhandled validator bug");
    }
}
`
    );

    const program = ProgramFactory.fromFile(javaPath, "java");
    const fnDef = program.functionsExported["identity"];
    const buggyVal = program.functionsExported["buggyValidator"];
    const env = createTestEnv(fnDef, [buggyVal.getRef()]);

    const runner = new JavaRunner(javaPath, "identity", env);
    await runner.onRunStart();

    const res = await runner.run([10], 5000, ["buggyValidator"]);
    expect(res.results[0].tag).toBe("value");
    expect(res.results[0].validators).toBeDefined();
    expect(res.results[0].validators!["buggyValidator"].tag).toBe("error");
    if (res.results[0].validators!["buggyValidator"].tag === "error") {
      expect(res.results[0].validators!["buggyValidator"].message).toContain(
        "unhandled validator bug"
      );
    }

    await runner.onRunEnd();
  });

  it("handles hanging Java validator with timeout without hanging host", async () => {
    const javaPath = path.join(tempDir, "HangingValidatorTest.java");
    fs.writeFileSync(
      javaPath,
      `import com.nanofuzz.runtime.FuzzTestResult;

public class HangingValidatorTest {
    public static int identity(int x) {
        return x;
    }

    public static String hangingValidator(FuzzTestResult r) {
        while (true) {
            // infinite loop in validator
        }
    }
}
`
    );

    const program = ProgramFactory.fromFile(javaPath, "java");
    const fnDef = program.functionsExported["identity"];
    const hangingVal = program.functionsExported["hangingValidator"];
    const env = createTestEnv(fnDef, [hangingVal.getRef()]);

    const runner = new JavaRunner(javaPath, "identity", env);
    await runner.onRunStart();

    const res = await runner.run([10], 200, ["hangingValidator"]);
    expect(res.results[0].tag).toBe("value");
    expect(res.results[0].validators).toBeDefined();
    expect(res.results[0].validators!["hangingValidator"]).toEqual({
      tag: "timeout",
    });

    await runner.onRunEnd();
  });

  it("executes Java property validators when the PUT times out", async () => {
    const javaPath = path.join(tempDir, "PutTimeoutTest.java");
    fs.writeFileSync(
      javaPath,
      `import com.nanofuzz.runtime.FuzzTestResult;
import com.nanofuzz.runtime.ValidatorResult;

public class PutTimeoutTest {
    public static int hanging(int x) {
        while (true) {}
    }

    public static ValidatorResult timeoutValidator(FuzzTestResult r) {
        return r.isTimeout() ? ValidatorResult.PASS : ValidatorResult.FAIL;
    }
}
`
    );

    const program = ProgramFactory.fromFile(javaPath, "java");
    const fnDef = program.functionsExported["hanging"];
    const valDef = program.functionsExported["timeoutValidator"];
    const env = createTestEnv(fnDef, [valDef.getRef()]);

    const runner = new JavaRunner(javaPath, "hanging", env);
    await runner.onRunStart();

    const res = await runner.run([1], 100, ["timeoutValidator"]);
    expect(res.results[0].tag).toBe("timeout");
    expect(res.results[0].validators).toBeDefined();
    expect(res.results[0].validators!["timeoutValidator"]).toEqual({
      tag: "value",
      value: ["pass"],
    });

    await runner.onRunEnd();
  });

  it("executes functions with BigInteger, byte[], Set, and Map across MessagePack IPC", async () => {
    const javaPath = path.join(tempDir, "DataTypes.java");
    fs.writeFileSync(
      javaPath,
      `import java.math.BigInteger;
import java.util.Set;
import java.util.Map;

public class DataTypes {
    public static BigInteger addBig(BigInteger a, BigInteger b) {
        return a.add(b);
    }

    public static byte[] reverseBytes(byte[] bytes) {
        byte[] rev = new byte[bytes.length];
        for (int i = 0; i < bytes.length; i++) {
            rev[i] = bytes[bytes.length - 1 - i];
        }
        return rev;
    }
}
`
    );

    const program = ProgramFactory.fromFile(javaPath, "java");
    const addBigDef = program.functionsExported["addBig"];
    const envBig = createTestEnv(addBigDef);

    const runnerBig = new JavaRunner(javaPath, "addBig", envBig);
    await runnerBig.onRunStart();

    const resBig = await runnerBig.run([100n, 200n], 5000);
    expect(resBig.results[0].tag).toBe("value");
    if (resBig.results[0].tag === "value") {
      expect(resBig.results[0].value).toBe(300n);
    }
    await runnerBig.onRunEnd();

    const revDef = program.functionsExported["reverseBytes"];
    const envRev = createTestEnv(revDef);
    const runnerRev = new JavaRunner(javaPath, "reverseBytes", envRev);
    await runnerRev.onRunStart();

    const inBytes = new Uint8Array([1, 2, 3, 4]);
    const resBytes = await runnerRev.run([inBytes], 5000);
    expect(resBytes.results[0].tag).toBe("value");
    if (resBytes.results[0].tag === "value") {
      expect(resBytes.results[0].value).toEqual(new Uint8Array([4, 3, 2, 1]));
    }
    await runnerRev.onRunEnd();
  });

  it("round-trips packaged classes, Map<String, Object>, Set<String>, and long across IPC", async () => {
    const pkgDir = path.join(tempDir, "com", "example", "ipc");
    fs.mkdirSync(pkgDir, { recursive: true });
    const javaPath = path.join(pkgDir, "PackagedIpc.java");
    fs.writeFileSync(
      javaPath,
      `package com.example.ipc;

import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.Map;
import java.util.Set;

public class PackagedIpc {
    public static Map<String, Object> roundTripMap(String key, long count, Set<String> tags, Map<String, Integer> scores) {
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("key", key);
        out.put("count", count);
        out.put("tagCount", tags.size());
        out.put("scores", scores);
        return out;
    }

    public static Set<String> echoSet(Set<String> items) {
        return new LinkedHashSet<>(items);
    }
}
`
    );

    const program = ProgramFactory.fromFile(javaPath, "java");
    const mapFnDef = program.functionsExported["roundTripMap"];
    expect(mapFnDef).toBeDefined();

    const runnerMap = new JavaRunner(
      javaPath,
      "roundTripMap",
      createTestEnv(mapFnDef)
    );
    await runnerMap.onRunStart();

    const resMap = await runnerMap.run(
      ["alpha", 42n, new Set(["t1", "t2"]), { math: 100 }],
      5000
    );
    expect(resMap.results[0].tag).toBe("value");
    if (resMap.results[0].tag === "value") {
      expect(resMap.results[0].value).toEqual({
        key: "alpha",
        count: 42n,
        tagCount: 2,
        scores: { math: 100 },
      });
    }
    await runnerMap.onRunEnd();

    const setFnDef = program.functionsExported["echoSet"];
    const runnerSet = new JavaRunner(
      javaPath,
      "echoSet",
      createTestEnv(setFnDef)
    );
    await runnerSet.onRunStart();

    const inputSet = new Set(["x", "y"]);
    const resSet = await runnerSet.run([inputSet], 5000);
    expect(resSet.results[0].tag).toBe("value");
    if (resSet.results[0].tag === "value") {
      expect(resSet.results[0].value).toEqual(inputSet);
    }
    await runnerSet.onRunEnd();
  });

  it("handles timeouts and recovers cleanly on subsequent calls", async () => {
    const javaPath = path.join(tempDir, "TimeoutTest.java");
    fs.writeFileSync(
      javaPath,
      `public class TimeoutTest {
    public static int loopOrAdd(boolean hang, int a) {
        if (hang) {
            while (true) {}
        }
        return a + 1;
    }
}
`
    );

    const program = ProgramFactory.fromFile(javaPath, "java");
    const fnDef = program.functionsExported["loopOrAdd"];
    const env = createTestEnv(fnDef);

    const runner = new JavaRunner(javaPath, "loopOrAdd", env);
    await runner.onRunStart();

    // Call that times out
    const timeoutRes = await runner.run([true, 10], 100);
    expect(timeoutRes.results[0].tag).toBe("timeout");

    // Next call spawns a fresh host and succeeds
    const okRes = await runner.run([false, 10], 5000);
    expect(okRes.results[0].tag).toBe("value");
    if (okRes.results[0].tag === "value") {
      expect(okRes.results[0].value).toBe(11);
    }

    await runner.onRunEnd();
  });

  it("handles repeated executions where each repetition gets its own timeout", async () => {
    const javaPath = path.join(tempDir, "RepsTimeoutTest.java");
    fs.writeFileSync(
      javaPath,
      `public class RepsTimeoutTest {
    public static int slowOrFast(boolean hang, int a) {
        if (hang) {
            while (true) {}
        }
        try {
            Thread.sleep(200);
        } catch (InterruptedException e) {}
        return a + 1;
    }
}
`
    );

    const program = ProgramFactory.fromFile(javaPath, "java");
    const fnDef = program.functionsExported["slowOrFast"];
    const env = createTestEnv(fnDef);

    const runner = new JavaRunner(javaPath, "slowOrFast", env);
    await runner.onRunStart();

    // Each repetition sleeps 200ms; the 500ms timeout is per repetition, not for the 600ms batch.
    const res = await runner.run([false, 10], 500, [], undefined, 3);
    expect(res.results.length).toBe(3);
    for (const item of res.results) {
      expect(item.tag).toBe("value");
      if (item.tag === "value") {
        expect(item.value).toBe(11);
      }
    }

    await runner.onRunEnd();
  });

  it("handles target functions that print to System.out without breaking protocol", async () => {
    const javaPath = path.join(tempDir, "PrintTest.java");
    fs.writeFileSync(
      javaPath,
      `public class PrintTest {
    public static int shout(int a) {
        System.out.println("Hello from PUT shouting on System.out!");
        System.out.print("Another line without newline");
        return a * 10;
    }
}
`
    );

    const program = ProgramFactory.fromFile(javaPath, "java");
    const fnDef = program.functionsExported["shout"];
    const env = createTestEnv(fnDef);

    const runner = new JavaRunner(javaPath, "shout", env);
    await runner.onRunStart();

    const res = await runner.run([5], 5000);
    expect(res.results[0].tag).toBe("value");
    if (res.results[0].tag === "value") {
      expect(res.results[0].value).toBe(50);
    }

    await runner.onRunEnd();
  });

  it("is instantiated correctly via RunnerFactory", () => {
    const javaPath = path.join(tempDir, "Sample.java");
    fs.writeFileSync(
      javaPath,
      "public class Sample { public static int add(int a) { return a; } }"
    );

    const program = ProgramFactory.fromFile(javaPath, "java");
    const fnDef = program.functionsExported["add"];
    const env = createTestEnv(fnDef);

    const runner = RunnerFactory(env, javaPath, "add");
    expect(runner instanceof JavaRunner).toBeTrue();
  });

  it("resolves packaged class name when run() is called after host restart without onRunStart()", async () => {
    const pkgDir = path.join(tempDir, "com", "example", "gen");
    fs.mkdirSync(pkgDir, { recursive: true });
    const javaPath = path.join(pkgDir, "PackagedGen.java");
    fs.writeFileSync(
      javaPath,
      `package com.example.gen;

import java.util.function.DoubleSupplier;

public class PackagedGen {
    public static int compute(int x) {
        return x + 10;
    }

    public static Object[] computeGenerator(DoubleSupplier prng) {
        return new Object[] { (int) (prng.getAsDouble() * 10) };
    }
}
`
    );

    const program = ProgramFactory.fromFile(javaPath, "java");
    const fnDef = program.functionsExported["compute"];
    const env = createTestEnv(fnDef);

    // Compile first via a main runner, then invoke computeGenerator on a second runner without calling onRunStart()
    const mainRunner = new JavaRunner(javaPath, "compute", env);
    await mainRunner.onRunStart();
    await mainRunner.onRunEnd();

    const genRunner = new JavaRunner(javaPath, "computeGenerator", env);
    const res = await genRunner.run(
      [{ __nanofuzz_type: "prng", seed: "test-seed" }],
      5000
    );
    expect(res.results[0].tag).toBe("value");
    if (res.results[0].tag === "value") {
      expect(res.results[0].value).toBeDefined();
    }

    // Invocation with repetitions requests multiple values in a single response
    const batchRes = await genRunner.run(
      [{ __nanofuzz_type: "prng", seed: "test-seed" }],
      5000,
      [],
      {},
      4
    );
    expect(batchRes.results.length).toBe(4);
    expect(batchRes.results[0].tag).toBe("value");
    if (batchRes.results[0].tag === "value") {
      expect(batchRes.results[0].value).toBeDefined();
    }
    // Each individual result item must have its own isolated, non-empty coverageData,
    // asserting the EXACT hit count for single-execution per repetition (s['1'] === 1, not accumulating).
    expect(batchRes.results.length).toBe(4);
    const firstCov = batchRes.results[0].coverageData;
    expect(firstCov).toBeDefined();
    for (let i = 0; i < batchRes.results.length; i++) {
      const itemCov = batchRes.results[i].coverageData;
      expect(itemCov).toBeDefined();
      expect(itemCov).toEqual(firstCov);
      if (i > 0) {
        expect(itemCov).not.toBe(firstCov);
      }
      expect(isCoverageHits(itemCov)).toBeTrue();
      if (isCoverageHits(itemCov)) {
        const fileCov = Object.values(itemCov)[0];
        expect(Object.keys(fileCov).sort()).toEqual(["b", "f", "s"]);
        expect(fileCov.s["0"]).toBe(0);
        expect(fileCov.s["1"]).toBe(1);
      }
    }

    await genRunner.onRunEnd();
  });

  it("fails immediately on startup if target Java method does not exist", async () => {
    const javaPath = path.join(tempDir, "MissingMethod.java");
    fs.writeFileSync(
      javaPath,
      `public class MissingMethod {
    public static int existing(int a) {
        return a + 1;
    }
}
`
    );

    const program = ProgramFactory.fromFile(javaPath, "java");
    const fnDef = program.functionsExported["existing"];
    const env = createTestEnv(fnDef);

    const runner = new JavaRunner(javaPath, "nonExistentMethod", env);
    await expectAsync(runner.onRunStart()).toBeRejectedWithError(
      /Method 'nonExistentMethod' not found in class MissingMethod/
    );
    runner.killHost();
  });

  it("fails immediately on startup if target Java class cannot be found", async () => {
    const javaPath = path.join(tempDir, "MissingClass.java");
    fs.writeFileSync(
      javaPath,
      `public class MissingClass {
    public static int fn() {
        return 1;
    }
}
`
    );

    const program = ProgramFactory.fromFile(javaPath, "java");
    const fnDef = program.functionsExported["fn"];
    const env = createTestEnv(fnDef);

    const runner = new JavaRunner(javaPath, "fn", env);
    // Explicitly point to a non-existent class
    // @ts-expect-error test private field
    runner._fqClassName = "com.nonexistent.NoSuchClass";

    await expectAsync(runner.onRunStart()).toBeRejectedWithError(
      /com\.nonexistent\.NoSuchClass/
    );
    runner.killHost();
  });

  it("subprocess crash recovery: respawns host on subsequent run after System.exit", async () => {
    const javaPath = path.join(tempDir, "CrashRecoveryTest.java");
    fs.writeFileSync(
      javaPath,
      `public class CrashRecoveryTest {
    public static String crashOrOk(boolean shouldCrash) {
        if (shouldCrash) {
            System.exit(1);
        }
        return "recovered";
    }
}
`
    );

    const program = ProgramFactory.fromFile(javaPath, "java");
    const fnDef = program.functionsExported["crashOrOk"];
    const env = createTestEnv(fnDef);

    const runner = new JavaRunner(javaPath, "crashOrOk", env);
    await runner.onRunStart();

    // First call causes fatal System.exit
    const crashRes = await runner.run([true], 5000);
    expect(crashRes.results[0].tag).toBe("error");

    // Second call should automatically respawn host and succeed
    const okRes = await runner.run([false], 5000);
    expect(okRes.results[0].tag).toBe("value");
    if (okRes.results[0].tag === "value") {
      expect(okRes.results[0].value).toBe("recovered");
    }

    await runner.onRunEnd();
  });

  it("rejects malformed host responses and result items", async () => {
    class MockJavaHost extends JavaHost {
      private _payload: unknown;

      constructor(payload: unknown) {
        super(process.execPath, []);
        this._payload = payload;
      }

      public override get isActive(): boolean {
        return true;
      }

      public override sendMessage(_buf: string | Buffer): void {}

      public override async getResponseBuffer(): Promise<Buffer> {
        const packed = JSONN.pack(this._payload);
        return Buffer.from(packed.buffer, packed.byteOffset, packed.byteLength);
      }

      public override kill(): void {}
    }

    class TestableJavaRunner extends JavaRunner {
      public setMockHost(host: JavaHost): void {
        this._host = host;
      }
    }

    const runner = new TestableJavaRunner("Dummy.java", "compute");

    // Structurally valid response with the wrong result count is rejected
    const mockHost1 = new MockJavaHost({ seq: 0, runTime: 0, results: [] });
    runner.setMockHost(mockHost1);
    const resEmpty = await runner.run([1], 2000);
    expect(resEmpty.results.length).toBe(1);
    expect(resEmpty.results[0].tag).toBe("error");
    if (resEmpty.results[0].tag === "error") {
      expect(resEmpty.results[0].message).toContain(
        'Runner "compute" returned 0 results, expected 1'
      );
    }

    // The response must include a sequence number.
    const mockHost2 = new MockJavaHost({
      runTime: 0,
      results: [{ tag: "value", value: 1 }],
    });
    runner.setMockHost(mockHost2);
    const resMissingSeq = await runner.run([1], 2000);
    expect(resMissingSeq.results[0].tag).toBe("error");
    if (resMissingSeq.results[0].tag === "error") {
      expect(resMissingSeq.results[0].message).toContain(
        'Runner "compute" returned an invalid host response'
      );
    }

    // The response must include a runtime.
    const mockHost3 = new MockJavaHost({
      seq: 2,
      results: [{ tag: "value", value: 1 }],
    });
    runner.setMockHost(mockHost3);
    const resMissingRunTime = await runner.run([1], 2000);
    expect(resMissingRunTime.results[0].tag).toBe("error");
    if (resMissingRunTime.results[0].tag === "error") {
      expect(resMissingRunTime.results[0].message).toContain(
        'Runner "compute" returned an invalid host response'
      );
    }

    // The response must include a results array.
    const mockHost4 = new MockJavaHost({ seq: 3, runTime: 0 });
    runner.setMockHost(mockHost4);
    const resMissingResults = await runner.run([1], 2000);
    expect(resMissingResults.results[0].tag).toBe("error");
    if (resMissingResults.results[0].tag === "error") {
      expect(resMissingResults.results[0].message).toContain(
        'Runner "compute" returned an invalid host response'
      );
    }

    // A tagged item must include the fields required by its tag.
    const mockHost5 = new MockJavaHost({
      seq: 4,
      runTime: 0,
      results: [{ tag: "value" }],
    });
    runner.setMockHost(mockHost5);
    const resMissingValue = await runner.run([1], 2000);
    expect(resMissingValue.results[0].tag).toBe("error");
    if (resMissingValue.results[0].tag === "error") {
      expect(resMissingValue.results[0].message).toContain(
        'Runner "compute" returned an invalid host response'
      );
    }

    // A structurally valid response with mismatched repetitions is rejected.
    const mockHost6 = new MockJavaHost({
      seq: 5,
      runTime: 0,
      results: [
        { tag: "value", value: 1 },
        { tag: "value", value: 2 },
      ],
    });
    runner.setMockHost(mockHost6);
    const resMismatched = await runner.run([1], 2000, [], {}, 4);
    expect(resMismatched.results.length).toBe(1);
    expect(resMismatched.results[0].tag).toBe("error");
    if (resMismatched.results[0].tag === "error") {
      expect(resMismatched.results[0].message).toContain(
        'Runner "compute" returned 2 results, expected 4'
      );
    }

    const mockHost7 = new MockJavaHost({
      seq: -2,
      runTime: 0,
      results: [{ tag: "value", value: 1 }],
    });
    runner.setMockHost(mockHost7);
    const resNegativeSeq = await runner.run([1], 2000);
    expect(resNegativeSeq.results[0].tag).toBe("error");
    if (resNegativeSeq.results[0].tag === "error") {
      expect(resNegativeSeq.results[0].message).toBe(
        "Internal error: RunnerResult seq# does not match RunnerInput"
      );
    }

    const mockHost8 = new MockJavaHost({
      seq: -1,
      runTime: 0,
      results: [{ tag: "value", value: 1 }],
    });
    runner.setMockHost(mockHost8);
    const resSentinelSeq = await runner.run([1], 2000);
    expect(resSentinelSeq).toEqual({
      results: [{ tag: "value", value: 1 }],
      seq: -1,
      runTime: 0,
    });
  });
});

// ============================================================================
// Helper Functions
// ============================================================================

function createTestEnv(
  fnDef: FunctionDef,
  validators: FuzzEnv["validators"] = []
): FuzzEnv {
  return {
    function: fnDef,
    options: {
      argDefaults: ArgDef.getDefaultOptions(),
      maxTests: 100,
      maxDupeInputs: 50,
      maxFailures: 0,
      fnTimeout: 100,
      suiteTimeout: 0,
      useImplicit: true,
      useHuman: false,
      useProperty: validators.length > 0,
      useTransformer: false,
      measures: {
        CoverageMeasure: { enabled: true, weight: 1 },
        FailedTestMeasure: { enabled: true, weight: 1 },
      },
      generators: {
        RandomInputGenerator: { enabled: true },
        MutationInputGenerator: { enabled: false },
        AiInputGenerator: { enabled: false },
        UserInputGenerator: { enabled: false },
      },
    },
    executionOptions: getDefaultFuzzExecutionOptions(),
    validators,
    transformers: [],
    userGenerators: [],
  };
} // fn: createTestEnv
