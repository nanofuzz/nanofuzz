#!/usr/bin/env node
import * as fs from "node:fs";
import * as os from "node:os";
import * as esbuild from "esbuild";
import copyfiles from "copyfiles";
import * as rimraf from "rimraf";
import * as ChildProcess from "node:child_process";
import path from "node:path";
import pkg from "./package.json" with { type: "json" };

// NaNofuzz version
const version = JSON.stringify(pkg.version);

// Validate required build toolchains upfront
const noToolchainCheck =
  process.argv.includes("--no-toolchain-check") ||
  process.env.NANOFUZZ_NO_TOOLCHAIN_CHECK === "1";

const toolchainReport = validateBuildToolchains(noToolchainCheck);
const {
  cargoBin,
  rustcBin,
  duneBin,
  mvnBin,
  goBin,
  virgilBin,
  pythonInterpreter,
} = toolchainReport;

// Clear the build folder
fs.rmSync("./build", { recursive: true, force: true });

// Copy static assets synchronously
fs.mkdirSync("./build/ui", { recursive: true });
fs.copyFileSync("./src/ui/FuzzPanelView.css", "./build/ui/FuzzPanelView.css");
console.log("copied css assets");
fs.copyFileSync("./src/ui/icon.svg", "./build/ui/icon.svg");
console.log("copied svg assets");

// Copy Python assets
copyfiles(
  ["./src/fuzzer/runners/python/PythonRunnerHost.py", "./build/extension"],
  true,
  () => console.log("copied .py runner")
);
copyfiles(
  ["./src/fuzzer/oracles/ImplicitOracle.py", "./build/extension"],
  true,
  () => console.log("copied .py oracle")
);

// Copy Rust assets
copyfiles(
  ["./src/fuzzer/runners/rust/RustRunnerHost.template.rs", "./build/extension"],
  true,
  () => console.log("copied .rs runner template")
);

// Copy OCaml assets
copyfiles(
  [
    "./src/fuzzer/runners/oxcaml/OxcamlRunnerHost.template.ml",
    "./build/extension",
  ],
  true,
  () => console.log("copied .ml runner template")
);

// Copy Go assets
copyfiles(
  ["./src/fuzzer/runners/go/GoRunnerHost.template.go", "./build/extension"],
  true,
  () => console.log("copied .go runner template")
);

// Copy Virgil assets
copyfiles(
  [
    "./src/fuzzer/runners/virgil/VirgilRunnerHost.template.v3",
    "./build/extension",
  ],
  true,
  () => console.log("copied .v3 runner template")
);

// Copy Python runtime package (nanofuzz_runtime)
const pyRuntimeSrc = path.resolve(
  "./packages/runtime/python/src/nanofuzz_runtime"
);
if (fs.existsSync(pyRuntimeSrc)) {
  const destPyRuntime = path.resolve("./build/extension/nanofuzz_runtime");
  fs.mkdirSync(destPyRuntime, { recursive: true });
  fs.cpSync(pyRuntimeSrc, destPyRuntime, { recursive: true });
  console.log("copied runtime (python)");
}

// Build and copy TypeScript runtime package (@nanofuzz/runtime)
const tsRuntimeDir = path.resolve("./packages/runtime/typescript");
if (fs.existsSync(tsRuntimeDir)) {
  if (!fs.existsSync(path.join(tsRuntimeDir, "build", "cjs"))) {
    ChildProcess.execSync("yarn build", {
      cwd: tsRuntimeDir,
      stdio: "inherit",
    });
  }
  const destTsRuntime = path.resolve(
    "./build/extension/node_modules/@nanofuzz/runtime"
  );
  fs.mkdirSync(path.dirname(destTsRuntime), { recursive: true });
  fs.cpSync(tsRuntimeDir, destTsRuntime, {
    recursive: true,
    filter: (src) => !src.includes(`${path.sep}node_modules`),
  });
  console.log("copied runtime (typescript)");
}

