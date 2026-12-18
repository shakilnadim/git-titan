import { app, net } from 'electron';
import { readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { exec, withCommandHistory } from './commands.cjs';

// Author pictures from GitHub, cached on disk as data URLs so the page can show them under its CSP.
// source, etag and modified let a cached picture be checked again cheaply: GitHub answers 304 when it has not changed.
type CacheEntry = { image: string | null; checked: number; source?: string; etag?: string; modified?: string };
type Download = { image: string; source: string; etag?: string; modified?: string };
type GitHubCommit = { author?: { avatar_url?: unknown } | null };

const day = 86_400_000;
// A cached picture is shown at once and checked against GitHub in the background once it is this old.
const checkAfter = day;
const missingFor = day;
const imageSize = 64;
const imageLimit = 256 * 1024;
const requestTimeout = 10_000;
const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'Git-Titan' };

let cache: Map<string, CacheEntry> | undefined;
let saveTimer: NodeJS.Timeout | undefined;
let rateLimitedUntil = 0;
const pending = new Map<string, Promise<string | null | undefined>>();
const checking = new Set<string>();
let changed: ((email: string, image: string) => void) | undefined;

// Called when a background check finds that an author's picture changed.
export function onAvatarChange(listener: (email: string, image: string) => void) {
  changed = listener;
}

function cacheFile() {
  return join(app.getPath('userData'), 'avatars.json');
}

function entries() {
  if (cache) return cache;
  cache = new Map();
  try {
    const saved = JSON.parse(readFileSync(cacheFile(), 'utf8'));
    for (const [key, value] of Object.entries(saved ?? {})) {
      const entry = value as Partial<CacheEntry>;
      // Earlier versions cached inaccessible private repositories as missing avatars.
      if (typeof entry?.checked !== 'number' || key.startsWith('missing\0')) continue;
      if (entry.image === null || (typeof entry.image === 'string' && entry.image.startsWith('data:image/'))) {
        cache.set(key, { image: entry.image, checked: entry.checked,
          source: typeof entry.source === 'string' && entry.source.startsWith('https://') ? entry.source : undefined,
          etag: typeof entry.etag === 'string' ? entry.etag : undefined,
          modified: typeof entry.modified === 'string' ? entry.modified : undefined });
      }
    }
  } catch {
    // Start with an empty cache.
  }
  return cache;
}

function save() {
  clearTimeout(saveTimer);
  saveTimer = undefined;
  try {
    writeFileSync(cacheFile(), JSON.stringify(Object.fromEntries(entries())), { mode: 0o600 });
  } catch {
    // The cache is rebuilt next time.
  }
}

let savesOnQuit = false;

function scheduleSave() {
  if (!savesOnQuit) {
    savesOnQuit = true;
    app.on('will-quit', () => { if (saveTimer) save(); });
  }
  if (!saveTimer) saveTimer = setTimeout(save, 1_000);
}

// GitHub no-reply addresses name the account, so they need no lookup.
function noreplyAvatar(email: string) {
  const match = /^(?:(\d+)\+)?([a-z\d](?:[a-z\d-]{0,38}))@users\.noreply\.github\.com$/i.exec(email);
  if (!match) return;
  return match[1] ? `https://avatars.githubusercontent.com/u/${match[1]}` : `https://github.com/${match[2]}.png`;
}

