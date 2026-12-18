const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { test } = require('node:test');
const { _electron } = require('playwright');
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jJuoAAAAASUVORK5CYII=';

test('retry avatar requests after a temporary network failure', { timeout: 30_000 }, async (t) => {
  const fixture = mkdtempSync(join(tmpdir(), 'git-titan-avatars-'));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const repo = join(fixture, 'repo');
  execFileSync('git', ['init', '-q', repo]);
  execFileSync('git', ['-C', repo, '-c', 'user.name=Avatar Author', '-c', 'user.email=42+author@users.noreply.github.com',
    '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', 'Author commit']);
  const app = await _electron.launch({ args: [resolve(__dirname, '..'), `--user-data-dir=${join(fixture, 'profile')}`] });
  try {
    const page = await app.firstWindow();
    await page.clock.install();
    await app.evaluate(({ dialog, net }, { path, png }) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
      const fetch = net.fetch.bind(net);
      let attempts = 0;
      net.fetch = async (url, options) => {
        if (!url.startsWith('https://avatars.githubusercontent.com/')) return fetch(url, options);
        if (++attempts === 1) throw new Error('Temporary network failure');
        return new Response(Buffer.from(png, 'base64'), { headers: { 'Content-Type': 'image/png' } });
      };
    }, { path: repo, png });
    await page.getByRole('button', { name: 'Open repository', exact: true }).click();
    const avatar = page.locator('.commit-row .avatar');
    await avatar.waitFor();
    assert.equal(await avatar.textContent(), 'AA');
    await page.clock.runFor(500);
    await page.clock.fastForward(61_000);
    await avatar.locator('img').waitFor();
    assert.match(await avatar.locator('img').getAttribute('src'), /^data:image\/png;base64,/);
  } finally {
    await app.close();
  }
});

test('resolve private repository avatars through the signed-in GitHub CLI', { timeout: 30_000 }, async (t) => {
  const fixture = mkdtempSync(join(tmpdir(), 'git-titan-private-avatars-'));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const repo = join(fixture, 'repo');
  execFileSync('git', ['init', '-q', repo]);
  const git = (...args) => execFileSync('git', ['-C', repo, ...args]);
  git('-c', 'user.name=Private Author', '-c', 'user.email=author@example.test', '-c', 'commit.gpgsign=false',
    'commit', '--allow-empty', '-qm', 'Private commit');
  git('remote', 'add', 'origin', 'https://github.com/example/private.git');
  git('config', 'remote.origin.skipFetchAll', 'true');
  const profile = join(fixture, 'profile');
  mkdirSync(profile);
  writeFileSync(join(profile, 'avatars.json'), JSON.stringify({
    ['missing\0example/private\0author@example.test']: { image: null, checked: Date.now() },
  }));
  const app = await _electron.launch({ args: [resolve(__dirname, '..'), `--user-data-dir=${profile}`] });
  try {
    const page = await app.firstWindow();
    await app.evaluate(({ dialog, net, app }, { path, png }) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
      const fetch = net.fetch.bind(net);
      net.fetch = async (url, options) => {
        if (url.startsWith('https://api.github.com/')) return new Response(null, { status: 404 });
        if (url.startsWith('https://avatars.githubusercontent.com/')) {
          return new Response(Buffer.from(png, 'base64'), { headers: { 'Content-Type': 'image/png' } });
        }
        return fetch(url, options);
      };
      const commands = process.mainModule.require(`${app.getAppPath()}/dist-electron/electron/commands.cjs`);
      const exec = commands.exec;
      commands.exec = (command, args, options, encoding) => {
        if (command !== 'gh') return exec(command, args, options, encoding);
        if (args[0] === 'pr') return Promise.resolve({ stdout: '[]' });
        if (args.join(' ') !== 'api --hostname github.com repos/example/private/commits?author=author%40example.test&per_page=1'
          || options.env.GH_PROMPT_DISABLED !== '1') return Promise.reject(new Error('Unexpected CLI request'));
        return Promise.resolve({ stdout: JSON.stringify([{ author: { avatar_url: 'https://avatars.githubusercontent.com/u/42' } }]) });
      };
    }, { path: repo, png });
    await page.getByRole('button', { name: 'Open repository', exact: true }).click();
    const image = page.locator('.commit-row .avatar img');
    await image.waitFor();
    assert.equal(await image.getAttribute('src'), `data:image/png;base64,${png}`);
  } finally {
    await app.close();
  }
});