// Build and copy Rust runtime crate (nanofuzz-runtime)
const rustRuntimeDir = path.resolve("./packages/runtime/rust");
if (fs.existsSync(rustRuntimeDir)) {
  const rustTargetDir = path.join(rustRuntimeDir, "target");
  const rustTargetDeps = path.join(rustTargetDir, "debug", "deps");

  ChildProcess.execFileSync(
    cargoBin,
    ["build", "--target-dir", rustTargetDir],
    {
      cwd: rustRuntimeDir,
      env: {
        ...process.env,
        __CARGO_TEMPORARY_BUILD_DIR_NEW_LAYOUT_OPT_OUT: "1",
      },
      stdio: "inherit",
    }
  );

  const res = ChildProcess.spawnSync(rustcBin, ["--version"], {
    encoding: "utf8",
    stdio: "pipe",
  });
  if (res.status !== 0 || !res.stdout) {
    throw new Error(
      `Failed to determine rustc version from ${rustcBin}: ${res.stderr || "unknown error"}`
    );
  }
  fs.mkdirSync(rustTargetDir, { recursive: true });
  fs.writeFileSync(
    path.join(rustTargetDir, ".nanofuzz_rustc_stamp"),
    res.stdout.trim(),
    "utf8"
  );

  const destRustRuntime = path.resolve("./build/extension/nanofuzz-runtime");
  fs.mkdirSync(destRustRuntime, { recursive: true });
  fs.cpSync(rustRuntimeDir, destRustRuntime, {
    recursive: true,
    filter: (src) => !src.includes(`${path.sep}target`),
  });

  const canonicalRustRuntime = path.resolve("./build/runtime/rust");
  fs.mkdirSync(canonicalRustRuntime, { recursive: true });
  fs.cpSync(rustRuntimeDir, canonicalRustRuntime, {
    recursive: true,
    filter: (src) => !src.includes(`${path.sep}target`),
  });

  if (fs.existsSync(rustTargetDeps)) {
    const destDeps = path.join(destRustRuntime, "target", "debug", "deps");
    fs.mkdirSync(destDeps, { recursive: true });
    for (const f of fs.readdirSync(rustTargetDeps)) {
      if (
        f.endsWith(".rlib") ||
        f.endsWith(".rmeta") ||
        f.endsWith(".d") ||
        f.endsWith(".so") ||
        f.endsWith(".dylib") ||
        f.endsWith(".dll")
      ) {
        fs.copyFileSync(path.join(rustTargetDeps, f), path.join(destDeps, f));
      }
    }
    const stampFile = path.join(rustTargetDir, ".nanofuzz_rustc_stamp");
    if (fs.existsSync(stampFile)) {
      fs.copyFileSync(
        stampFile,
        path.join(destRustRuntime, "target", ".nanofuzz_rustc_stamp")
      );
    }
  }
  console.log("copied runtime (rust)");
}

// Build and copy OCaml runtime library (nanofuzz_runtime)
const oxRuntimeDir = path.resolve("./packages/runtime/oxcaml");
if (fs.existsSync(oxRuntimeDir)) {
  const duneDir = path.dirname(duneBin);
  const pathEnvKey =
    Object.keys(process.env).find((k) => k.toLowerCase() === "path") || "PATH";
  ChildProcess.execFileSync(duneBin, ["build"], {
    cwd: oxRuntimeDir,
    env: {
      ...process.env,
      [pathEnvKey]: `${duneDir}${path.delimiter}${process.env[pathEnvKey] || ""}`,
    },
    stdio: "inherit",
  });

  const destOxRuntime = path.resolve(
    "./build/extension/nanofuzz_runtime_oxcaml"
  );
  fs.mkdirSync(destOxRuntime, { recursive: true });
  fs.cpSync(oxRuntimeDir, destOxRuntime, {
    recursive: true,
    filter: (src) => !src.includes(`${path.sep}_build`),
  });
  console.log("copied runtime (ocaml)");
}

