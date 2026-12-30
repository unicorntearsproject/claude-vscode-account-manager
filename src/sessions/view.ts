import * as vscode from "vscode";
import { getNonce } from "../ui/nonce";

export function sessionsHtml(webview: vscode.Webview, extensionUri: vscode.Uri, themeClass: string): string {
  const nonce = getNonce();
  const media = (file: string) => webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, "media", file));
  const script = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, "dist", "webview", "sessions.js"));
  const csp = [
    "default-src 'none'",
    `style-src ${webview.cspSource}`,
    `script-src 'nonce-${nonce}'`,
    `font-src ${webview.cspSource}`,
  ].join("; ");
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="${csp}" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <link href="${media("sessions.css")}" rel="stylesheet" />
  <link href="${media("neon.css")}" rel="stylesheet" />
  <title>Claude sessions</title>
</head>
<body class="${themeClass}">
  <div id="bar">
    <input id="filter" type="text" placeholder="Filter sessions" spellcheck="false" aria-label="Filter sessions" />
    <button id="live" class="chip" aria-pressed="false" title="Show only running sessions">Live</button>
    <button id="group" class="chip" aria-pressed="true" title="Group projects by account">Accounts</button>
  </div>
  <div id="summary" role="status"></div>
  <div id="tree" role="tree" aria-label="Claude sessions"></div>
  <p id="empty" class="hidden"></p>
  <div id="colors" class="hidden" role="dialog"></div>
  <span id="probe" class="hidden"></span>
  <script nonce="${nonce}" src="${script}"></script>
</body>
</html>`;
}
