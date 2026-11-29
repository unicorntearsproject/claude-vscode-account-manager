import * as crypto from "crypto";

/** A fresh Content-Security-Policy nonce for a webview page. */
export function getNonce(): string {
  return crypto.randomBytes(16).toString("hex");
}