// Build and copy Java runtime package (nanofuzz-runtime)
const javaRuntimeDir = path.resolve("./packages/runtime/java");
if (fs.existsSync(javaRuntimeDir)) {
  const javaTargetDir = path.join(javaRuntimeDir, "target");
  // Locate the versioned shaded runtime JAR
  const findJar = () => {
    if (!fs.existsSync(javaTargetDir)) return undefined;
    const files = fs.readdirSync(javaTargetDir);
    const jar = files.find(
      (f) =>
        f.startsWith("nanofuzz-runtime") &&
        f.endsWith(".jar") &&
        !f.includes("sources") &&
        !f.startsWith("original-")
    );
    return jar ? path.join(javaTargetDir, jar) : undefined;
  };

  let javaTargetJar = findJar();

  // Rebuild the JAR if pom.xml or any Java source file under src/
  // has a modification time newer than the existing compiled JAR.
  const isJarStale = (jarPath) => {
    if (!jarPath || !fs.existsSync(jarPath)) return true;
    const jarMtime = fs.statSync(jarPath).mtimeMs;
    const pomPath = path.join(javaRuntimeDir, "pom.xml");
    if (fs.existsSync(pomPath) && fs.statSync(pomPath).mtimeMs > jarMtime) {
      return true;
    }
    const srcDir = path.join(javaRuntimeDir, "src");
    if (fs.existsSync(srcDir)) {
      const checkMtime = (dir) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            if (checkMtime(full)) return true;
          } else if (fs.statSync(full).mtimeMs > jarMtime) {
            return true;
          }
        }
        return false;
      };
      return checkMtime(srcDir);
    }
    return false;
  };

  if (!javaTargetJar || isJarStale(javaTargetJar)) {
    const mvnBin = resolveMaven();
    if (mvnBin) {
      ChildProcess.execFileSync(mvnBin, ["clean", "package", "-DskipTests"], {
        cwd: javaRuntimeDir,
        stdio: "inherit",
        shell: process.platform === "win32",
      });
      javaTargetJar = findJar();
    } else {
      throw new Error(
        "Maven (mvn) not found. Java runtime JAR cannot be built (see ./CONTRIBUTING.md)"
      );
    }
  }

  if (!javaTargetJar || !fs.existsSync(javaTargetJar)) {
    throw new Error(
      `Java runtime JAR was not found in ${javaTargetDir} after build.`
    );
  }

  const destJavaRuntime = path.resolve(
    "./build/extension/nanofuzz-runtime-java"
  );
  fs.mkdirSync(destJavaRuntime, { recursive: true });
  fs.cpSync(javaRuntimeDir, destJavaRuntime, {
    recursive: true,
    filter: (src) => !src.includes(`${path.sep}target`),
  });
  fs.copyFileSync(
    javaTargetJar,
    path.join(destJavaRuntime, "nanofuzz-runtime.jar")
  );
  console.log("copied runtime (java)");
}

// Copy Go runtime package
const goRuntimeDir = path.resolve("./packages/runtime/go");
if (fs.existsSync(goRuntimeDir)) {
  const destGoRuntime = path.resolve("./build/extension/nanofuzz-runtime-go");
  fs.mkdirSync(destGoRuntime, { recursive: true });
  fs.cpSync(goRuntimeDir, destGoRuntime, {
    recursive: true,
  });
  console.log("copied runtime (go)");
}

// Copy Virgil runtime package (nanofuzz_runtime)
const virgilRuntimeDir = path.resolve("./packages/runtime/virgil");
if (fs.existsSync(virgilRuntimeDir)) {
  const destVirgilRuntime = path.resolve("./build/extension/nanofuzz_runtime");
  fs.mkdirSync(destVirgilRuntime, { recursive: true });
  fs.cpSync(virgilRuntimeDir, destVirgilRuntime, { recursive: true });
  console.log("copied runtime (virgil)");
}

// Copy Virgil msgpack package
const virgilMsgpackDir = path.resolve("./packages/msgpack/virgil");
if (fs.existsSync(virgilMsgpackDir)) {
  const destVirgilMsgpack = path.resolve("./build/extension/msgpack");
  fs.mkdirSync(destVirgilMsgpack, { recursive: true });
  fs.cpSync(virgilMsgpackDir, destVirgilMsgpack, { recursive: true });
  console.log("copied msgpack (virgil)");
}

// Copy Virgil tree-sitter WASM grammar
const virgilTreeSitterDir = path.resolve("./packages/tree-sitter-virgil");
if (fs.existsSync(virgilTreeSitterDir)) {
  const destTsVirgil = path.resolve(
    "./build/extension/node_modules/tree-sitter-virgil"
  );
  fs.mkdirSync(destTsVirgil, { recursive: true });
  fs.cpSync(virgilTreeSitterDir, destTsVirgil, { recursive: true });

  const destRootVirgil = path.resolve("./node_modules/tree-sitter-virgil");
  if (
    fs.existsSync(destRootVirgil) &&
    fs.lstatSync(destRootVirgil).isSymbolicLink()
  ) {
    fs.unlinkSync(destRootVirgil);
  }
  fs.mkdirSync(destRootVirgil, { recursive: true });
  fs.cpSync(virgilTreeSitterDir, destRootVirgil, { recursive: true });
  console.log("copied tree-sitter-virgil");
}

// Copy Python imports
[{ name: "coverage" }, { name: "msgpack" }].forEach((pkg) => {
  const libdir = resolvePythonModule(pkg.name, pythonInterpreter);
  if (libdir === undefined) {
    throw new Error(
      `Could not find Python package ${pkg.name}. Is it installed? (see ./CONTRIBUTING.md)`
    );
  }
  fs.cpSync(
    path.resolve(path.join(libdir, "..")),
    path.resolve(
      path.join(".", "build", "extension", "_nanofuzz_python", pkg.name)
    ),
    {
      recursive: true,
    }
  );
  const pycacheDir = path.resolve(
    path.join(
      ".",
      "build",
      "extension",
      "_nanofuzz_python",
      pkg.name,
      "__pycache__"
    )
  );
  if (fs.existsSync(pycacheDir)) {
    rimraf.sync(pycacheDir);
  }
  console.log(`copied .py ${pkg.name}`);
});

