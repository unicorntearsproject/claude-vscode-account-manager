import * as fs from "fs";
import * as path from "path";
import { check, finish, section } from "./harness";

const root = path.join(__dirname, "..");
const read = (f: string) => fs.readFileSync(path.join(root, f), "utf8");
const pkg = JSON.parse(read("package.json"));
const props = pkg.contributes.configuration.properties as Record<string, { scope?: string }>;

section("settings scope");
for (const k of ["credentialsPath", "claudeCommand", "browserCommand", "sayHiModel", "sayHiPrompt"]) {
  const key = `claudeVscodeAccountManager.${k}`;
  check(`${k} is machine-scoped`, props[key]?.scope === "machine" || props[key]?.scope === "application");
  check(`${k} is a restricted configuration`,
    (pkg.capabilities?.untrustedWorkspaces?.restrictedConfigurations ?? []).includes(key));
}
check("untrustedWorkspaces declared", pkg.capabilities?.untrustedWorkspaces?.supported === "limited");
check("virtualWorkspaces declared", pkg.capabilities?.virtualWorkspaces !== undefined);
for (const r of pkg.capabilities.untrustedWorkspaces.restrictedConfigurations) {
  check(`restricted setting ${r} exists`, r in props);
}

section("activation");
check("activates with Claude Code's restored panel and views",
  ["*", "onWebviewPanel:claudeVSCodePanel", "onView:claudeVSCodeSidebar", "onView:claudeVSCodeSidebarSecondary", "onView:claudeVSCodeSessionsList"]
    .every((e) => pkg.activationEvents.includes(e)));
check("bootstrap is the first import", read("src/extension.ts").startsWith('import "./bootstrap";'));

const main = read("src/extension.ts") + read("src/sessionsLoader.ts");
check("startup code imports only types from the sessions code",
  !/^import (?!type )[^;]*from "\.\/sessions\//m.test(main) && read("esbuild.js").includes("src/sessions/index.ts"));

section("versions");
check("yarn is the package manager, with a lockfile and no npm lockfile", /^yarn@4\./.test(pkg.packageManager ?? "") && fs.existsSync(path.join(root, "yarn.lock")) && !fs.existsSync(path.join(root, "package-lock.json")));
check("CHANGELOG has a section for the current version", new RegExp(`^## ${pkg.version.replace(/\./g, "\\.")}$`, "m").test(read("CHANGELOG.md")));
check("CHANGELOG has no Unreleased section", !/^## Unreleased/m.test(read("CHANGELOG.md")));
check("no stale vsix of another version in the repo root",
  fs.readdirSync(root).filter((f) => f.endsWith(".vsix")).every((f) => f === `${pkg.name}-${pkg.version}.vsix`));

section("packaging and docs");
const ignore = read(".vscodeignore").split(/\r?\n/);
check(".vscodeignore excludes the README-only motion video", ignore.includes("media/*-motion.mp4"));
check(".vscodeignore excludes the README-only animation", ignore.includes("media/*-animation.gif"));
const readme = read("README.md");
check("README documents the extension ID change", /extension ID changed/i.test(readme));
check("README does not claim a switch backup copy", !/backup copy makes the switch undoable/.test(readme));
check("README credits tursoft", /Muhammet Tur/.test(readme));
for (const k of Object.keys(props)) {
  const short = k.replace("claudeVscodeAccountManager.", "");
  if (/^sayHi/.test(short)) continue;
  check(`README settings table lists ${short}`, readme.includes("`" + short + "`"));
}

const notices = read("THIRD_PARTY_LICENSES.md");
check("adapted code keeps its copyright notice", /Copyright \(c\) 2026 Dri-water/.test(notices) && /Permission is hereby granted/.test(notices));

section("workflows");
const ci = read(".github/workflows/ci.yml");
check("ci runs typecheck and smoke on ubuntu and windows",
  ci.includes("yarn typecheck") && ci.includes("yarn test:smoke") && ci.includes("ubuntu-latest") && ci.includes("windows-latest"));
const shas = (t: string) => [...t.matchAll(/uses: (\S+)@([0-9a-f]{40})/g)].map((m) => m[1] + "@" + m[2]);
const pub = read(".github/workflows/publish.yml");
check("ci actions use the same pinned SHAs as publish", shas(ci).every((a) => shas(pub).includes(a)) && shas(ci).length >= 2);
check("publish has no smoke-test retry", !/retry|retrying/i.test(pub.replace(/#.*$/gm, "")));

finish();
