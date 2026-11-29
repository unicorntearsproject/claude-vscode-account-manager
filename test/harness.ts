/** Tiny shared test helpers for the test/*.spec.ts files (smoke.ts keeps its own copy). */
let failures = 0;

export function check(name: string, cond: boolean): void {
  console.log((cond ? "  PASS" : "  FAIL") + " - " + name);
  if (!cond) failures++;
}

export function section(name: string): void {
  console.log(name + ":");
}

/** Call at the end of a spec: prints the result and sets the exit code. */
export function finish(): never {
  console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S)`);
  process.exit(failures === 0 ? 0 : 1);
}