// VSCode Web Extension Back-end
await esbuild.build({
  entryPoints: ["./src/extension.ts"],
  outfile: "./build/extension/extension.js",
  bundle: true,
  platform: "node",
  metafile: true,
  minify: false,
  format: "cjs",
  sourcemap: "both",
  tsconfig: "./tsconfig.json",
  external: [
    "path",
    "fs",
    "crypto",
    "vscode",
    "typescript",
    "tree-sitter-python",
    "tree-sitter-typescript",
    "tree-sitter-javascript",
    "tree-sitter-rust",
    "tree-sitter-ocaml",
    "tree-sitter-java",
    "tree-sitter-go",
    "tree-sitter-virgil",
    "web-tree-sitter",
  ],
  define: {
    "process.env.BUILD_TARGET": JSON.stringify("vscode-exthost"),
    "process.env.NANOFUZZ_VERSION": version,
  },
});

// VSCode Web Extension Front-end UI
await esbuild.build({
  entryPoints: ["./src/ui/FuzzPanelView.ts"],
  outfile: "./build/ui/FuzzPanelView.js",
  bundle: true,
  sourcemap: "inline",
  tsconfig: "./tsconfig.json",
  platform: "browser",
  minify: true,
  format: "esm", // for web-tree-sitter (was iife)
  sourcemap: "both",
  external: ["module", "fs/promises", "path"],
  define: {
    "process.env.BUILD_TARGET": JSON.stringify("vscode-webview"),
    "process.env.NANOFUZZ_VERSION": version,
  },
});

// CLI
await esbuild.build({
  entryPoints: ["./src/ui/CommandLine.ts"],
  outfile: "./build/cli/cli.cjs",
  bundle: true,
  platform: "node",
  metafile: true,
  minify: false,
  format: "cjs",
  sourcemap: "both",
  banner: {
    js: "#!/usr/bin/env node",
  },
  tsconfig: "./tsconfig.json",
  external: [
    "path",
    "fs",
    "crypto",
    "typescript",
    "tree-sitter-python",
    "tree-sitter-typescript",
    "tree-sitter-javascript",
    "tree-sitter-rust",
    "tree-sitter-ocaml",
    "tree-sitter-java",
    "tree-sitter-go",
    "tree-sitter-virgil",
    "web-tree-sitter",
  ],
  plugins: [
    swapModulePlugin({
      vscode: "./spec/helpers/vscode.stub.js",
    }),
  ],
  define: {
    "process.env.BUILD_TARGET": JSON.stringify("node-cli"),
    "process.env.NANOFUZZ_VERSION": version,
  },
});
fs.chmodSync("./build/cli/cli.cjs", 0o755);

// CompilerWorker
await esbuild.build({
  entryPoints: ["./src/fuzzer/compilers/CompilerWorker.ts"],
  outfile: "./build/workers/CompilerWorker.js",
  bundle: true,
  platform: "node",
  metafile: true,
  minify: false,
  format: "cjs",
  sourcemap: "both",
  tsconfig: "./tsconfig.json",
  external: ["path", "fs", "crypto", "typescript"],
  plugins: [
    swapModulePlugin({
      vscode: "./spec/helpers/vscode.stub.js",
    }),
  ],
  define: {
    "process.env.BUILD_TARGET": JSON.stringify("vscode-exthost-worker"),
    "process.env.NANOFUZZ_VERSION": version,
  },
});

// HostWatchdogWorker
await esbuild.build({
  entryPoints: ["./src/fuzzer/runners/HostWatchdogWorker.ts"],
  outfile: "./build/workers/HostWatchdogWorker.js",
  bundle: true,
  platform: "node",
  metafile: true,
  minify: false,
  format: "cjs",
  sourcemap: "both",
  tsconfig: "./tsconfig.json",
  external: ["path", "fs", "crypto"],
  define: {
    "process.env.BUILD_TARGET": JSON.stringify("vscode-exthost-worker"),
    "process.env.NANOFUZZ_VERSION": version,
  },
});

