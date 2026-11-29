import * as crypto from "crypto";
import * as vscode from "vscode";
import {
  hasUsableOAuthCreds,
  sameNonEmptyToken,
  shouldPreferCredentialCandidate,
} from "./credentialValidation";
import { hasIdentity, profileIdentity, profileMatchesIdentity } from "./identity";
import { isSafeProfileId } from "./isolatedConfig";
import { tokenFingerprint } from "./oauth";
import { normalizeTags } from "./tags";
import { AccountProfile, ClaudeAuthIdentity, OAuthCreds, UsageSnapshot } from "./types";

/** Older versions kept every profile in one array under this key. */
const LEGACY_PROFILES_KEY = "claudeVscodeAccountManager.profiles";
const PROFILE_KEY_PREFIX = "claudeVscodeAccountManager.profile.";
const ACTIVE_KEY = "claudeVscodeAccountManager.activeId";
const SECRET_PREFIX = "claudeVscodeAccountManager.account.";

/**
 * Stores account profiles. Metadata (list, order, last usage snapshot) is kept in
 * globalState; secrets (OAuth tokens) in the encrypted SecretStorage. The active
 * account id is workspace-scoped so independent VS Code windows can use different
 * accounts without racing through one global marker.
 *
 * The "active" account is the one whose tokens Claude Code currently uses (its
 * .credentials.json, or the Keychain on macOS). Claude Code rotates those tokens, so
 * CredentialSync keeps the vault copy in step with every copy of the same login.
 */
export class AccountStore {
  constructor(private readonly context: vscode.ExtensionContext) {
    this.migrateLegacyProfiles();
  }

  /**
   * Every profile has its own key. Windows share globalState, and one array would be
   * rewritten whole by each of them (a poll in a window with an old copy would undo
   * a rename or a new account made in another window).
   */
  private get profiles(): AccountProfile[] {
    const state = this.context.globalState;
    const result: AccountProfile[] = [];
    for (const key of state.keys()) {
      if (key.startsWith(PROFILE_KEY_PREFIX)) {
        const profile = state.get<AccountProfile>(key);
        if (profile && typeof profile.id === "string") {
          result.push(profile);
        }
      }
    }
    return result;
  }

  /** Writes the profiles that differ from what is stored; never deletes (see `remove`). */
  private async saveProfiles(profiles: AccountProfile[]): Promise<void> {
    const state = this.context.globalState;
    for (const profile of profiles) {
      const key = PROFILE_KEY_PREFIX + profile.id;
      if (JSON.stringify(state.get(key)) !== JSON.stringify(profile)) {
        await state.update(key, profile);
      }
    }
  }

  private migrateLegacyProfiles(): void {
    const state = this.context.globalState;
    const legacy = state.get<AccountProfile[]>(LEGACY_PROFILES_KEY);
    if (!Array.isArray(legacy)) {
      return;
    }
    for (const profile of legacy) {
      if (profile && isSafeProfileId(profile.id) && state.get(PROFILE_KEY_PREFIX + profile.id) === undefined) {
        void state.update(PROFILE_KEY_PREFIX + profile.id, profile);
      }
    }
    void state.update(LEGACY_PROFILES_KEY, undefined);
  }

  list(): AccountProfile[] {
    return [...this.profiles].sort((a, b) => a.order - b.order);
  }

  get(id: string): AccountProfile | undefined {
    return this.profiles.find((p) => p.id === id);
  }

  getActiveId(): string | undefined {
    return this.context.workspaceState.get<string>(ACTIVE_KEY);
  }

  async setActiveId(id: string | undefined): Promise<void> {
    await this.context.workspaceState.update(ACTIVE_KEY, id);
  }

  private secretKey(id: string): string {
    return SECRET_PREFIX + id;
  }

  async getCreds(id: string): Promise<OAuthCreds | null> {
    const raw = await this.context.secrets.get(this.secretKey(id));
    if (!raw) {
      return null;
    }
    try {
      return JSON.parse(raw) as OAuthCreds;
    } catch {
      return null;
    }
  }

  private async setCreds(id: string, creds: OAuthCreds): Promise<void> {
    await this.context.secrets.store(this.secretKey(id), JSON.stringify(creds));
  }

  /**
   * Creates a new profile from the given creds. By default it is marked active
   * (it came from the current credentials file); isolated logins pass
   * `activate: false` and their pre-allocated id so their config dir matches.
   */
  async addFromCreds(
    label: string,
    creds: OAuthCreds,
    options: { id?: string; identity?: ClaudeAuthIdentity; activate?: boolean } = {}
  ): Promise<AccountProfile> {
    const profiles = this.profiles;
    const maxOrder = profiles.reduce((m, p) => Math.max(m, p.order), -1);
    const profile: AccountProfile = {
      id: options.id ?? crypto.randomUUID(),
      label,
      subscriptionType: creds.subscriptionType,
      authAccountUuid: options.identity?.accountUuid,
      authEmail: options.identity?.email,
      authOrgId: options.identity?.orgId,
      authOrgName: options.identity?.orgName,
      addedAt: Date.now(),
      order: maxOrder + 1,
    };
    profiles.push(profile);
    await this.saveProfiles(profiles);
    await this.setCreds(profile.id, creds);
    if (options.activate !== false) {
      await this.setActiveId(profile.id);
    }
    return profile;
  }

