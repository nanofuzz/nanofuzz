# @nanofuzz/cli

Structure-aware property-based Fuzzing for **TypeScript**, **Python**, **Rust**, **Java**, **OCaml**, **Go**, and **Virgil** directly from your terminal!

NaNofuzz tests functions (exported and unexported, synchronous and asynchronous) by combining coverage-guided mutation, grammar-based input generation, property validators, input transformers, and automated input shrinking to find edge cases, crashes, and minimal counterexamples.

---

## Quick Start

You can run NaNofuzz immediately with **zero installation** via `npx`:

```bash
# Test a TypeScript function
npx @nanofuzz/cli src/math.ts::add

# Test a Python function
npx @nanofuzz/cli app/calculator.py::divide

# Test a Rust function
npx @nanofuzz/cli src/lib.rs::parse_token

# Test a Java method
npx @nanofuzz/cli src/main/java/com/example/MathUtil.java::add

# Test a Go function
npx @nanofuzz/cli math.go::Add

# Test a Virgil function
npx @nanofuzz/cli src/math.v3::add
```

### Install as a Dev Dependency

Add NaNofuzz to your project for faster local runs and CI integration:

```bash
# npm
npm install -D @nanofuzz/cli

# yarn
yarn add -D @nanofuzz/cli

# pnpm
pnpm add -D @nanofuzz/cli
```

Once installed, use `npx nanofuzz` or add it to your `package.json` scripts:

```json
{
  "scripts": {
    "fuzz": "nanofuzz src/index.ts::parsePayload"
  }
}
```

### Global Installation

To install `nanofuzz` as a system-wide command:

```bash
npm install -g @nanofuzz/cli
nanofuzz src/math.ts::add
```

---

## Usage

```bash
nanofuzz [options] <filename>::<function>
```

### Examples

```bash
# Display help and all available options
nanofuzz --help

# Run up to 5,000 tests and stop on the first failing input (default)
nanofuzz src/parser.ts::parseExpr --max-tests 5000

# Continue fuzzing to collect up to 5 distinct counterexamples
nanofuzz src/parser.ts::parseExpr --max-failures 5

# Set per-test execution timeout to 500ms and total suite timeout to 10s
nanofuzz src/network.ts::fetchRecord --fn-timeout 500 --max-runtime 10000

# Run deterministic fuzzing with a fixed seed
nanofuzz src/math.ts::divide --seed my-seed-42

# Save structured counterexamples and coverage metrics to JSON5
nanofuzz src/math.ts::divide --output-file results.json5

# Test a specific unexported function
nanofuzz src/internal.ts::_helperFn

# Run Rust fuzzing with BorrowSanitizer enabled to detect aliasing violations
nanofuzz src/lib.rs::my_unsafe_fn --rust-sanitizer borrow
```

---

## Command Line Options

### General Options

| Option                  | Description                                     |
| :---------------------- | :---------------------------------------------- |
| `-h, --help`            | Display help and available command-line options |
| `-V, --version`         | Output the version number                       |
| `--debug [scope]`       | Enable debug logging (`*`, `runners`, `ai`)     |
| `--clear-compile-cache` | Clear compile cache before run                  |

### Core Fuzzing Parameters

| Option                        |   Default    | Description                                                                |
| :---------------------------- | :----------: | :------------------------------------------------------------------------- |
| `<filename>::<function>`      | _(required)_ | Target module and function                                                 |
| `--max-failures <n>`          |     `1`      | Max failing inputs to find before stopping (`0` = no limit)                |
| `--max-tests <n>`             |    `1000`    | Maximum number of tests to execute (`0` = no limit)                        |
| `--max-runtime <ms>`          |    `3000`    | Maximum suite runtime in ms (`0` = no limit)                               |
| `--max-dupe-inputs <n>`       |    `1000`    | Maximum consecutive duplicate input streak                                 |
| `--fn-timeout <ms>`           |    `500`     | Maximum execution time in ms allowed per single test run                   |
| `--host-startup-timeout <ms>` |   `20000`    | Runner startup timeout (ms)                                                |
| `--seed <string>`             |              | PRNG seed for deterministic test generation                                |
| `--no-shrink`                 |              | Disable input shrinking (minimization) on failure                          |
| `--max-shrink-time <ms>`      |    `2000`    | Maximum time for shrinking failing inputs (ms) (`0` = no limit)            |
| `--output-file <file>`        |              | Output file path for structured results (`.json5` or `.mpk`)               |
| `--output-results <mode>`     |  `failures`  | Results to return in output file: `all`, `interesting`, `failures`, `none` |
| `--config-file <file>`        |              | Path to companion `.json5` configuration file                              |
| `--no-config-file`            |              | Ignore companion `.nano.json5` file on disk                                |
| `--no-progress-bar`           |              | Disable progress bar                                                       |