// JavascriptRunnerHost
await esbuild.build({
  entryPoints: ["./src/fuzzer/runners/javascript/JavascriptRunnerHost.ts"],
  outfile: "./build/extension/JavascriptRunnerHost.js",
  bundle: true,
  platform: "node",
  metafile: true,
  minify: true,
  format: "cjs",
  sourcemap: "both",
  tsconfig: "./tsconfig.json",
  external: [
    "path",
    "fs",
    "crypto",
    "typescript",
    "tree-sitter-python",
    "tree-sitter-typescript",
    "tree-sitter-javascript",
    "tree-sitter-rust",
    "tree-sitter-ocaml",
    "tree-sitter-java",
    "tree-sitter-go",
    "tree-sitter-virgil",
    "web-tree-sitter",
  ],
  define: {
    "process.env.BUILD_TARGET": JSON.stringify("vscode-exthost-spawn"),
    "process.env.NANOFUZZ_VERSION": version,
  },
});

/**
 * Returns the nearest item by searching recursively through descendant paths.
 * Returns `undefined` if not found.
 *
 * @param dir path
 * @param item to find
 * @returns path to closest item (or `undefined`` if not found)
 */
export function findInDescendants(dir, item) {
  const queue = [path.resolve(dir)];
  const visited = new Set();

  while (queue.length > 0) {
    const currentDir = queue.shift();

    // Check if item exists in the current directory
    const targetPath = path.resolve(path.join(currentDir, item));
    if (fs.existsSync(targetPath)) {
      return targetPath;
    }

    // Add subdirectories to the queue
    try {
      const entries = fs.readdirSync(currentDir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isDirectory()) {
          const subDir = path.resolve(path.join(currentDir, entry.name));
          // Prevent infinite loops from symlinks
          if (!visited.has(subDir)) {
            visited.add(subDir);
            queue.push(subDir);
          }
        }
      }
    } catch (_e) {
      // Ignore directories we don't have permission to read
      continue;
    }
  }

  return undefined;
}

/**
 * A plugin to swap in/swap out specific modules during esbuild compilation.
 *
 * @param {Record<string, string>} aliasMap - An object mapping module names to replacement file paths.
 */
function swapModulePlugin(aliasMap) {
  return {
    name: "swapModulePlugin",
    setup(build) {
      for (const [moduleName, replacementPath] of Object.entries(aliasMap)) {
        // Intercept imports that match the exact module name
        const filter = new RegExp(`^${moduleName}$`);

        build.onResolve({ filter }, (args) => {
          return {
            // Resolve the replacement path relative to the current working directory (or absolute)
            path: path.resolve(replacementPath),
          };
        });
      }
    },
  };
}

/**
 * Resolves a Python module name by calling Python.
 * If found, returns the absolute path to the module/package file.
 * Otherwise, returns `undefined`.
 *
 * @param moduleName The dotted Python module name to resolve (e.g., "json", "numpy", "my_package.utils")
 * @returns Path to the module file or undefined if not found
 */
function resolvePythonModule(moduleName, interpreter = "python3") {
  const output = ChildProcess.execFileSync(
    interpreter,
    [
      "-c",
      `
import importlib.util, json
spec = importlib.util.find_spec("${moduleName}")
if spec and spec.origin:
  print(spec.origin)
else:
  print("")
`,
    ],
    { encoding: "utf8" }
  ).trim();

  // If output is empty or "None" (namespace packages without an origin file sometimes return None)
  if (output && output !== "None") {
    return output;
  } else {
    return undefined;
  }
}

/**
 * Resolves the cargo executable location.
 *
 * @returns Path to the cargo executable or undefined if not found
 */
function resolveCargo() {
  const cargoBinName = process.platform === "win32" ? "cargo.exe" : "cargo";
  const candidates = [];
  if (process.env.CARGO_HOME) {
    candidates.push(path.join(process.env.CARGO_HOME, "bin", cargoBinName));
  }
  const home = os.homedir();
  if (home) {
    candidates.push(path.join(home, ".cargo", "bin", cargoBinName));
  }
  candidates.push(cargoBinName);

  for (const candidate of candidates) {
    try {
      const res = ChildProcess.spawnSync(candidate, ["--version"], {
        encoding: "utf8",
        stdio: "pipe",
      });
      if (res.status === 0) {
        return candidate;
      }
    } catch {
      // not found or not executable
    }
  }
  return undefined;
} // fn: resolveCargo

/**
 * Resolves the dune executable location.
 *
 * @returns Path to the dune executable or undefined if not found
 */