  async remove(id: string): Promise<void> {
    await this.context.globalState.update(PROFILE_KEY_PREFIX + id, undefined);
    await this.context.secrets.delete(this.secretKey(id));
    if (this.getActiveId() === id) {
      await this.setActiveId(undefined);
    }
  }

  async rename(id: string, label: string): Promise<void> {
    const profiles = this.profiles;
    const p = profiles.find((x) => x.id === id);
    if (p) {
      p.label = label;
      await this.saveProfiles(profiles);
    }
  }

  /** Includes the account in proposals and automatic switches, or leaves it out. */
  async setExcludedFromProposals(id: string, excluded: boolean): Promise<void> {
    const profiles = this.profiles;
    const p = profiles.find((x) => x.id === id);
    if (p && Boolean(p.excludedFromProposals) !== excluded) {
      if (excluded) {
        p.excludedFromProposals = true;
      } else {
        delete p.excludedFromProposals;
      }
      await this.saveProfiles(profiles);
    }
  }

  /** Replaces the account's tags (cleaned up by normalizeTags); no tags removes the field. */
  async setTags(id: string, tags: string[]): Promise<void> {
    const profiles = this.profiles;
    const p = profiles.find((x) => x.id === id);
    if (!p) {
      return;
    }
    const clean = normalizeTags(tags);
    if (clean.join("\n") === normalizeTags(p.tags).join("\n")) {
      return;
    }
    if (clean.length) {
      p.tags = clean;
    } else {
      delete p.tags;
    }
    await this.saveProfiles(profiles);
  }

  /** All profiles (in display order) with their stored tokens, for backups. */
  async exportAll(): Promise<{ profile: AccountProfile; creds: OAuthCreds | null }[]> {
    return Promise.all(
      this.list().map(async (profile) => ({ profile, creds: await this.getCreds(profile.id) }))
    );
  }

  /**
   * Merges backed-up profiles into the list. A profile that already exists (same id
   * or same account identity) only takes the backup's tokens when they are a newer
   * generation, so restoring an old backup never rolls a live login back. Missing
   * profiles are appended in backup order.
   *
   * A backup is untrusted input: ids that are not UUIDs (they become folder names) get
   * a fresh id, and an existing account only takes the backup's tokens when this
   * machine has none that work, so a backup from another computer cannot replace a
   * live token chain (two machines rotating one refresh token would lock one out).
   */
  async restore(
    entries: { profile: AccountProfile; creds: OAuthCreds | null }[]
  ): Promise<{ added: number; updated: number; unchanged: number }> {
    const result = { added: 0, updated: 0, unchanged: 0 };
    for (const { profile, creds } of entries) {
      const identity = profileIdentity(profile);
      const existing =
        this.get(profile.id) ?? (identity ? this.findByIdentity(identity) : undefined);
      if (existing) {
        if (creds && (await this.localLoginIsUnusable(existing.id)) && (await this.updateCredsIfNewer(existing.id, creds))) {
          result.updated++;
        } else {
          result.unchanged++;
        }
        continue;
      }

      const profiles = this.profiles;
      const maxOrder = profiles.reduce((m, p) => Math.max(m, p.order), -1);
      const { lastUsage: _lastUsage, ...rest } = profile;
      const id = isSafeProfileId(profile.id) && !this.get(profile.id) ? profile.id : crypto.randomUUID();
      profiles.push({ ...rest, id, order: maxOrder + 1 });
      await this.saveProfiles(profiles);
      if (creds) {
        await this.setCreds(id, creds);
      }
      result.added++;
    }
    return result;
  }

  /** True when the vault holds no login for the profile that can still be refreshed. */
  private async localLoginIsUnusable(id: string): Promise<boolean> {
    const local = await this.getCreds(id);
    return !local || !hasUsableOAuthCreds(local) || this.isRefreshTokenDead(id, local.refreshToken);
  }

  /** Persists a new display order; ids missing from `orderedIds` keep their relative order at the end. */
  async reorder(orderedIds: string[]): Promise<void> {
    const profiles = this.profiles;
    const rank = new Map(orderedIds.map((id, i) => [id, i]));
    const sorted = [...profiles].sort(
      (a, b) =>
        (rank.get(a.id) ?? orderedIds.length + a.order) -
        (rank.get(b.id) ?? orderedIds.length + b.order)
    );
    let changed = false;
    sorted.forEach((p, i) => {
      if (p.order !== i) {
        p.order = i;
        changed = true;
      }
    });
    if (changed) {
      await this.saveProfiles(profiles);
    }
  }