### Concurrency and Engine

| Option                        | Default | Description                                                           |
| :---------------------------- | :-----: | :-------------------------------------------------------------------- |
| `--engine <v1\|v2\|v3\|auto>` | `auto`  | Fuzzer engine (`auto`, `v1` classic, `v2` refactored, `v3` pipelined) |
| `--workers <n\|auto>`         | `auto`  | Number of concurrent worker execution processes                       |
| `--max-runner-memory <MB>`    | `8192`  | Memory limit in MB for worker runner hosts                            |

### Oracles & Coverage

| Option                     |     Default      | Description                                                                 |
| :------------------------- | :--------------: | :-------------------------------------------------------------------------- |
| `--no-transformer`         |                  | Disable companion input transformers (`<fn>Transformer`)                    |
| `--no-heuristic-oracle`    |                  | Disable built-in heuristic assertions (NaN, null pointer, unhandled errors) |
| `--no-property-oracle`     |                  | Disable user property validators (`<fn>Validator`)                          |
| `--no-example-oracle`      |                  | Disable example oracle                                                      |
| `--no-coverage-measure`    |                  | Disable code coverage tracking                                              |
| `--coverage-scope <scope>` | `project static` | Coverage tracking scope (`project`, `directimports`, `static`)              |
| `--no-failed-test-measure` |                  | Disable test failure measure                                                |

### Language & Sanitizer Options

| Option                                     | Default | Description                                                                                                |
| :----------------------------------------- | :-----: | :--------------------------------------------------------------------------------------------------------- |
| `--rust-sanitizer <none\|borrow\|address>` | `none`  | Enable runtime sanitizers for Rust fuzz targets (`none`, `borrow` for BorrowSanitizer, `address` for ASan) |

### Input Generators & Schedulers

| Option                          | Default | Description                                                                                                 |
| :------------------------------ | :-----: | :---------------------------------------------------------------------------------------------------------- |
| `--no-random-input-generator`   |         | Disable pseudo-random input generator                                                                       |
| `--no-mutation-input-generator` |         | Disable coverage-guided mutation generator                                                                  |
| `--no-user-input-generator`     |         | Disable custom generator function (`<fn>Generator`)                                                         |
| `--no-seed-input-generator`     |         | Disable seed input generator (saved tests)                                                                  |
| `--no-ai-input-generator`       |         | Disable AI input generator                                                                                  |
| `--model-provider <string>`     |         | AI provider (e.g. `openai`, `copilot`)                                                                      |
| `--model-name <string>`         |         | AI model name                                                                                               |
| `--model-key <string>`          |         | AI model API key                                                                                            |
| `--model-endpoint <url>`        |         | AI model endpoint base URL                                                                                  |
| `--model-timeout <ms>`          |         | AI model request timeout in ms                                                                              |
| `--ai-policy <policy>`          | `eager` | AI input policy: `eager`, `seed`                                                                            |
| `--ai-cache-mode <mode>`        |         | AI cache mode: `record`, `replay-*`, `passthrough`                                                          |
| `--ai-cache-file <path>`        |         | AI cache file                                                                                               |
| `--ai-cache-delay <spec>`       |         | Alter AI replay latency (e.g. `'500ms'`, `'0.5x ~20% [50..500ms]'`)                                         |
| `--no-ai-input-backfeed`        |         | Don't send prior inputs to AI input generator                                                               |
| `--no-ai-coverage-guidance`     |         | Don't send uncovered code data to AI model                                                                  |
| `--cig-scheduler <algo>`        |  `mab`  | Generator scheduler algorithm (`mab`, `ucb1`, `thompson`, `ewma`, `mopt`, `moast`, `random`, `round-robin`) |
| `--cig-stats-checkpoints`       |         | Track generator selection statistics                                                                        |

### MCP Server Subcommand

Start the NaNofuzz Model Context Protocol (MCP) server:

```bash
nanofuzz mcp [options]
```

| Option                      | Default | Description                                                      |
| :-------------------------- | :-----: | :--------------------------------------------------------------- |
| `-w, --workspace <path>`    |         | Root workspace directory for file resolution                     |
| `--transport <stdio\|sse>`  | `stdio` | MCP transport protocol (`stdio`, `sse`)                          |
| `--port <integer>`          | `3000`  | Port for SSE transport                                           |
| `--model-provider <string>` |         | AI provider (e.g. `anthropic`, `openai`, `gemini`, `openrouter`) |
| `--model-name <string>`     |         | AI model name                                                    |
| `--model-key <string>`      |         | AI model API key                                                 |
| `--model-endpoint <url>`    |         | AI model endpoint base URL                                       |
| `--model-timeout <ms>`      |         | AI model request timeout in ms                                   |
| `--workers <n\|auto>`       | `auto`  | Number of worker processes                                       |
| `--no-config-file`          |         | Ignore companion `.nano.json5` config                            |
| `--debug [scope]`           |         | Enable debug logging (`*`, `runners`, `ai`)                      |
| `--log-file <path>`         |         | Redirect debug logs to a file                                    |
| `--clear-compile-cache`     |         | Clear compiler cache before run                                  |