function resolveDune() {
  const duneBinName = process.platform === "win32" ? "dune.exe" : "dune";
  const candidates = [];
  if (process.env.OPAM_SWITCH_PREFIX) {
    candidates.push(
      path.join(process.env.OPAM_SWITCH_PREFIX, "bin", duneBinName)
    );
  }
  const home = os.homedir();
  if (home) {
    const opamDir = path.join(home, ".opam");
    if (fs.existsSync(opamDir)) {
      try {
        const switches = fs.readdirSync(opamDir);
        for (const sw of switches) {
          candidates.push(path.join(opamDir, sw, "bin", duneBinName));
        }
      } catch {
        // ignore
      }
    }
  }
  candidates.push(duneBinName);
  for (const candidate of candidates) {
    try {
      const res = ChildProcess.spawnSync(candidate, ["--version"], {
        encoding: "utf8",
        stdio: "pipe",
      });
      if (res.status === 0) {
        return candidate;
      }
    } catch {
      // not found or not executable
    }
  }
  return undefined;
} // fn: resolveDune

/**
 * Resolves the maven (mvn) executable location.
 *
 * @returns Path to the mvn executable or undefined if not found
 */
function resolveMaven() {
  const mvnBinName = process.platform === "win32" ? "mvn.cmd" : "mvn";
  const candidates = [];
  if (process.env.M2_HOME) {
    candidates.push(path.join(process.env.M2_HOME, "bin", mvnBinName));
  }
  if (process.env.MAVEN_HOME) {
    candidates.push(path.join(process.env.MAVEN_HOME, "bin", mvnBinName));
  }
  candidates.push(mvnBinName);
  for (const candidate of candidates) {
    try {
      const res = ChildProcess.spawnSync(candidate, ["--version"], {
        encoding: "utf8",
        stdio: "pipe",
        shell: process.platform === "win32",
      });
      if (res.status === 0) {
        return candidate;
      }
    } catch {
      // not found or not executable
    }
  }
  return undefined;
} // fn: resolveMaven

/**
 * Resolves the rustc executable location from cargo path or PATH.
 *
 * @param cargoPath Path to cargo
 * @returns Path to rustc or undefined if not found
 */
function resolveRustc(cargoPath) {
  const rustcBinName = process.platform === "win32" ? "rustc.exe" : "rustc";
  const candidates = [];
  if (cargoPath) {
    candidates.push(path.join(path.dirname(cargoPath), rustcBinName));
  }
  candidates.push(rustcBinName);
  for (const candidate of candidates) {
    try {
      const res = ChildProcess.spawnSync(candidate, ["--version"], {
        encoding: "utf8",
        stdio: "pipe",
      });
      if (res.status === 0) {
        return candidate;
      }
    } catch {
      // not found or not executable
    }
  }
  return undefined;
} // fn: resolveRustc

/**
 * Resolves the go executable location.
 *
 * @returns Path to go or undefined if not found
 */
function resolveGo() {
  const goBinName = process.platform === "win32" ? "go.exe" : "go";
  const candidates = [goBinName];
  if (process.env.GOROOT) {
    candidates.unshift(path.join(process.env.GOROOT, "bin", goBinName));
  }
  for (const candidate of candidates) {
    try {
      const res = ChildProcess.spawnSync(candidate, ["version"], {
        encoding: "utf8",
        stdio: "pipe",
      });
      if (res.status === 0) {
        return candidate;
      }
    } catch {
      // not found or not executable
    }
  }
  return undefined;
} // fn: resolveGo

/**
 * Resolves the Virgil compiler (v3c or v3c-host) executable location.
 *
 * @returns Path to v3c or undefined if not found
 */
function resolveVirgil() {
  const candidates = [];
  if (process.env.VIRGIL_LOC) {
    candidates.push(path.join(process.env.VIRGIL_LOC, "bin", "v3c-host"));
    candidates.push(path.join(process.env.VIRGIL_LOC, "bin", "v3c"));
  }
  const home = os.homedir();
  if (home) {
    candidates.push(path.join(home, ".virgil", "bin", "v3c-host"));
    candidates.push(path.join(home, ".virgil", "bin", "v3c"));
  }
  candidates.push(
    "/usr/local/virgil/bin/v3c-host",
    "/usr/local/virgil/bin/v3c"
  );
  candidates.push("v3c-host", "v3c");
  for (const candidate of candidates) {
    try {
      const res = ChildProcess.spawnSync(candidate, ["-version"], {
        encoding: "utf8",
        stdio: "pipe",
      });
      if (res.status === 0) {
        return candidate;
      }
    } catch {
      // not found or not executable
    }
  }
  return undefined;
} // fn: resolveVirgil

/**
 * Resolves a Python interpreter that has the required dependencies (coverage, msgpack).
 *
 * @returns Path to python interpreter or undefined if not found
 */
