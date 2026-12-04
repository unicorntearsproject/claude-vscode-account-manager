// Minimal "vscode" module stub so pure-logic modules can be tested under plain Node.
// A test sets values in `configValues` to simulate a setting.
const configValues = {};
const cfg = {
  get: (key, def) =>
    key in configValues ? configValues[key] : key === "credentialsPath" ? process.env.TEST_CRED_PATH || "" : def,
};
module.exports = {
  configValues,
  // workspaceFolders/workspaceFile are plain properties: a test sets them to simulate a window with a folder.
  workspace: { getConfiguration: () => cfg, workspaceFolders: undefined, workspaceFile: undefined },
  window: { showInformationMessage: async () => "Later", showWarningMessage: async () => undefined },
  extensions: { getExtension: () => undefined },
  commands: { executeCommand: async () => undefined },
};
