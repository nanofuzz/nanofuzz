const { execFileSync } = require("child_process");
const path = require("path");

const tsc = require.resolve("typescript/bin/tsc");

execFileSync(process.execPath, [tsc, "--project", "tsconfig.cjs.json"], {
  cwd: __dirname,
  stdio: "inherit",
});

execFileSync(process.execPath, [tsc, "--project", "tsconfig.esm.json"], {
  cwd: __dirname,
  stdio: "inherit",
});
