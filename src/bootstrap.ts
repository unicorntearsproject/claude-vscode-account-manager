/**
 * Side effect only, and the first import of extension.ts: the window's account has to be in
 * the environment before anything else happens (see earlyAccount.ts).
 */
import { applyEarlyAccount } from "./earlyAccount";

try {
  applyEarlyAccount();
} catch {
  /* WindowAccount.start() applies the account at activation; a throw here would stop the extension */
}
