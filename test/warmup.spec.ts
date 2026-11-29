import { quoteForShell } from "../src/cli";
import { buildSpawnArgs, quoteCmdArg } from "../src/warmup";
import { check, finish, section } from "./harness";

section("cmd.exe argument quoting");
const bad = ['x" & calc & "', "%PATH%", "a\nb", 'say "hi"', "50%"];
for (const arg of bad) {
  let threw = false;
  try {
    quoteCmdArg(arg);
  } catch {
    threw = true;
  }
  check(`refuses ${JSON.stringify(arg)}`, threw);
}
for (const arg of ["Hi", "a & b | c < d > e ^ f", "haiku", "C:\\Program Files\\x"]) {
  check(`quotes ${JSON.stringify(arg)} literally`, quoteCmdArg(arg) === `"${arg}"`);
}

section("spawn arguments");
const cmd = buildSpawnArgs("C:\\Program Files\\claude.cmd", ["-p", "Hi & calc", "--model", "haiku"], "win32");
check("a .cmd goes through cmd.exe", cmd[0] === "cmd.exe" && cmd[1].slice(0, 2).join(" ") === "/d /s");
check("one verbatim line, the outer quotes stripped by /s", cmd[1][3] === '"call "C:\\Program Files\\claude.cmd" "-p" "Hi & calc" "--model" "haiku""');
let threw = false;
try {
  buildSpawnArgs("claude.cmd", ["-p", 'x" & calc & "'], "win32");
} catch {
  threw = true;
}
check("an injection string in the prompt is refused", threw);
const exe = buildSpawnArgs("C:\\x\\claude.exe", ["-p", 'x" & calc'], "win32");
check("an .exe is spawned directly, args untouched", exe[0] === "C:\\x\\claude.exe" && exe[1][1] === 'x" & calc');
const unix = buildSpawnArgs("/usr/bin/claude", ["-p", "$(rm -rf /)"], "linux");
check("non-Windows spawns directly", unix[0] === "/usr/bin/claude" && unix[1][1] === "$(rm -rf /)");

section("terminal quoting");
const pf = "C:\\Program Files\\claude.cmd";
check("PowerShell uses the call operator", quoteForShell(pf, "win32", "C:\\Windows\\pwsh.exe") === `& '${pf}'`);
check("default Windows shell is treated as PowerShell", quoteForShell(pf, "win32", undefined) === `& '${pf}'`);
check("cmd.exe gets plain double quotes", quoteForShell(pf, "win32", "C:\\Windows\\System32\\cmd.exe") === `"${pf}"`);
check("single quote doubled in PowerShell", quoteForShell("C:\\O'Brien x\\c.cmd", "win32", "pwsh") === "& 'C:\\O''Brien x\\c.cmd'");
check("no spaces: unquoted", quoteForShell("claude", "win32", "pwsh") === "claude");
check("POSIX quoting on Linux", quoteForShell("/a b/claude", "linux") === "'/a b/claude'");

finish();
