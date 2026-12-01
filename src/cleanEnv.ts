/**
 * VS Code installed as a snap runs with the snap's libraries and settings in its
 * environment (GTK_PATH, GIO_MODULE_DIR, XDG_DATA_DIRS pointing into /snap/code/...).
 * Anything started from it inherits them, and a host browser such as Firefox then
 * loads the snap's incompatible libraries and crashes on start. The snap keeps the
 * original values of the variables it changed as <NAME>_VSCODE_SNAP_ORIG.
 */
const SNAP_ONLY_VARS = [
  "GTK_PATH",
  "GTK_EXE_PREFIX",
  "GTK_IM_MODULE_FILE",
  "GDK_PIXBUF_MODULE_FILE",
  "GDK_PIXBUF_MODULEDIR",
  "GIO_MODULE_DIR",
  "GSETTINGS_SCHEMA_DIR",
  "LOCPATH",
  "FONTCONFIG_PATH",
  "FONTCONFIG_FILE",
  "GIO_LAUNCHED_DESKTOP_FILE",
  "GIO_LAUNCHED_DESKTOP_FILE_PID",
];

/**
 * The variable changes that undo the snap's environment: a value to restore, or null
 * to remove. Empty when this is not a snap. Suits a terminal's `env` option (where
 * null removes a variable) and, via {@link cleanEnvFor}, a spawned process.
 */
export function snapEnvOverrides(env: NodeJS.ProcessEnv, platform: string = process.platform): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  if (platform !== "linux" || !env.SNAP || !/^\/snap\/|\/snap\//.test(env.SNAP)) {
    return out;
  }
  for (const name of SNAP_ONLY_VARS) {
    if (env[name] !== undefined) {
      out[name] = null;
    }
  }
  for (const name of Object.keys(env)) {
    if (name.startsWith("SNAP")) {
      out[name] = null;
    }
    const original = name.endsWith("_VSCODE_SNAP_ORIG") ? name.slice(0, -"_VSCODE_SNAP_ORIG".length) : undefined;
    if (original) {
      out[original] = env[name] || null;
      out[name] = null;
    }
  }
  return out;
}

/** `env` with the snap's changes undone, for spawning a host program. */
export function cleanEnvFor(env: NodeJS.ProcessEnv, platform: string = process.platform): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = { ...env };
  for (const [name, value] of Object.entries(snapEnvOverrides(env, platform))) {
    if (value === null) {
      delete result[name];
    } else {
      result[name] = value;
    }
  }
  return result;
}