  async updateUsage(id: string, usage: UsageSnapshot): Promise<void> {
    const profiles = this.profiles;
    const p = profiles.find((x) => x.id === id);
    if (p) {
      p.lastUsage = usage;
      await this.saveProfiles(profiles);
    }
  }

  async clearUsageError(id: string): Promise<void> {
    const profiles = this.profiles;
    const p = profiles.find((x) => x.id === id);
    if (!p?.lastUsage || (!p.lastUsage.error && !p.lastUsage.retryAfter)) {
      return;
    }

    const next = { ...p.lastUsage };
    delete next.error;
    delete next.retryAfter;
    p.lastUsage = next;
    await this.saveProfiles(profiles);
  }

  async updateIdentity(id: string, identity: ClaudeAuthIdentity): Promise<void> {
    const profiles = this.profiles;
    const p = profiles.find((x) => x.id === id);
    if (!p) {
      return;
    }
    const next = {
      authAccountUuid: identity.accountUuid ?? p.authAccountUuid,
      authEmail: identity.email ?? p.authEmail,
      authOrgId: identity.orgId ?? p.authOrgId,
      authOrgName: identity.orgName ?? p.authOrgName,
    };
    if (
      next.authAccountUuid !== p.authAccountUuid ||
      next.authEmail !== p.authEmail ||
      next.authOrgId !== p.authOrgId ||
      next.authOrgName !== p.authOrgName
    ) {
      Object.assign(p, next);
      await this.saveProfiles(profiles);
    }
  }

  async setOAuthAccount(id: string, account: Record<string, unknown>): Promise<void> {
    const profiles = this.profiles;
    const p = profiles.find((x) => x.id === id);
    if (p && JSON.stringify(p.oauthAccount) !== JSON.stringify(account)) {
      p.oauthAccount = account;
      await this.saveProfiles(profiles);
    }
  }

  /** Remembers that the server rejected this refresh token (invalid_grant). */
  async markRefreshTokenDead(id: string, refreshToken: string): Promise<void> {
    const profiles = this.profiles;
    const p = profiles.find((x) => x.id === id);
    if (p && refreshToken) {
      p.deadRefreshTokenHash = tokenFingerprint(refreshToken);
      await this.saveProfiles(profiles);
    }
  }

  isRefreshTokenDead(id: string, refreshToken: string | undefined): boolean {
    const hash = this.get(id)?.deadRefreshTokenHash;
    return Boolean(hash && refreshToken && tokenFingerprint(refreshToken) === hash);
  }

  findByIdentity(identity: ClaudeAuthIdentity, exceptId?: string): AccountProfile | undefined {
    if (!hasIdentity(identity)) {
      return undefined;
    }
    return this.profiles.find(
      (p) => p.id !== exceptId && profileMatchesIdentity(p, identity)
    );
  }

  /** Overwrites a profile's tokens (e.g. after a refresh) and updates the subscription type. */
  async updateCreds(id: string, creds: OAuthCreds): Promise<void> {
    const previous = await this.getCreds(id);
    await this.setCreds(id, creds);
    const profiles = this.profiles;
    const p = profiles.find((x) => x.id === id);
    let changed = false;
    if (p && creds.subscriptionType && p.subscriptionType !== creds.subscriptionType) {
      p.subscriptionType = creds.subscriptionType;
      changed = true;
    }
    if (p && credentialsChanged(previous, creds)) {
      if (p.lastUsage) {
        const next = { ...p.lastUsage };
        delete next.error;
        delete next.retryAfter;
        p.lastUsage = next;
      }
      if (p.deadRefreshTokenHash && p.deadRefreshTokenHash !== tokenFingerprint(creds.refreshToken)) {
        delete p.deadRefreshTokenHash;
      }
      changed = true;
    }
    if (changed) {
      await this.saveProfiles(profiles);
    }
  }

  /** Finds a profile with matching tokens (to detect duplicates / the active one). */
  async findByTokens(creds: OAuthCreds): Promise<string | undefined> {
    for (const p of this.profiles) {
      const stored = await this.getCreds(p.id);
      if (
        stored &&
        (sameNonEmptyToken(stored.accessToken, creds.accessToken) ||
          sameNonEmptyToken(stored.refreshToken, creds.refreshToken))
      ) {
        return p.id;
      }
    }
    return undefined;
  }

  /** Stores `candidate` only when it is a newer token generation than the vault copy. */
  async updateCredsIfNewer(id: string, candidate: OAuthCreds): Promise<boolean> {
    const stored = await this.getCreds(id);
    if (!stored || shouldPreferCredentialCandidate(candidate, stored)) {
      if (!stored || credentialsChanged(stored, candidate)) {
        await this.updateCreds(id, candidate);
        return true;
      }
    }
    return false;
  }
}

function credentialsChanged(previous: OAuthCreds | null, next: OAuthCreds): boolean {
  if (!previous) {
    return true;
  }
  return (
    !sameNonEmptyToken(previous.accessToken, next.accessToken) ||
    !sameNonEmptyToken(previous.refreshToken, next.refreshToken)
  );
}
