import { cleanEnvFor, snapEnvOverrides } from "../src/cleanEnv";
import { check, finish, section } from "./harness";

section("cleanEnv: VS Code as a snap");
const snap: NodeJS.ProcessEnv = {
  SNAP: "/snap/code/282",
  SNAP_NAME: "code",
  GTK_PATH: "/snap/code/282/usr/lib/gtk-3.0",
  GIO_MODULE_DIR: "/home/u/snap/code/common/.cache/gio-modules",
  XDG_DATA_DIRS: "/home/u/snap/code/282/.local/share:/snap/code/282/usr/share",
  XDG_DATA_DIRS_VSCODE_SNAP_ORIG: "/usr/local/share:/usr/share",
  HOME: "/home/u",
};
const clean = cleanEnvFor(snap, "linux");
check("snap-only variables are removed", clean.GTK_PATH === undefined && clean.GIO_MODULE_DIR === undefined && clean.SNAP === undefined && clean.SNAP_NAME === undefined);
check("changed variables get their original value back", clean.XDG_DATA_DIRS === "/usr/local/share:/usr/share" && clean.XDG_DATA_DIRS_VSCODE_SNAP_ORIG === undefined);
check("other variables are kept", clean.HOME === "/home/u");
check("terminal overrides use null to remove", snapEnvOverrides(snap, "linux").GTK_PATH === null);
check("a normal install is left alone", Object.keys(snapEnvOverrides({ HOME: "/h", GTK_PATH: "/usr/lib/gtk" }, "linux")).length === 0);
check("other platforms are left alone", Object.keys(snapEnvOverrides(snap, "win32")).length === 0);
finish();
