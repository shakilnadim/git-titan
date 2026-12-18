import { useEffect, useState, type CSSProperties } from 'react';

// Author pictures by repository and email. Requests made in the same moment go to the main process together.
const images = new Map<string, string | null>();
const waiting = new Map<string, ((image: string | null | undefined) => void)[]>();
const queued = new Map<string, Set<string>>();
const watchers = new Map<string, Set<(image: string) => void>>();
let flushTimer: number | undefined;
let watchingChanges = false;

// Pictures that change on GitHub reach every row showing the author, in every repository.
function watchChanges() {
  if (watchingChanges) return;
  watchingChanges = true;
  window.titan.onAvatarChange((email, image) => {
    for (const key of images.keys()) {
      if (!key.endsWith(`\0${email}`)) continue;
      images.set(key, image);
      for (const update of watchers.get(key) ?? []) update(image);
    }
  });
}

function cacheKey(repository: string, email: string) {
  return `${repository}\0${email}`;
}

function flush() {
  flushTimer = undefined;
  for (const [repository, emails] of queued) {
    queued.delete(repository);
    const list = [...emails];
    for (let index = 0; index < list.length; index += 100) {
      const batch = list.slice(index, index + 100);
      const settle = (found: Record<string, string | null | undefined>) => {
        for (const email of batch) {
          const key = cacheKey(repository, email);
          const image = found[email];
          if (image !== undefined) images.set(key, image);
          for (const resolve of waiting.get(key) ?? []) resolve(image);
          waiting.delete(key);
        }
      };
      window.titan.avatars(repository, batch).then(settle, () => settle({}));
    }
  }
}

function requestAvatar(repository: string, email: string) {
  const key = cacheKey(repository, email);
  return new Promise<string | null | undefined>((resolve) => {
    const list = waiting.get(key);
    if (list) return void list.push(resolve);
    waiting.set(key, [resolve]);
    const emails = queued.get(repository) ?? new Set();
    emails.add(email);
    queued.set(repository, emails);
    flushTimer ??= window.setTimeout(flush, 30);
  });
}

function initials(name: string) {
  const words = name.trim().split(/\s+/).filter(Boolean);
  const letters = words.length > 1 ? [words[0], words.at(-1)!] : words;
  return letters.map((word) => [...word][0]?.toUpperCase() ?? '').join('').slice(0, 2) || '?';
}

function hue(text: string) {
  let hash = 0;
  for (const character of text) hash = (hash * 31 + character.codePointAt(0)!) >>> 0;
  return hash % 360;
}

export function Avatar({ repository, name, email, large = false }: { repository: string; name: string; email?: string; large?: boolean }) {
  const key = email ? cacheKey(repository, email.toLowerCase()) : '';
  const [image, setImage] = useState(() => key ? images.get(key) : undefined);

  useEffect(() => {
    if (!key) return;
    watchChanges();
    const list = watchers.get(key) ?? new Set();
    list.add(setImage);
    watchers.set(key, list);
    return () => {
      list.delete(setImage);
      if (!list.size) watchers.delete(key);
    };
  }, [key]);

  useEffect(() => {
    if (!email) return setImage(undefined);
    if (images.has(key)) return setImage(images.get(key));
    setImage(undefined);
    let active = true;
    let retryTimer: number | undefined;
    const load = async () => {
      const found = images.has(key) ? images.get(key) : await requestAvatar(repository, email.toLowerCase());
      if (!active) return;
      setImage(found);
      if (found === undefined) retryTimer = window.setTimeout(load, 60_000);
    };
    void load();
    return () => {
      active = false;
      window.clearTimeout(retryTimer);
    };
  }, [key, repository, email]);

  return <span className={`avatar${large ? ' large' : ''}`} aria-hidden="true"
    style={image ? undefined : { '--avatar-hue': hue(email || name) } as CSSProperties}>
    {image ? <img src={image} alt="" draggable={false} /> : initials(name)}
  </span>;
}
