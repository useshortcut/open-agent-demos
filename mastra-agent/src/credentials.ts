import { readFile, writeFile } from 'node:fs/promises';
import { ShortcutOAuthError, type ShortcutOAuth, type ShortcutOAuthTokens } from '@shortcut/client/v4';
import type { ShortcutCredentials } from '@shortcut/chat-sdk-adapter';

type Stored = { token: string; slug: string; refreshToken: string; expiresAt: string };

const REFRESH_BEFORE_MS = 5 * 60_000;

const isStored = (value: unknown): value is Stored =>
  typeof value === 'object' &&
  value !== null &&
  'token' in value &&
  typeof value.token === 'string' &&
  'slug' in value &&
  typeof value.slug === 'string' &&
  'refreshToken' in value &&
  typeof value.refreshToken === 'string' &&
  'expiresAt' in value &&
  typeof value.expiresAt === 'string';

async function load(file: string): Promise<Map<string, Stored>> {
  let text;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return new Map();
    throw error;
  }
  const parsed: unknown = JSON.parse(text);
  if (typeof parsed !== 'object' || parsed === null) throw new Error(`${file} does not hold credentials`);
  const credentials = new Map<string, Stored>();
  for (const [workspaceId, value] of Object.entries(parsed)) {
    if (!isStored(value)) throw new Error(`${file} does not hold credentials`);
    credentials.set(workspaceId, value);
  }
  return credentials;
}

/**
 * Credentials per workspace in a JSON file. Shortcut rotates the refresh token
 * on every refresh, so concurrent callers share one refresh.
 */
export async function createCredentialStore(file: string, oauth: ShortcutOAuth) {
  const all = await load(file);
  const refreshes = new Map<string, Promise<Stored>>();

  async function put(workspaceId: string, stored: Stored): Promise<Stored> {
    all.set(workspaceId, stored);
    await writeFile(file, JSON.stringify(Object.fromEntries(all), null, 2), { mode: 0o600 });
    return stored;
  }

  async function refresh(workspaceId: string, current: Stored): Promise<Stored> {
    try {
      const tokens = await oauth.refreshAccessToken(current.refreshToken);
      return await put(workspaceId, {
        token: tokens.access_token,
        slug: tokens.workspace2_slug ?? current.slug,
        refreshToken: tokens.refresh_token,
        expiresAt: tokens.access_token_expires_at,
      });
    } catch (error) {
      if (error instanceof ShortcutOAuthError) console.error('Shortcut rejected the token refresh', { workspaceId, status: error.status });
      throw error;
    }
  }

  return {
    async save(tokens: ShortcutOAuthTokens): Promise<void> {
      await put(tokens.workspace2_id, {
        token: tokens.access_token,
        slug: tokens.workspace2_slug,
        refreshToken: tokens.refresh_token,
        expiresAt: tokens.access_token_expires_at,
      });
    },

    /** The adapter's `credentials` resolver. Refreshes a token that expires within five minutes. */
    async credentials(workspaceId: string): Promise<ShortcutCredentials> {
      let stored = all.get(workspaceId);
      if (!stored) throw new Error('This workspace has not installed the agent');
      if (Date.parse(stored.expiresAt) - Date.now() < REFRESH_BEFORE_MS) {
        let pending = refreshes.get(workspaceId);
        if (!pending) {
          pending = refresh(workspaceId, stored).finally(() => refreshes.delete(workspaceId));
          refreshes.set(workspaceId, pending);
        }
        stored = await pending;
      }
      return { accessToken: stored.token, workspaceSlug: stored.slug };
    },
  };
}