---

## Exit Codes

NaNofuzz uses pytest-compatible exit codes suitable for CI/CD gates and pre-commit hooks:

- **`0`**: Fuzzing ran and all executed tests passed.
- **`1`**: Fuzzing found at least one failure, crash, exception, or oracle counterexample.
- **`2`**: User interrupted or cancelled testing (e.g. `Ctrl+C` / `SIGINT`).
- **`3`**: Internal error (or 0 tests could be executed, e.g. all inputs were skipped).
- **`4`**: Command line usage or argument parsing error.

---

## Companion Functions

NaNofuzz automatically detects companion functions defined alongside your target function:

### 1. Preconditions via Input Transformers

To filter invalid inputs or express function preconditions, define an input transformer `<fn>Transformer`. Use `assume(...)` from `@nanofuzz/runtime` (or `UnsatisfiedAssumption` in Python, `assume!` in Rust, or `Assume.that(...)` in Java):

```typescript
import { assume } from "@nanofuzz/runtime";

export function sqrt(x: number): number {
  return Math.sqrt(x);
}

// Automatically detected and paired with sqrt():
export function sqrtTransformer(x: number): number {
  assume(x >= 0, "x must be non-negative");
  return x;
}
```

```java
import com.nanofuzz.runtime.Assume;

public class MathUtil {
    public static double sqrt(double x) {
        return Math.sqrt(x);
    }

    // Automatically detected and paired with sqrt():
    public static Object[] sqrtTransformer(double x) {
        Assume.that(x >= 0, "x must be non-negative");
        return new Object[] { x };
    }
}
```

### 2. Correctness via Property Validators

To test arbitrary invariants and behaviors across generated inputs, define `<fn>Validator`. Property validators receive a `FuzzTestResult` containing the test inputs (`in`), output (`out`), execution status (`exception`, `timeout`), and structured `exceptionDetails` (name, message, stack, cause) when an exception or panic occurs.

#### Return Styles and Assertions

Property validators support multiple validation styles across languages:

1. **Assertions**: Use native or runtime assertion helpers (`assert` in Python/TypeScript, `runtime.Assert()` in Go, `assert!` in Rust, JUnit/Java `assert`). If an assertion fails, the validator automatically records a `"fail"` judgment with the assertion error message.
2. **Verdict Returns**: Return `"pass"`, `"fail"`, or `"unknown"` (or language enums like `ValidatorResult.PASS` / `ValidatorResult.FAIL`; Virgil uses `ValidatorResult.Pass`, `ValidatorResult.Fail`, or `ValidatorResult.Unknown`).
3. **Validating Expected Exceptions**: Inspect `r.exception` and `r.exceptionDetails` to verify that invalid inputs correctly throw expected error types and messages.

#### Language Examples

#### TypeScript

<!-- prettier-ignore -->
```typescript
import { FuzzTestResult, assert } from "@nanofuzz/runtime";

export function sortNumbers(nums: number[]): number[] {
  if (!nums) throw new TypeError("nums array is required");
  return [...nums].sort((a, b) => a - b);
}

export function sortNumbersValidator(r: FuzzTestResult): "pass" | "fail" | "unknown" {
  const [input] = r.in;

  if (r.exception) {
    assert(!input || !Array.isArray(input), "Unexpected exception on valid input");
    return "pass";
  }

  const output = r.out;
  assert(output.length === input.length, "Output length must match input");
  for (let i = 1; i < output.length; i++) {
    assert(
      output[i] >= output[i - 1],
      `Elements not sorted: ${output[i - 1]} > ${output[i]}`
    );
  }

  return "pass";
}
```

#### Python

<!-- prettier-ignore -->
```python
from nanofuzz_runtime import FuzzTestResult
from typing import Literal

def divide(a: int, b: int) -> float:
    if b == 0:
        raise ZeroDivisionError("division by zero")
    return a / b

def divide_validator(r: FuzzTestResult) -> Literal["pass", "fail", "unknown"]:
    a, b = r['in'][0], r['in'][1]

    if r['exception']:
        assert b == 0, "Exception raised with non-zero divisor"
        return "pass"

    out = r['out']
    assert out * b == a, f"Inverse multiplication failed: {out} * {b} != {a}"

    return "pass"
```

