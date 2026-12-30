const esbuild = require("esbuild");

const production = process.argv.includes("--production");
const watch = process.argv.includes("--watch");

async function main() {
  const extension = await esbuild.context({
    entryPoints: ["src/extension.ts"],
    bundle: true,
    format: "cjs",
    minify: production,
    sourcemap: !production,
    sourcesContent: false,
    platform: "node",
    target: "node18",
    outfile: "dist/extension.js",
    external: ["vscode"],
    logLevel: "info",
  });

  // The sessions code is its own file: extension.js must load fast (src/earlyAccount.ts).
  const sessions = await esbuild.context({
    entryPoints: { sessions: "src/sessions/index.ts" },
    bundle: true,
    format: "cjs",
    minify: production,
    sourcemap: !production,
    sourcesContent: false,
    platform: "node",
    target: "node18",
    outdir: "dist",
    external: ["vscode"],
    logLevel: "info",
  });

  // Scripts of the webview pages (accounts panel, analytics, availability, settings); they run in
  // the webview, so they are bundled for the browser with their libraries.
  const webviews = await esbuild.context({
    entryPoints: ["webview/panel.js", "webview/analytics.js", "webview/availability.js", "webview/settings.js", "webview/sessions.js"],
    bundle: true,
    format: "iife",
    minify: production,
    sourcemap: !production,
    sourcesContent: false,
    platform: "browser",
    target: "es2020",
    outdir: "dist/webview",
    logLevel: "info",
  });

  const contexts = [extension, sessions, webviews];
  if (watch) {
    await Promise.all(contexts.map((c) => c.watch()));
    console.log("[esbuild] watching...");
  } else {
    await Promise.all(contexts.map((c) => c.rebuild()));
    await Promise.all(contexts.map((c) => c.dispose()));
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
