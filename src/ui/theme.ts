import * as vscode from "vscode";

/** Classes for a page's body: media/neon.css applies to `neon`, its moving effects to `fx`. */
export function themeClass(): string {
  const config = vscode.workspace.getConfiguration("claudeVscodeAccountManager");
  if (!config.get<boolean>("neonTheme", true)) return "";
  return config.get<boolean>("neonEffects", true) ? "neon fx" : "neon";
}

const pages = new Set<() => void>();

/** Runs `render` whenever the theme settings change, until the result is disposed. */
export function onThemeChange(render: () => void): vscode.Disposable {
  pages.add(render);
  return { dispose: () => pages.delete(render) };
}

export function watchTheme(): vscode.Disposable {
  return vscode.workspace.onDidChangeConfiguration((e) => {
    if (e.affectsConfiguration("claudeVscodeAccountManager.neonTheme") || e.affectsConfiguration("claudeVscodeAccountManager.neonEffects")) {
      for (const render of pages) render();
    }
  });
}