function resolvePythonInterpreter() {
  const venvDir = path.resolve("./.venv");
  const venvBin = path.join(
    venvDir,
    process.platform === "win32" ? "Scripts" : "bin"
  );
  const candidates = [
    path.join(venvBin, process.platform === "win32" ? "python.exe" : "python3"),
    path.join(venvBin, process.platform === "win32" ? "python.exe" : "python"),
    process.platform === "win32" ? "python.exe" : "python3",
    "python",
  ];

  for (const candidate of candidates) {
    try {
      const res = ChildProcess.spawnSync(
        candidate,
        ["-c", "import coverage, msgpack; print('ok')"],
        {
          encoding: "utf8",
          stdio: "pipe",
        }
      );
      if (res.status === 0 && res.stdout.trim() === "ok") {
        return candidate;
      }
    } catch {
      // not found or not executable
    }
  }
  return undefined;
} // fn: resolvePythonInterpreter

/**
 * Parses semantic version numbers from a string.
 *
 * @param str Version string
 * @returns [major, minor, patch] or null
 */
function parseSemver(str) {
  if (!str) return null;
  const match = str.match(/(\d+)\.(\d+)(?:\.(\d+))?/);
  if (!match) return null;
  return [
    parseInt(match[1], 10),
    parseInt(match[2], 10),
    parseInt(match[3] || "0", 10),
  ];
} // fn: parseSemver

/**
 * Compares two semantic version strings.
 *
 * @param actual Actual version string
 * @param required Required version string
 * @returns true if actual >= required
 */
function isVersionGte(actual, required) {
  const a = parseSemver(actual);
  const r = parseSemver(required);
  if (!a || !r) return false;
  for (let i = 0; i < 3; i++) {
    if (a[i] > r[i]) return true;
    if (a[i] < r[i]) return false;
  }
  return true;
} // fn: isVersionGte

/**
 * Validates all required build toolchains and their minimum versions upfront.
 *
 * @param skipCheck Whether to bypass validation
 * @returns Map of resolved tool paths
 */
