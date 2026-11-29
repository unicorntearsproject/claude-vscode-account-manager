// Minimal "vscode" module stub so pure-logic modules can be tested under plain Node.
const cfg = {
  get: (key, def) =>
    key === "credentialsPath" ? process.env.TEST_CRED_PATH || "" : def,
};
module.exports = {
  // workspaceFolders/workspaceFile are plain properties: a test sets them to simulate a window with a folder.
  workspace: { getConfiguration: () => cfg, workspaceFolders: undefined, workspaceFile: undefined },
  window: { showInformationMessage: async () => "Later", showWarningMessage: async () => undefined },
  extensions: { getExtension: () => undefined },
  commands: { executeCommand: async () => undefined },
};
