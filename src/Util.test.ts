import {
  encodeEscapeSequences,
  decodeEscapeSequences,
  removeTickFromOrigin,
  deepFreeze,
  isRecord,
  hexToBytes,
} from "./Util";
import { getDisplayPath } from "./fuzzer/Util";
import { FuzzValueOrigin } from "./fuzzer/Types";

describe("src/Util escape sequence encoder/decoder", () => {
  it("encodes control characters and backslashes to printable escape sequences", () => {
    expect(encodeEscapeSequences("abc\n\r\t\0\\def")).toEqual(
      "abc\\n\\r\\t\\0\\\\def"
    );
  });

  it("decodes printable escape sequences back to control characters and backslashes", () => {
    expect(decodeEscapeSequences("abc\\n\\r\\t\\0\\\\def")).toEqual(
      "abc\n\r\t\0\\def"
    );
  });

  it("decodes hex and unicode escape sequences like \\u{1F600}, \\u0041, \\x41", () => {
    expect(decodeEscapeSequences("\\u{1F600}\\u0041\\x42")).toEqual("😀AB");
  });

  it("handles round-trip encoding and decoding", () => {
    const original = "abcdefghijklmnop \n\t\r\0\\";
    const encoded = encodeEscapeSequences(original);
    expect(encoded).toEqual("abcdefghijklmnop \\n\\t\\r\\0\\\\");
    const decoded = decodeEscapeSequences(encoded);
    expect(decoded).toEqual(original);
  });

  it("removes tick from MutationInputGenerator origin (unfrozen and frozen)", () => {
    const mutableOrigin: FuzzValueOrigin = {
      type: "generator",
      generator: "MutationInputGenerator",
      tick: 42,
      steps: { taken: 1, max: 5, mode: "mutate", mutators: ["foo"] },
    };
    const res1 = removeTickFromOrigin(mutableOrigin);
    expect("tick" in res1).toBeFalse();

    const frozenOrigin: FuzzValueOrigin = deepFreeze({
      type: "generator",
      generator: "MutationInputGenerator",
      tick: 42,
      steps: { taken: 1, max: 5, mode: "mutate", mutators: ["foo"] },
    });
    const res2 = removeTickFromOrigin(frozenOrigin);
    expect("tick" in res2).toBeFalse();
  });

  it("isRecord correctly identifies plain object records and rejects non-records", () => {
    expect(isRecord({})).toBeTrue();
    expect(isRecord({ a: 1, b: "two" })).toBeTrue();
    expect(isRecord(Object.create(null))).toBeTrue();

    expect(isRecord(null)).toBeFalse();
    expect(isRecord(undefined)).toBeFalse();
    expect(isRecord([])).toBeFalse();
    expect(isRecord([1, 2, 3])).toBeFalse();
    expect(isRecord("string")).toBeFalse();
    expect(isRecord(123)).toBeFalse();
    expect(isRecord(true)).toBeFalse();
  });
});

describe("src/Util hexToBytes", () => {
  it("matches Buffer hex decoding with and without global Buffer", () => {
    const cases = [
      { input: "C4A1", expected: [0xc4, 0xa1] },
      { input: "C4a", expected: [0xc4] },
      { input: "C4xA1", expected: [0xc4] },
      { input: "xC4", expected: [] },
      { input: "C4A1xz", expected: [0xc4, 0xa1] },
      { input: "", expected: [] },
    ];
    const bufferResults = cases.map(({ input }) =>
      Array.from(hexToBytes(input))
    );
    const bufferDescriptor = Object.getOwnPropertyDescriptor(
      globalThis,
      "Buffer"
    );
    if (!bufferDescriptor) {
      throw new Error("Expected global Buffer in the Node.js test environment");
    }

    let nonBufferResults: number[][];
    try {
      Object.defineProperty(globalThis, "Buffer", {
        configurable: true,
        value: undefined,
      });
      if (typeof globalThis.Buffer !== "undefined") {
        throw new Error("Expected global Buffer to be unavailable");
      }
      nonBufferResults = cases.map(({ input }) =>
        Array.from(hexToBytes(input))
      );
    } finally {
      Object.defineProperty(globalThis, "Buffer", bufferDescriptor);
    }

    const expectedResults = cases.map(({ expected }) => expected);
    expect(bufferResults).toEqual(expectedResults);
    expect(nonBufferResults).toEqual(expectedResults);
  });
});

describe("src/Util getDisplayPath", () => {
  it("normalizes absolute paths under process.cwd() to relative paths with forward slashes", () => {
    const cwd = process.cwd();
    const filePath = `${cwd}/src/math.ts`;
    expect(getDisplayPath(filePath)).toBe("src/math.ts");
  });

  it("normalizes Windows backslashes to forward slashes", () => {
    const cwd = process.cwd().replace(/\\/g, "/");
    const winPath = `${cwd}\\src\\utils\\helper.ts`;
    expect(getDisplayPath(winPath)).toBe("src/utils/helper.ts");
  });

  it("preserves already relative paths", () => {
    expect(getDisplayPath("src/index.ts")).toBe("src/index.ts");
  });
});