function validateBuildToolchains(skipCheck = false) {
  const cargoBin = resolveCargo();
  const rustcBin = resolveRustc(cargoBin);
  const duneBin = resolveDune();
  const mvnBin = resolveMaven();
  const goBin = resolveGo();
  const virgilBin = resolveVirgil();
  const pythonInterpreter = resolvePythonInterpreter();

  if (skipCheck) {
    console.warn(
      "WARNING: Skipping toolchain validation (--no-toolchain-check).\n" +
        "Build or tests may fail if required compilers are missing or outdated.\n"
    );
    return {
      cargoBin: cargoBin || "cargo",
      rustcBin: rustcBin || "rustc",
      duneBin: duneBin || "dune",
      mvnBin: mvnBin || "mvn",
      goBin: goBin || "go",
      virgilBin: virgilBin || "v3c",
      pythonInterpreter: pythonInterpreter || "python3",
    };
  }

  const errors = [];

  // Node.js (>= 24.0.0)
  const nodeVer = process.versions.node;
  if (!isVersionGte(nodeVer, "24.0.0")) {
    errors.push(
      `  - Node.js: found v${nodeVer}, but >= 24.0.0 is required (see package.json)`
    );
  }

  // Cargo & Rustc (>= 1.80.0)
  if (!cargoBin) {
    errors.push(
      "  - Cargo: not found on PATH or in CARGO_HOME (required: cargo >= 1.80)"
    );
  }
  if (!rustcBin) {
    errors.push(
      "  - Rust compiler (rustc): not found (required: rustc >= 1.80)"
    );
  } else {
    try {
      const res = ChildProcess.spawnSync(rustcBin, ["--version"], {
        encoding: "utf8",
        stdio: "pipe",
      });
      const match =
        res.status === 0 ? res.stdout.match(/rustc (\d+\.\d+\.\d+)/) : null;
      const ver = match ? match[1] : null;
      if (!ver || !isVersionGte(ver, "1.80.0")) {
        errors.push(
          `  - Rust compiler (rustc): found ${ver ? "v" + ver : "unknown"}, but >= 1.80.0 is required`
        );
      }
    } catch {
      errors.push("  - Rust compiler (rustc): failed to execute --version");
    }
  }

  // Python (>= 3.13.0 with coverage and msgpack)
  if (!pythonInterpreter) {
    errors.push(
      "  - Python: no Python 3.13+ interpreter found with 'coverage' and 'msgpack' packages installed.\n" +
        "    Please configure .venv with requirements.txt (e.g. 'python3 -m venv .venv && .venv/bin/pip install -r requirements.txt')"
    );
  } else {
    try {
      const res = ChildProcess.spawnSync(
        pythonInterpreter,
        [
          "-c",
          "import sys, importlib.util, json\n" +
            "print(json.dumps({\n" +
            "  'version': f'{sys.version_info.major}.{sys.version_info.minor}.{sys.version_info.micro}',\n" +
            "  'hasCoverage': bool(importlib.util.find_spec('coverage')),\n" +
            "  'hasMsgpack': bool(importlib.util.find_spec('msgpack'))\n" +
            "}))",
        ],
        { encoding: "utf8", stdio: "pipe" }
      );
      if (res.status === 0 && res.stdout) {
        const info = JSON.parse(res.stdout);
        if (!isVersionGte(info.version, "3.13.0")) {
          errors.push(
            `  - Python: found v${info.version}, but >= 3.13.0 is required (see CONTRIBUTING.md)`
          );
        }
        if (!info.hasCoverage || !info.hasMsgpack) {
          const missing = [
            !info.hasCoverage && "coverage",
            !info.hasMsgpack && "msgpack",
          ].filter(Boolean);
          errors.push(
            `  - Python packages missing from ${pythonInterpreter}: ${missing.join(", ")}`
          );
        }
      } else {
        errors.push(
          `  - Python: failed to check version on ${pythonInterpreter}`
        );
      }
    } catch {
      errors.push(
        `  - Python: failed to check version on ${pythonInterpreter}`
      );
    }
  }

  // Maven (>= 3.8.0)
  if (!mvnBin) {
    errors.push(
      "  - Maven (mvn): not found on PATH, M2_HOME, or MAVEN_HOME (required: mvn >= 3.8.0)"
    );
  } else {
    try {
      const res = ChildProcess.spawnSync(mvnBin, ["--version"], {
        encoding: "utf8",
        stdio: "pipe",
        shell: process.platform === "win32",
      });
      const match =
        res.status === 0
          ? res.stdout.match(/Apache Maven (\d+\.\d+\.\d+)/)
          : null;
      const ver = match ? match[1] : null;
      if (!ver || !isVersionGte(ver, "3.8.0")) {
        errors.push(
          `  - Maven (mvn): found ${ver ? "v" + ver : "unknown"}, but >= 3.8.0 is required`
        );
      }
    } catch {
      errors.push("  - Maven (mvn): failed to execute --version");
    }
  }

  // Go (>= 1.22.0)
  if (!goBin) {
    errors.push("  - Go: not found on PATH or GOROOT (required: go >= 1.22.0)");
  } else {
    try {
      const res = ChildProcess.spawnSync(goBin, ["version"], {
        encoding: "utf8",
        stdio: "pipe",
      });
      const match =
        res.status === 0
          ? res.stdout.match(/go version go(\d+\.\d+(?:\.\d+)?)/)
          : null;
      const ver = match ? match[1] : null;
      if (!ver || !isVersionGte(ver, "1.22.0")) {
        errors.push(
          `  - Go: found ${ver ? "v" + ver : "unknown"}, but >= 1.22.0 is required`
        );
      }
    } catch {
      errors.push("  - Go: failed to execute version");
    }
  }

  // Dune (>= 2.8.0)
  if (!duneBin) {
    errors.push(
      "  - Dune: not found on PATH or in OPAM switch (see CONTRIBUTING.md)"
    );
  } else {
    try {
      const res = ChildProcess.spawnSync(duneBin, ["--version"], {
        encoding: "utf8",
        stdio: "pipe",
      });
      const ver = res.status === 0 ? res.stdout.trim() : null;
      if (!ver || !isVersionGte(ver, "2.8.0")) {
        errors.push(
          `  - Dune: found ${ver ? "v" + ver : "unknown"}, but >= 2.8.0 is required`
        );
      }
    } catch {
      errors.push("  - Dune: failed to execute --version");
    }
  }

  // Virgil (v3c or v3c-host on !win32)
  if (process.platform !== "win32") {
    if (!virgilBin) {
      errors.push(
        "  - Virgil compiler (v3c): not found on PATH, VIRGIL_LOC, or ~/.virgil/bin (see CONTRIBUTING.md)"
      );
    }
  }

  if (errors.length > 0) {
    console.error(
      "\n================================================================================" +
        "\nERROR: Required build toolchains are missing or outdated:\n" +
        errors.join("\n") +
        "\n\nFor installation instructions, see ./CONTRIBUTING.md." +
        "\nTo bypass this check at your own risk, run with: --no-toolchain-check" +
        "\n================================================================================\n"
    );
    process.exit(1);
  }

  return {
    cargoBin,
    rustcBin,
    duneBin,
    mvnBin,
    goBin,
    virgilBin,
    pythonInterpreter,
  };
} // fn: validateBuildToolchains