#### Java

<!-- prettier-ignore -->
```java
import com.nanofuzz.runtime.Assert;
import com.nanofuzz.runtime.FuzzTestResult;
import com.nanofuzz.runtime.ValidatorResult;

public class MathUtil {
    public static int divide(int a, int b) {
        if (b == 0) throw new IllegalArgumentException("b cannot be zero");
        return a / b;
    }

    // Runs automatically on every test execution
    public static ValidatorResult divideValidator(FuzzTestResult r) {
        int b = r.getIn(1);

        if (r.isException()) {
            Assert.that(b == 0, "Exception thrown when divisor was non-zero");
            Assert.that("java.lang.IllegalArgumentException".equals(r.getExceptionDetails().getName()), "Expected IllegalArgumentException");
            return ValidatorResult.PASS;
        }

        int a = r.getIn(0);
        int out = r.getOut();
        Assert.that(out * b <= a, "Multiplication check failed");
        return ValidatorResult.PASS;
    }
}
```

#### Go

<!-- prettier-ignore -->
```go
package mathutil

import "github.com/nanofuzz/runtime"

func Divide(a, b int) int {
	if b == 0 {
		panic("divide by zero")
	}
	return a / b
}

func DivideValidator(r runtime.FuzzTestResult) runtime.ValidatorResult {
	b := r.In[1].(int)

	if r.Exception {
		runtime.Assert(b == 0, "expected panic only when divisor is zero")
		runtime.Assert(r.ExceptionDetails.Name == "Panic", "unexpected panic name")
		return runtime.Pass
	}

	a := r.In[0].(int)
	out := r.Out.(int)
	runtime.Assert(out*b <= a, "division invariant violated")
	return runtime.Pass
}
```

#### Rust

<!-- prettier-ignore -->
```rust
use nanofuzz_runtime::{FuzzTestResult, ValidatorResult, assert};

pub fn divide(a: i32, b: i32) -> i32 {
    if b == 0 {
        panic!("divisor cannot be zero");
    }
    a / b
}

pub fn divide_validator(r: &FuzzTestResult) -> ValidatorResult {
    let b: i32 = r.get_in(1).unwrap();

    if r.is_exception() {
        assert!(b == 0, "panic occurred with non-zero divisor");
        return ValidatorResult::Pass;
    }

    let a: i32 = r.get_in(0).unwrap();
    let out: i32 = r.get_out().unwrap();
    assert!(out * b <= a, "quotient invariant failed");
    ValidatorResult::Pass
}
```

#### OCaml

<!-- prettier-ignore -->
```ocaml
open Nanofuzz_runtime

let divide a b =
  if b = 0 then failwith "divisor cannot be zero"
  else a / b

let divide_validator (r : fuzz_test_result) : validator_result =
  let b : int = Nanofuzz_runtime.get_in 1 r in
  if r.exception_thrown then begin
    assert (b = 0);
    Nanofuzz_runtime.Pass
  end else begin
    let a : int = Nanofuzz_runtime.get_in 0 r in
    let out : int = Nanofuzz_runtime.get_out r in
    assert (out * b <= a);
    Nanofuzz_runtime.Pass
  end
```

#### Virgil

<!-- prettier-ignore -->
```virgil
def sortNumbersValidator(r: FuzzTestResult) -> bool {
    var outStr: string = r.get_out_string();
    return outStr != null;
}
```

### 3. Custom Input Generators

To supply domain-specific distributions or structured grammars, define `<fn>Generator`:

```typescript
export function parseExpression(expr: string): number { ... }

export function parseExpressionGenerator(prng: () => number): string {
  // Return generated strings conforming to your domain grammar
}
```

```java
import java.util.function.DoubleSupplier;

public class MathUtil {
    public static int classify(int val) { ... }

    // Generates inputs using seeded pseudo-random supplier:
    public static Object[] classifyGenerator(DoubleSupplier prng) {
        int val = (int)(prng.getAsDouble() * 100);
        return new Object[] { val };
    }
}
```

---

## Configuration & Option Precedence

NaNofuzz resolves execution options in the following priority order:

1. **CLI flags** (e.g. `--max-tests 50`, `--max-failures 2`) — explicit terminal arguments always take highest precedence.
2. **Companion config file (`.nano.json5`)** — options explicitly saved in the function's companion file on disk.
3. **In-source annotations** — language-native attributes (e.g. Python `@settings(max_examples=..., deadline=...)`).
4. **CLI defaults** — standard defaults (`--max-failures 1`, `--max-tests 1000`, `--fn-timeout 500`, `--max-runtime 3000`).

---

## License

MIT
