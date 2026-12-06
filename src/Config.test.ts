import * as Config from "./Config";
import { languages } from "./ui/FuzzPanelController";

describe("Config", () => {
  afterEach(() => {
    Config.clearOverrides();
  });

  it("reads default configuration from package.json", () => {
    expect(Config.get("nanofuzz.rust.cargoPath", "fallback")).toBe("cargo");
    expect(Config.get("nanofuzz.rust.sanitizer", "fallback")).toBe("none");
    expect(Config.get("nanofuzz.oxcaml.dunePath", "fallback")).toBe("dune");
    expect(Config.get("nanofuzz.oxcaml.ocamloptPath", "fallback")).toBe(
      "ocamlopt"
    );
    expect(Config.get("nanofuzz.java.javacPath", "fallback")).toBe("javac");
    expect(Config.get("nanofuzz.java.javaPath", "fallback")).toBe("java");
    expect(Config.get("nanofuzz.go.goPath", "fallback")).toBe("go");
    expect(Config.get("nanofuzz.virgil.v3cPath", "fallback")).toBe("v3c");
  });

  it("respects overrides", () => {
    Config.override("nanofuzz.rust.cargoPath", "/custom/path/to/cargo");
    expect(Config.get("nanofuzz.rust.cargoPath", "cargo")).toBe(
      "/custom/path/to/cargo"
    );
    Config.override("nanofuzz.oxcaml.dunePath", "/custom/path/to/dune");
    expect(Config.get("nanofuzz.oxcaml.dunePath", "dune")).toBe(
      "/custom/path/to/dune"
    );
    Config.override("nanofuzz.java.javacPath", "/custom/path/to/javac");
    expect(Config.get("nanofuzz.java.javacPath", "javac")).toBe(
      "/custom/path/to/javac"
    );
    Config.override("nanofuzz.go.goPath", "/custom/path/to/go");
    expect(Config.get("nanofuzz.go.goPath", "go")).toBe("/custom/path/to/go");
    Config.override("nanofuzz.virgil.v3cPath", "/custom/path/to/v3c");
    expect(Config.get("nanofuzz.virgil.v3cPath", "v3c")).toBe(
      "/custom/path/to/v3c"
    );
  });

  it("registers rust and oxcaml in supported languages for FuzzPanelController", () => {
    expect(languages).toContain("rust");
    expect(languages).toContain("typescript");
    expect(languages).toContain("python");
    expect(languages).toContain("oxcaml");
    expect(languages).toContain("java");
    expect(languages).toContain("go");
    expect(languages).toContain("virgil");
  });
});
