const { execFileSync } = require("child_process");
const fs = require("fs");
const esbuild = require("esbuild");

// test/smoke.ts plus every test/*.spec.ts; each is bundled and run on its own.
const entries = ["test/smoke.ts", ...fs.readdirSync("test").filter((f) => f.endsWith(".spec.ts")).map((f) => "test/" + f)];

for (const entry of entries) {
  const out = "out/" + entry.replace(/^test\//, "").replace(/\.ts$/, ".cjs");
  esbuild.buildSync({
    entryPoints: [entry],
    bundle: true,
    platform: "node",
    format: "cjs",
    external: ["esbuild"],
    alias: { vscode: "./test/vscode-stub.js" },
    outfile: out,
    logLevel: "warning",
  });
  console.log(`\n=== ${entry} ===`);
  execFileSync(process.execPath, [out], { stdio: "inherit" });
}
