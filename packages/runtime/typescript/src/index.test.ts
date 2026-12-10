import { assume, UnsatisfiedAssumption, version } from "./index";

describe("@nanofuzz/runtime: assume and UnsatisfiedAssumption", () => {
  it("exports valid version", () => {
    expect(typeof version).toEqual("string");
  });

  it("assume returns true when condition is truthy", () => {
    expect(assume(true)).toBeTrue();
    expect(assume(1, "should pass")).toBeTrue();
    expect(assume("non-empty string")).toBeTrue();
  });

  it("assume throws UnsatisfiedAssumption with default message when condition is falsy", () => {
    expect(() => assume(false)).toThrowError(
      UnsatisfiedAssumption,
      "Unsatisfied assumption"
    );
  });

  it("assume throws UnsatisfiedAssumption with custom message when condition is falsy", () => {
    expect(() => assume(false, "n cannot be negative")).toThrowError(
      UnsatisfiedAssumption,
      "n cannot be negative"
    );
  });

  it("discriminates FuzzTestResult on exception boolean", () => {
    const successResult = {
      in: [1, 2],
      out: 3,
      exception: false as const,
      timeout: false,
    };
    expect(successResult.exception).toBeFalse();

    const exceptionResult = {
      in: [-1],
      out: undefined,
      exception: true as const,
      timeout: false,
      exceptionDetails: {
        name: "IllegalArgumentException",
        message: "Must be positive",
        cause: {
          name: "UnderlyingError",
          message: "Root cause",
        },
      },
    };
    expect(exceptionResult.exception).toBeTrue();
    expect(exceptionResult.exceptionDetails.name).toBe(
      "IllegalArgumentException"
    );
    expect(exceptionResult.exceptionDetails.cause?.name).toBe(
      "UnderlyingError"
    );
  });
});