async function authenticatedCommits(endpoint: string): Promise<GitHubCommit[] | undefined> {
  const env: NodeJS.ProcessEnv = { ...process.env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' };
  // Finder does not inherit the Homebrew PATH from the user's shell.
  if (process.platform === 'darwin') env.PATH = [process.env.PATH, '/opt/homebrew/bin', '/usr/local/bin'].filter(Boolean).join(delimiter);
  try {
    const { stdout } = await withCommandHistory(false, () => exec('gh', ['api', '--hostname', 'github.com', endpoint], {
      env, windowsHide: true, timeout: requestTimeout, maxBuffer: 1024 * 1024,
    }));
    return JSON.parse(stdout) as GitHubCommit[];
  } catch {
    // The CLI may be absent or signed out, or the account may lack access to the repository.
  }
}

// The avatar URL GitHub shows for the author's commits in one of the repositories, null when there is none,
// or undefined when GitHub could not be asked.
async function lookupAvatar(email: string, slugs: readonly string[]): Promise<string | null | undefined> {
  let failed = false;
  for (const slug of slugs) {
    const endpoint = `repos/${slug}/commits?author=${encodeURIComponent(email)}&per_page=1`;
    let commits: GitHubCommit[] | undefined;
    if (Date.now() >= rateLimitedUntil) {
      const response = await net.fetch(`https://api.github.com/${endpoint}`, {
        headers, signal: AbortSignal.timeout(requestTimeout),
      }).catch(() => undefined);
      if (response?.ok) commits = await response.json() as GitHubCommit[];
      if (response?.status === 429 || (response?.status === 403 && response.headers.get('x-ratelimit-remaining') === '0')) {
        const reset = Number(response.headers.get('x-ratelimit-reset'));
        rateLimitedUntil = reset > 0 ? reset * 1000 : Date.now() + 60 * 60 * 1000;
      }
    }
    commits ??= await authenticatedCommits(endpoint);
    if (!Array.isArray(commits)) {
      failed = true;
      continue;
    }
    const [commit] = commits;
    const url = commit?.author?.avatar_url;
    if (typeof url === 'string' && url.startsWith('https://avatars.githubusercontent.com/')) return url;
  }
  return failed ? undefined : null;
}

// The picture at address: 'unchanged' when it still matches the cached copy, null when there is none, undefined on failure.
async function download(address: string, cached?: Pick<CacheEntry, 'etag' | 'modified'>): Promise<Download | 'unchanged' | null | undefined> {
  const url = new URL(address);
  if (url.hostname !== 'avatars.githubusercontent.com' || !url.searchParams.has('s')) {
    url.searchParams.set(url.hostname === 'github.com' ? 'size' : 's', String(imageSize));
  }
  const request: Record<string, string> = { 'User-Agent': headers['User-Agent'] };
  if (cached?.etag) request['If-None-Match'] = cached.etag;
  else if (cached?.modified) request['If-Modified-Since'] = cached.modified;
  const response = await net.fetch(url.href, { headers: request, signal: AbortSignal.timeout(requestTimeout) });
  if (response.status === 304) return 'unchanged';
  if (response.status === 404) return null;
  const type = response.headers.get('content-type')?.split(';')[0].trim();
  if (!response.ok || !type?.startsWith('image/')) return undefined;
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > imageLimit) return null;
  // github.com/<user>.png redirects to the picture itself; check that address next time.
  const source = response.url && new URL(response.url).hostname === 'avatars.githubusercontent.com' ? response.url : url.href;
  return { image: `data:${type};base64,${bytes.toString('base64')}`, source,
    etag: response.headers.get('etag') ?? undefined, modified: response.headers.get('last-modified') ?? undefined };
}

// Look the author up and download their picture: null when there is none, undefined when GitHub could not be asked.
async function fetchAvatar(email: string, direct: string | undefined, slugs: readonly string[]) {
  const url = direct ?? await lookupAvatar(email, slugs).catch(() => undefined);
  if (!url) return url === null ? null : undefined;
  const result = await download(url).catch(() => undefined);
  return result === 'unchanged' ? undefined : result;
}

function store(key: string, entry: CacheEntry) {
  entries().set(key, entry);
  scheduleSave();
}

// Check a cached picture against GitHub without holding up the caller.
function checkInBackground(email: string, found: string, hit: CacheEntry & { image: string }, direct: string | undefined, slugs: readonly string[]) {
  if (checking.has(found)) return;
  checking.add(found);
  void (async () => {
    const result = hit.source ? await download(hit.source, hit).catch(() => undefined) : await fetchAvatar(email, direct, slugs);
    if (result === 'unchanged') return store(found, { ...hit, checked: Date.now() });
    // Keep showing the cached picture when GitHub has none now or cannot be reached; try again later.
    if (!result) {
      if (result === null) store(found, { ...hit, checked: Date.now() });
      return;
    }
    store(found, { image: result.image, checked: Date.now(), source: result.source, etag: result.etag, modified: result.modified });
    if (result.image !== hit.image) changed?.(email, result.image);
  })().catch(() => {}).finally(() => checking.delete(found));
}

export function avatarFor(rawEmail: string, slugs: readonly string[] | undefined): Promise<string | null | undefined> {
  const email = rawEmail.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+$/.test(email)) return Promise.resolve(null);
  const direct = noreplyAvatar(email);
  if (!direct && slugs === undefined) return Promise.resolve(undefined);
  slugs ??= [];
  if (!direct && !slugs.length) return Promise.resolve(null);
  // A miss only holds for the repositories that were asked.
  const found = `found\0${email}`;
  const missing = `missing-v2\0${direct ? '' : [...slugs].sort().join(',')}\0${email}`;
  const now = Date.now();
  const hit = entries().get(found);
  if (hit?.image) {
    if (now - hit.checked >= checkAfter) checkInBackground(email, found, { ...hit, image: hit.image }, direct, slugs);
    return Promise.resolve(hit.image);
  }
  const miss = entries().get(missing);
  if (miss && now - miss.checked < missingFor) return Promise.resolve(null);

  const key = `${missing}\0${found}`;
  const running = pending.get(key);
  if (running) return running;
  const request = (async () => {
    const result = await fetchAvatar(email, direct, slugs);
    if (result === undefined) return undefined;
    if (!result) {
      store(missing, { image: null, checked: Date.now() });
      return null;
    }
    entries().delete(missing);
    store(found, { image: result.image, checked: Date.now(), source: result.source, etag: result.etag, modified: result.modified });
    return result.image;
  })().finally(() => pending.delete(key));
  pending.set(key, request);
  return request;
}
