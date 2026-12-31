const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { mkdtempSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { delimiter, join, resolve } = require('node:path');
const { test } = require('node:test');
const { _electron } = require('playwright');

async function expandFolder(scope, name, timeout) {
  const folder = scope.getByRole('button', { name, exact: true });
  await folder.waitFor({ timeout });
  if (await folder.getAttribute('aria-expanded') === 'false') await folder.click();
  await folder.and(scope.locator('[aria-expanded="true"]')).waitFor();
}

async function copyBranchName(app, label) {
  await app.evaluate(({ Menu, clipboard }) => {
    const popup = Menu.prototype.popup;
    globalThis.copiedBranchName = new Promise((resolve) => {
      Menu.prototype.popup = function () {
        Menu.prototype.popup = popup;
        const writeText = clipboard.writeText;
        let copied;
        clipboard.writeText = (text) => { copied = text; };
        try { this.getMenuItemById('copy-branch-name')?.click(); } finally { clipboard.writeText = writeText; }
        resolve(copied);
      };
    });
  });
  await label.click({ button: 'right' });
  return app.evaluate(() => globalThis.copiedBranchName);
}

async function dragDivider(divider, x, y) {
  await divider.scrollIntoViewIfNeeded();
  const box = await divider.boundingBox();
  const startX = box.x + box.width / 2;
  const startY = box.y + box.height / 2;
  const { mouse } = divider.page();
  await mouse.move(startX, startY);
  await mouse.down();
  await mouse.move(startX + x, startY + y, { steps: 4 });
  const dragging = divider.and(divider.page().locator('[data-dragging]'));
  await dragging.waitFor();
  // Give Chromium time to deliver the final coalesced pointer movement.
  await divider.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await mouse.up();
  await dragging.waitFor({ state: 'detached' });
  await divider.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

test('show platform search shortcuts and open each search mode from the keyboard', { timeout: 30_000 }, async (t) => {
  const fixture = mkdtempSync(join(tmpdir(), 'git-titan-search-shortcuts-'));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const repo = join(fixture, 'repo');
  execFileSync('git', ['init', '-q', repo]);
  const app = await _electron.launch({ args: [resolve(__dirname, '..'), `--user-data-dir=${join(fixture, 'profile')}`] });
  try {
    const page = await app.firstWindow();
    await app.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
    }, repo);
    await page.getByRole('button', { name: 'Open repository', exact: true }).click();
    const isMac = process.platform === 'darwin';
    const trigger = page.getByRole('button', { name: 'Search', exact: true });
    await trigger.waitFor();
    assert.equal(await trigger.locator('kbd').textContent(), isMac ? '⌘K' : 'Ctrl+K');
    assert.equal(await trigger.getAttribute('aria-keyshortcuts'), isMac ? 'Meta+K' : 'Control+K');
    await page.keyboard.press(isMac ? 'Meta+k' : 'Control+k');
    const search = page.getByRole('dialog', { name: 'Search repository' });
    const modes = [
      [2, 'Commit messages', 'Text in a commit message'],
      [3, 'File history', 'File name or repository-relative path'],
      [1, 'Commit SHA', 'Full or abbreviated SHA'],
    ];
    for (const [number, name] of modes) {
      const mode = search.getByRole('button', { name, exact: true });
      assert.equal(await mode.locator('kbd').textContent(), `${isMac ? '⌥' : 'Alt+'}${number}`);
      assert.equal(await mode.getAttribute('aria-keyshortcuts'), `Alt+${number}`);
      await page.keyboard.press(`Alt+${number}`);
      assert.equal(await mode.getAttribute('aria-pressed'), 'true');
    }
    for (const [number, name, placeholder] of modes) {
      await page.keyboard.press('Escape');
      await search.waitFor({ state: 'hidden' });
      await page.keyboard.press(`Alt+${number}`);
      await search.getByRole('button', { name, exact: true, pressed: true }).waitFor();
      await search.getByRole('searchbox', { name: placeholder }).and(page.locator(':focus')).waitFor();
    }
  } finally {
    await app.close();
  }
});

test('search the active repository by SHA, message and file history', { timeout: 30_000 }, async (t) => {
  const fixture = mkdtempSync(join(tmpdir(), 'git-titan-search-'));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const repo = join(fixture, 'search fixture');
  const other = join(fixture, 'other fixture');
  mkdirSync(repo);
  mkdirSync(other);
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  git('init', '-qb', 'main');
  execFileSync('git', ['-C', other, 'init', '-qb', 'main']);
  git('config', 'user.name', 'Titan Test');
  git('config', 'user.email', 'titan@example.test');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'core.autocrlf', 'false');
  writeFileSync(join(repo, 'first name.txt'), 'An old line\n');
  writeFileSync(join(repo, 'unrelated.txt'), 'An unrelated line\n');
  git('add', '.');
  git('commit', '-qm', 'Add the archive', '-m', 'Searchable text in the commit body');
  const oldSha = git('rev-parse', 'HEAD');
  git('mv', 'first name.txt', 'current name.txt');
  git('commit', '-qm', 'Rename the archive');
  const renameSha = git('rev-parse', 'HEAD');
  const newer = Array.from({ length: 301 }, (_, index) => {
    const subject = `Newer commit ${index}`;
    const from = index === 0 ? `from ${renameSha}\n` : '';
    return `commit refs/heads/main\ncommitter Titan Test <titan@example.test> ${1_800_000_000 + index} +0000\ndata ${subject.length}\n${subject}\n${from}\n`;
  }).join('');
  execFileSync('git', ['-C', repo, 'fast-import', '--quiet'], { input: newer });
  git('switch', '-qc', 'file-update');
  writeFileSync(join(repo, 'current name.txt'), 'An old line\nA merged line\n');
  git('commit', '-qam', 'Update the archive');
  git('switch', '-q', 'main');
  git('merge', '-q', '--no-ff', '-m', 'Merge file update', 'file-update');

  const app = await _electron.launch({ args: [resolve(__dirname, '..'), `--user-data-dir=${join(fixture, 'profile')}`] });
  try {
    const page = await app.firstWindow();
    await app.evaluate(({ dialog }, folders) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folders.shift()] });
    }, [repo, other]);
    const search = page.getByRole('dialog', { name: 'Search repository' });
    await page.getByRole('button', { name: 'Open repository', exact: true }).waitFor();
    await page.keyboard.press('Control+k');
    await search.getByText('Open a repository to search its commits and file history.').waitFor();
    await page.keyboard.press('Escape');
    await search.waitFor({ state: 'hidden' });
    await page.getByRole('button', { name: 'Open repository', exact: true }).click();
    await page.getByRole('button', { name: /Newer commit 300/ }).waitFor();
    assert.equal(await page.getByRole('button', { name: /Add the archive/ }).count(), 0);

    await page.keyboard.press('Control+k');
    const sha = search.getByRole('searchbox', { name: 'Full or abbreviated SHA' });
    await sha.fill(oldSha.slice(0, 10).toUpperCase());
    await sha.press('Enter');
    await search.getByRole('button', { name: /Add the archive/ }).waitFor();
    await sha.press('ArrowDown');
    await page.keyboard.press('Enter');
    const inspector = page.getByRole('complementary', { name: 'Commit details' });
    await inspector.getByRole('heading', { name: 'Add the archive' }).waitFor();
    const oldFile = inspector.getByRole('button', { name: /first name\.txt/ });
    await oldFile.click();
    const diff = page.getByRole('region', { name: 'Diff viewer' });
    await diff.getByText('+An old line', { exact: true }).waitFor();

    async function chooseFileHistory(file) {
      await app.evaluate(({ Menu }) => {
        const popup = Menu.prototype.popup;
        Menu.prototype.popup = function () {
          Menu.prototype.popup = popup;
          const item = this.getMenuItemById('file-history');
          globalThis.fileHistoryMenuLabel = item?.label;
          item?.click();
        };
      });
      await file.click({ button: 'right' });
    }

    const fileHistory = page.getByRole('complementary', { name: 'File history' });
    const historyDiff = page.getByRole('region', { name: 'File history diff' });
    await chooseFileHistory(oldFile);
    await fileHistory.getByRole('button', { name: /Add the archive/, pressed: true }).waitFor();
    await historyDiff.getByText('+An old line', { exact: true }).waitFor();
    assert.equal(await app.evaluate(() => globalThis.fileHistoryMenuLabel), 'File history');
    assert.equal(await fileHistory.getByRole('button', { name: /Merge file update/ }).count(), 0);
    await historyDiff.getByRole('button', { name: 'Close file history' }).click();

    await page.keyboard.press('Control+k');
    await page.keyboard.press('Alt+2');
    const messages = search.getByRole('searchbox', { name: 'Text in a commit message' });
    assert.equal(await messages.evaluate((element) => element === document.activeElement), true);
    await messages.fill('SEARCHABLE TEXT IN THE COMMIT BODY');
    await messages.press('Enter');
    await search.getByRole('button', { name: /Add the archive/ }).waitFor();
    await page.keyboard.press('Alt+3');
    await search.getByRole('searchbox', { name: 'File name or repository-relative path' }).waitFor();
    await page.keyboard.press('Alt+1');
    await sha.waitFor();
    await page.keyboard.press('Alt+3');
    await search.getByRole('searchbox', { name: 'File name or repository-relative path' }).fill('current name');
    await search.getByRole('button', { name: 'current name.txt', exact: true }).click();
    await search.waitFor({ state: 'hidden' });
    await fileHistory.getByRole('button', { name: /Merge file update/, pressed: true }).waitFor();
    await app.evaluate(({ Menu, clipboard }) => {
      const popup = Menu.prototype.popup;
      globalThis.fileHistoryCopy = new Promise((resolve) => {
        Menu.prototype.popup = function () {
          Menu.prototype.popup = popup;
          const item = this.getMenuItemById('copy-commit-sha');
          const writeText = clipboard.writeText;
          let copied;
          clipboard.writeText = (value) => { copied = value; };
          try {
            item?.click();
            resolve({ label: item?.label, copied });
          } finally {
            clipboard.writeText = writeText;
          }
        };
      });
    });
    await fileHistory.getByRole('button', { name: /Rename the archive/, pressed: false }).click({ button: 'right' });
    assert.deepEqual(await app.evaluate(() => globalThis.fileHistoryCopy), { label: 'Copy commit SHA', copied: renameSha });
    await fileHistory.getByRole('button', { name: /Merge file update/, pressed: true }).waitFor();
    const divider = page.getByRole('separator', { name: 'Resize file history' });
    const initialWidth = (await fileHistory.boundingBox()).width;
    await dragDivider(divider, -60, 0);
    assert.ok((await fileHistory.boundingBox()).width < initialWidth);
    const draggedWidth = (await fileHistory.boundingBox()).width;
    await divider.press('ArrowRight');
    const resizedWidth = (await fileHistory.boundingBox()).width;
    assert.equal(resizedWidth, draggedWidth + 10);
    await historyDiff.getByText('+A merged line', { exact: true }).waitFor();
    await fileHistory.getByRole('button', { name: /Update the archive/ }).waitFor();
    await fileHistory.getByRole('button', { name: /Add the archive/ }).click();
    await historyDiff.getByText('+An old line', { exact: true }).waitFor();
    assert.equal(await historyDiff.getByText('+An unrelated line', { exact: true }).count(), 0);
    await fileHistory.getByRole('button', { name: /Rename the archive/ }).click();
    await historyDiff.getByText('rename to current name.txt', { exact: true }).waitFor();
    await historyDiff.getByRole('button', { name: 'Close file history' }).click();
    await diff.getByText('+An old line', { exact: true }).waitFor();

    await page.keyboard.press('Control+k');
    await search.waitFor();
    await page.keyboard.press('Alt+3');
    await search.getByRole('searchbox', { name: 'File name or repository-relative path' }).fill('current name');
    await search.getByRole('button', { name: 'current name.txt', exact: true }).click();
    await fileHistory.waitFor();
    assert.equal((await fileHistory.boundingBox()).width, resizedWidth);
    await historyDiff.getByRole('button', { name: 'Close file history' }).click();

    await diff.getByRole('button', { name: 'Close diff' }).click();
    writeFileSync(join(repo, 'current name.txt'), 'A working copy edit\n');
    writeFileSync(join(repo, 'untracked.txt'), 'No commits yet\n');
    await page.getByRole('button', { name: 'Local Changes', exact: true }).click();
    const local = page.getByRole('complementary', { name: 'Local changes' });
    await chooseFileHistory(local.locator('button.file').filter({ hasText: 'current name.txt' }));
    await fileHistory.getByRole('button', { name: /Merge file update/, pressed: true }).waitFor();
    await historyDiff.getByRole('button', { name: 'Close file history' }).click();
    await chooseFileHistory(local.locator('button.file').filter({ hasText: 'untracked.txt' }));
    await historyDiff.getByText('No commits found for this file.').waitFor();
    await historyDiff.getByRole('button', { name: 'Close file history' }).click();

    await page.getByRole('button', { name: 'Open repository', exact: true }).click();
    await page.getByRole('button', { name: 'other fixture', exact: true, pressed: true }).waitFor();
    await page.getByRole('button', { name: 'Search', exact: true }).click();
    await sha.fill(oldSha);
    await sha.press('Enter');
    await search.getByText('No matching commits.').waitFor();
  } finally {
    await app.close();
  }
});

test('initialize a folder that is not a repository when it is opened', { timeout: 30_000 }, async (t) => {
  const fixture = mkdtempSync(join(tmpdir(), 'git-titan-init-'));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const folder = join(fixture, 'plain folder');
  mkdirSync(folder);
  writeFileSync(join(folder, 'notes.txt'), 'Notes\n');
  mkdirSync(join(folder, 'docs', 'guide'), { recursive: true });
  writeFileSync(join(folder, 'docs', 'guide', 'intro.md'), 'Intro\n');
  const app = await _electron.launch({ args: [resolve(__dirname, '..'), `--user-data-dir=${join(fixture, 'profile')}`] });
  try {
    const page = await app.firstWindow();
    await app.evaluate(({ dialog }, path) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] }); }, folder);
    await page.getByRole('button', { name: 'Open repository', exact: true }).click();
    await page.getByText('Initialized a new Git repository in this folder.', { exact: true }).waitFor();
    await page.getByRole('complementary', { name: 'Local changes' }).getByText('notes.txt', { exact: true }).waitFor();
    assert.equal(await page.getByRole('alert').count(), 0);
    assert.equal(realpathSync(execFileSync('git', ['-C', folder, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim()), realpathSync(folder));

    // The file menu copies the path relative to the repository, or just the name.
    const copied = async (id) => {
      await app.evaluate(({ Menu, clipboard }, id) => {
        const popup = Menu.prototype.popup;
        globalThis.copiedFromMenu = new Promise((resolve) => {
          Menu.prototype.popup = function () {
            Menu.prototype.popup = popup;
            const writeText = clipboard.writeText;
            clipboard.writeText = resolve;
            try { this.getMenuItemById(id).click(); } finally { clipboard.writeText = writeText; }
          };
        });
      }, id);
      await page.getByRole('complementary', { name: 'Local changes' }).locator('button.file').filter({ hasText: 'intro.md' }).click({ button: 'right' });
      return app.evaluate(() => globalThis.copiedFromMenu);
    };
    assert.equal(await copied('copy-file-path'), 'docs/guide/intro.md');
    assert.equal(await copied('copy-file-name'), 'intro.md');
  } finally {
    await app.close();
  }
});

test('show action commands in each repository tab’s footer history', { timeout: 30_000 }, async (t) => {
  const fixture = mkdtempSync(join(tmpdir(), 'git-titan-commands-'));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const invalid = join(fixture, 'not a repository');
  const repo = join(fixture, 'repo with spaces');
  const otherRepo = join(fixture, 'other repo');
  const otherFolder = join(otherRepo, 'nested folder');
  mkdirSync(invalid);
  // A .git file pointing nowhere is an error, not a folder to initialize.
  writeFileSync(join(invalid, '.git'), `gitdir: ${join(fixture, 'missing')}\n`);
  mkdirSync(repo);
  mkdirSync(otherFolder, { recursive: true });
  execFileSync('git', ['-C', repo, 'init', '-qb', 'main']);
  execFileSync('git', ['-C', otherRepo, 'init', '-qb', 'main']);
  execFileSync('git', ['-C', repo, '-c', 'user.name=Titan Test', '-c', 'user.email=titan@example.test',
    '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', 'Initial fixture']);
  const note = join(repo, 'note.txt');
  writeFileSync(note, 'One\n');
  writeFileSync(join(otherFolder, 'other.txt'), 'Other repository\n');

  const app = await _electron.launch({ args: [resolve(__dirname, '..'), `--user-data-dir=${join(fixture, 'profile')}`] });
  try {
    const page = await app.firstWindow();
    await app.evaluate(({ dialog }, folders) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folders.shift()] });
    }, [invalid, repo, otherFolder]);
    const toggle = page.getByRole('button', { name: 'Command history', exact: true });
    const history = page.getByRole('region', { name: 'Command history' });
    const output = history.getByRole('region', { name: 'Command output' });
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
    await page.getByRole('button', { name: 'Open repository', exact: true }).click();
    await page.getByRole('alert').filter({ hasText: /not a git repository/i }).waitFor();

    await toggle.click();
    await output.getByText('Standard error', { exact: true }).waitFor();
    await output.getByText(/fatal: not a git repository/i).waitFor();
    const failed = history.getByRole('button', { name: /rev-parse.*Exit 128/ });
    const clear = history.getByRole('button', { name: 'Clear history', exact: true });
    assert.ok((await history.boundingBox()).y < (await toggle.boundingBox()).y);
    await page.keyboard.press('Tab');
    assert.equal(await clear.evaluate((button) => button === document.activeElement), true);
    await page.keyboard.press('Tab');
    assert.equal(await failed.evaluate((button) => button === document.activeElement), true);
    const resize = page.getByRole('separator', { name: 'Resize command history' });
    const initialHeight = (await history.boundingBox()).height;
    await dragDivider(resize, 0, -55);
    await page.waitForFunction((height) => document.getElementById('command-history')?.getBoundingClientRect().height > height, initialHeight);
    const grownHeight = (await history.boundingBox()).height;
    await resize.press('ArrowDown');
    await page.waitForFunction((height) => document.getElementById('command-history')?.getBoundingClientRect().height < height, grownHeight);
    const savedHeight = (await history.boundingBox()).height;

    await page.getByRole('button', { name: 'Open repository', exact: true }).click();
    await page.getByRole('button', { name: 'repo with spaces', exact: true, pressed: true }).waitFor();
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
    await toggle.click();
    const successful = history.getByRole('button', { name: /repo with spaces.*rev-parse.*--show-toplevel.*Exit 0/ }).first();
    await successful.click();
    assert.equal((await history.boundingBox()).height, savedHeight);
    await output.getByText('Standard output', { exact: true }).waitFor();
    assert.ok((await output.locator('pre').textContent()).trim().endsWith('/repo with spaces'));
    assert.equal(await failed.count(), 0);

    const localRow = page.getByRole('button', { name: 'Local Changes', exact: true });
    await localRow.getByText('+1', { exact: true }).waitFor();
    assert.equal(await localRow.getAttribute('aria-pressed'), 'true');
    assert.equal(await page.getByRole('complementary', { name: 'Local changes' }).isVisible(), true);
    writeFileSync(note, 'One\nTwo\n');
    await localRow.getByText('+2', { exact: true }).waitFor({ timeout: 10_000 });
    const background = history.getByRole('button', { name: / --numstat | status --porcelain| stash list | show -s / });
    assert.equal(await background.count(), 0);

    await localRow.click();
    const local = page.getByRole('complementary', { name: 'Local changes' });
    await local.getByRole('button', { name: /note\.txt/, exact: false }).first().click();
    await history.getByRole('button', { name: /diff .*--no-index .*note\.txt.*Exit 1/ }).waitFor();
    // Opening the diff checks the file's status, and Refresh records a second check.
    const statusChecks = history.getByRole('button', { name: /status --porcelain.*Exit 0/ });
    assert.equal(await statusChecks.count(), 1);
    await local.getByRole('button', { name: 'Refresh', exact: true }).click();
    await statusChecks.nth(1).waitFor();
    assert.equal(await statusChecks.count(), 2);
    await local.getByRole('button', { name: 'Stage note.txt', exact: true }).click();
    const stage = history.getByRole('button', { name: / add --all -- note\.txt.*Exit 0/ });
    await stage.waitFor();
    await local.getByRole('button', { name: 'Unstage note.txt', exact: true }).click();
    const unstage = history.getByRole('button', { name: / reset --quiet -- note\.txt.*Exit 0/ });
    await unstage.click();
    await output.getByText('No output.', { exact: true }).waitFor();
    await page.getByRole('button', { name: /Initial fixture/ }).click();
    await history.getByRole('button', { name: /show -s .*Exit 0/ }).waitFor();
    const sha = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    await app.evaluate(({ clipboard }) => {
      clipboard.writeText = (text) => { globalThis.copiedCommitSha = text; };
    });
    const copySha = page.getByRole('complementary', { name: 'Commit details' }).getByRole('button', { name: 'Copy commit SHA' });
    assert.equal(await copySha.textContent(), sha.slice(0, 7));
    await copySha.click();
    await page.getByRole('status').filter({ hasText: 'Commit SHA copied.' }).waitFor();
    assert.equal(await app.evaluate(() => globalThis.copiedCommitSha), sha);

    await page.getByRole('button', { name: 'Open repository', exact: true }).click();
    await page.getByRole('button', { name: 'other repo', exact: true, pressed: true }).waitFor();
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
    await toggle.click();
    const otherRootCheck = history.getByRole('button', { name: /other repo.*nested folder.*rev-parse.*--show-toplevel.*Exit 0/ });
    await otherRootCheck.click();
    await output.getByText('Standard output', { exact: true }).waitFor();
    assert.ok((await output.locator('pre').textContent()).trim().endsWith('/other repo'));
    assert.equal(await stage.count(), 0);
    assert.equal(await unstage.count(), 0);
    assert.equal(await successful.count(), 0);

    await localRow.click();
    await local.getByRole('button', { name: 'Stage All', exact: true }).click();
    const bulkStage = history.getByRole('button', { name: / add --all .*Exit 0/ });
    await bulkStage.waitFor();
    await local.getByRole('button', { name: 'Unstage All', exact: true }).click();
    const bulkUnstage = history.getByRole('button', { name: / reset --quiet --pathspec-from-file=-.*Exit 0/ });
    await bulkUnstage.waitFor();
    await clear.click();
    await history.getByText('No commands to show.', { exact: true }).waitFor();
    assert.equal(await output.count(), 0);
    assert.equal(await clear.isDisabled(), true);
    await toggle.click();
    await history.waitFor({ state: 'hidden' });

    await page.getByRole('button', { name: 'repo with spaces', exact: true }).click();
    await stage.waitFor();
    await unstage.waitFor();
    assert.equal(await otherRootCheck.count(), 0);
    assert.equal(await bulkUnstage.count(), 0);
    await toggle.click();
    await history.waitFor({ state: 'hidden' });
    await toggle.click();
    await stage.waitFor();
    await unstage.waitFor();

    await page.getByRole('button', { name: 'other repo', exact: true }).click();
    await toggle.click();
    await history.getByText('No commands to show.', { exact: true }).waitFor();
    await local.getByRole('button', { name: 'Refresh', exact: true }).click();
    await history.getByRole('button', { name: /status --porcelain.*Exit 0/ }).waitFor();
    assert.equal(await bulkUnstage.count(), 0);
  } finally {
    await app.close();
  }
});

test('open, edit and restore a WSL repository tab', { timeout: 60_000 }, async (t) => {
  if (process.platform !== 'win32') return t.skip('WSL is a Windows feature.');
  const wsl = (...args) => execFileSync('wsl.exe', ['--cd', '/', '--exec', ...args], {
    encoding: 'utf8', timeout: 15_000, stdio: ['ignore', 'pipe', 'pipe'],
  }).trimEnd();
  let defaultFolder;
  try {
    wsl('git', '--version');
    defaultFolder = execFileSync('wsl.exe', ['--cd', '~', '--exec', 'wslpath', '-w', '.'], {
      encoding: 'utf8', timeout: 15_000, stdio: ['ignore', 'pipe', 'pipe'],
    }).trimEnd();
  } catch {
    return t.skip('The default WSL distro with Git is unavailable.');
  }
  const root = wsl('mktemp', '-d', '/tmp/git-titan-wsl.XXXXXXXX');
  assert.match(root, /^\/tmp\/git-titan-wsl\.[A-Za-z0-9]+$/);
  t.after(() => wsl('rm', '-r', '--', root));
  const profile = mkdtempSync(join(tmpdir(), 'git-titan-wsl-profile-'));
  t.after(() => rmSync(profile, { recursive: true, force: true }));
  const repo = `${root}/Ubuntu project`;
  const git = (...args) => wsl('git', '-C', repo, ...args);
  wsl('mkdir', '--', repo);
  git('init', '-qb', 'main');
  git('config', 'user.email', 'titan@example.test');
  git('config', 'user.name', 'Titan Test');
  git('config', 'commit.gpgsign', 'false');
  const unc = wsl('wslpath', '-w', repo);
  writeFileSync(join(unc, 'notes with space.txt'), 'Saved in the Linux filesystem\n');

  const launch = () => _electron.launch({ args: [resolve(__dirname, '..'), `--user-data-dir=${profile}`] });
  const app = await launch();
  try {
    const page = await app.firstWindow();
    await app.evaluate(({ dialog }, folder) => {
      dialog.showOpenDialog = async (_owner, options) => {
        globalThis.wslPickerOptions = options;
        return { canceled: false, filePaths: [folder] };
      };
    }, unc.replace(/^\\\\wsl\.localhost\\/i, '\\\\wsl$\\'));
    await page.getByRole('button', { name: 'Open WSL repository', exact: true }).click();
    const badge = page.getByText('WSL', { exact: true });
    const error = page.getByRole('alert');
    await badge.or(error).waitFor();
    assert.equal(await error.isVisible(), false, await error.allTextContents());
    const picker = await app.evaluate(() => globalThis.wslPickerOptions);
    assert.equal(picker.defaultPath, defaultFolder);
    const localRow = page.getByRole('button', { name: 'Local Changes', exact: true });
    await localRow.getByText('1 file', { exact: true }).waitFor();
    await localRow.getByText('+1', { exact: true }).waitFor();
    await localRow.getByText('−0', { exact: true }).waitFor();
    await localRow.click();
    const local = page.getByRole('complementary', { name: 'Local changes' });
    await local.getByRole('button', { name: /notes with space\.txt/ }).first().click();
    await page.getByRole('region', { name: 'Diff viewer' }).getByText('+Saved in the Linux filesystem', { exact: true }).waitFor();
    await local.getByRole('button', { name: 'Stage notes with space.txt', exact: true }).click();
    await local.getByRole('textbox', { name: 'Commit title' }).fill('Commit from Ubuntu');
    await local.getByRole('button', { name: 'Commit', exact: true }).click();
    await page.getByRole('button', { name: /Commit from Ubuntu/ }).waitFor();
    assert.equal(git('log', '-1', '--format=%s'), 'Commit from Ubuntu');
    assert.equal(git('status', '--porcelain'), '');
    git('switch', '-c', 'from-wsl-terminal');
    await page.locator('button[aria-current="true"]').getByText('from-wsl-terminal', { exact: true }).waitFor({ timeout: 10_000 });
  } finally {
    await app.close();
  }
  const restarted = await launch();
  try {
    const page = await restarted.firstWindow();
    await page.getByText('WSL', { exact: true }).waitFor();
    await page.getByRole('button', { name: /Commit from Ubuntu/ }).waitFor();
  } finally {
    await restarted.close();
  }
});

test('revert and cherry-pick commits from the desktop app', { timeout: 45_000 }, async (t) => {
  const fixture = mkdtempSync(join(tmpdir(), 'git-titan-commit-operations-'));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const repo = join(fixture, 'repo');
  mkdirSync(repo);
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const write = (file, content) => writeFileSync(join(repo, file), `${content}\n`);
  const conflictFile = join(repo, 'conflict.txt');
  const portableFile = join(repo, 'portable.txt');
  git('init', '-qb', 'main');
  git('config', 'user.name', 'Titan Test');
  git('config', 'user.email', 'titan@example.test');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'core.autocrlf', 'false');
  write('.gitignore', 'portable.txt');
  write('conflict.txt', 'Base');
  git('add', '.');
  git('commit', '-qm', 'Base');
  const base = git('rev-parse', 'HEAD');
  git('switch', '-qc', 'feature');
  write('portable.txt', 'Portable change');
  git('add', '-f', 'portable.txt');
  git('commit', '-qm', 'Add portable file');
  const portable = git('rev-parse', 'HEAD');
  write('conflict.txt', 'Feature text');
  git('commit', '-qam', 'Change feature text');
  const conflicting = git('rev-parse', 'HEAD');
  git('switch', '-qc', 'side', base);
  write('side.txt', 'Side change');
  git('add', '.');
  git('commit', '-qm', 'Add side file');
  git('switch', '-qc', 'integration', portable);
  git('merge', '-q', '--no-ff', '-m', 'Merge side', 'side');
  const merge = git('rev-parse', 'HEAD');
  git('switch', '-q', 'main');
  write('conflict.txt', 'Main text');
  git('commit', '-qam', 'Change main text');
  const original = git('rev-parse', 'HEAD');

  const app = await _electron.launch({ args: [resolve(__dirname, '..'), `--user-data-dir=${join(fixture, 'profile')}`] });
  try {
    const page = await app.firstWindow();
    await app.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
    }, repo);
    await page.getByRole('button', { name: 'Open repository' }).click();
    const row = (id) => page.locator(`[data-commit-id="${id}"]`);
    const error = page.getByRole('alertdialog', { name: 'Git error' });
    const inspector = page.getByRole('complementary', { name: 'Commit details' });
    const local = page.getByRole('complementary', { name: 'Local changes' });
    const toolbar = page.getByRole('group', { name: 'Repository actions' });
    async function choose(id, operation, fromDetails = false) {
      if (fromDetails) {
        await row(id).click();
        await inspector.getByRole('button', { name: 'Commit actions' }).waitFor();
      }
      await app.evaluate(({ Menu }, operation) => {
        const popup = Menu.prototype.popup;
        Menu.prototype.popup = function () {
          Menu.prototype.popup = popup;
          const item = this.getMenuItemById(operation);
          item.click();
        };
      }, operation);
      if (fromDetails) await inspector.getByRole('button', { name: 'Commit actions' }).click();
      else await row(id).click({ button: 'right' });
      const title = operation === 'revert' ? 'Revert' : 'Cherry-pick';
      const dialog = page.getByRole('dialog', { name: `${title} commit?` });
      await dialog.getByText('main', { exact: true }).waitFor();
      return { dialog, apply: () => dialog.getByRole('button', { name: title, exact: true }).click() };
    }

    const canceled = await choose(portable, 'cherry-pick');
    await canceled.dialog.getByRole('button', { name: 'Cancel' }).click();
    assert.equal(git('rev-parse', 'HEAD'), original);
    write('portable.txt', 'Ignored local work');
    await (await choose(portable, 'cherry-pick')).apply();
    await error.getByText(/Move the ignored files at portable\.txt/).waitFor();
    assert.equal(readFileSync(portableFile, 'utf8'), 'Ignored local work\n');
    assert.equal(git('rev-parse', 'HEAD'), original);
    await error.getByRole('button', { name: 'Close' }).click();
    rmSync(portableFile);

    await (await choose(portable, 'cherry-pick')).apply();
    await page.getByRole('status').filter({ hasText: 'Commit cherry-picked.' }).waitFor();
    const picked = git('rev-parse', 'HEAD');
    assert.notEqual(picked, portable);
    assert.equal(git('rev-parse', 'HEAD^'), original);
    assert.equal(readFileSync(portableFile, 'utf8'), 'Portable change\n');

    await (await choose(picked, 'revert', true)).apply();
    await page.getByRole('status').filter({ hasText: 'Commit reverted.' }).waitFor();
    const reverted = git('rev-parse', 'HEAD');
    assert.equal(git('rev-parse', 'HEAD^'), picked);
    assert.match(git('log', '-1', '--format=%s'), /^Revert "Add portable file"$/);
    assert.throws(() => readFileSync(portableFile), { code: 'ENOENT' });

    await (await choose(conflicting, 'revert')).apply();
    await error.getByText(/Revert has conflicts/).waitFor();
    await error.getByRole('button', { name: 'Close' }).click();
    await toolbar.getByRole('button', { name: 'Abort revert' }).click();
    await page.getByRole('dialog', { name: 'Abort revert?' }).getByRole('button', { name: 'Abort revert' }).click();
    await page.getByRole('status').filter({ hasText: 'Revert aborted.' }).waitFor();
    assert.equal(git('rev-parse', 'HEAD'), reverted);
    assert.equal(readFileSync(conflictFile, 'utf8'), 'Main text\n');
    assert.equal(git('status', '--porcelain'), '');

    await (await choose(conflicting, 'cherry-pick')).apply();
    await error.getByText(/Cherry-pick has conflicts/).waitFor();
    await error.getByRole('button', { name: 'Close' }).click();
    const continuation = toolbar.getByRole('button', { name: 'Continue cherry-pick' });
    assert.equal(await continuation.isDisabled(), true);
    await local.getByRole('button', { name: 'Resolve conflict.txt' }).click();
    await page.getByRole('button', { name: 'Use incoming version', exact: true }).click();
    await continuation.click();
    await continuation.waitFor({ state: 'hidden' });
    assert.equal(git('log', '-1', '--format=%s'), 'Change feature text');
    assert.equal(readFileSync(conflictFile, 'utf8'), 'Feature text\n');
    assert.equal(git('status', '--porcelain'), '');

    const beforeMerge = git('rev-parse', 'HEAD');
    const cherryPickMerge = await choose(merge, 'cherry-pick');
    await cherryPickMerge.dialog.getByRole('combobox', { name: 'Mainline parent' }).selectOption('2');
    await cherryPickMerge.apply();
    await page.waitForFunction(({ oldHead }) => {
      const first = document.querySelector('.commit-row[aria-pressed="true"]');
      return first && first.getAttribute('data-commit-id') !== oldHead;
    }, { oldHead: beforeMerge });
    assert.equal(git('rev-parse', 'HEAD^'), beforeMerge);
    assert.equal(readFileSync(portableFile, 'utf8'), 'Portable change\n');
    assert.throws(() => readFileSync(join(repo, 'side.txt')), { code: 'ENOENT' });

    await app.evaluate(({ Menu }) => {
      const popup = Menu.prototype.popup;
      Menu.prototype.popup = function () {
        Menu.prototype.popup = popup;
        this.getMenuItemById('create-branch-from-commit').click();
      };
    });
    await row(base).click({ button: 'right' });
    const sidebar = page.getByRole('complementary', { name: 'Repository references' });
    await sidebar.getByText(base.slice(0, 7), { exact: true }).waitFor();
    await sidebar.getByRole('textbox', { name: 'Branch name' }).fill('from-base');
    await sidebar.getByRole('button', { name: 'Create', exact: true }).click();
    await sidebar.getByRole('button', { name: 'from-base', exact: true }).waitFor();
    assert.equal(git('branch', '--show-current'), 'from-base');
    assert.equal(git('rev-parse', 'HEAD'), base);

    const createTag = async (name, tagMessage) => {
      await app.evaluate(({ Menu }) => {
        const popup = Menu.prototype.popup;
        Menu.prototype.popup = function () {
          Menu.prototype.popup = popup;
          this.getMenuItemById('create-tag').click();
        };
      });
      await row(base).click({ button: 'right' });
      const dialog = page.getByRole('dialog', { name: 'Create tag' });
      await dialog.getByRole('textbox', { name: 'Tag name' }).fill(name);
      if (tagMessage) await dialog.getByRole('textbox', { name: 'Message (optional)' }).fill(tagMessage);
      await dialog.getByRole('button', { name: 'Create tag' }).click();
    };
    await createTag('v1.0.0');
    await sidebar.getByRole('button', { name: 'v1.0.0', exact: true }).waitFor();
    assert.equal(git('rev-parse', 'v1.0.0'), base);
    assert.equal(git('cat-file', '-t', 'v1.0.0'), 'commit');
    await createTag('v1.0.0-notes', 'Release notes');
    await sidebar.getByRole('button', { name: 'v1.0.0-notes', exact: true }).waitFor();
    assert.equal(git('cat-file', '-t', 'v1.0.0-notes'), 'tag');
    assert.equal(git('rev-parse', 'v1.0.0-notes^{commit}'), base);
    await createTag('v1.0.0');
    const tagError = page.getByRole('alertdialog', { name: 'Git error' });
    await tagError.getByText('A tag named "v1.0.0" already exists.').waitFor();
    await tagError.getByRole('button', { name: 'Close' }).click();
  } finally {
    await app.close();
  }
});

test('show and resolve merge conflicts in the desktop app', { timeout: 60_000 }, async (t) => {
  const fixture = mkdtempSync(join(tmpdir(), 'git-titan-conflicts-'));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const repo = join(fixture, 'repo');
  mkdirSync(repo);
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const write = (file, contents) => writeFileSync(join(repo, file), `${contents}\n`);
  const commit = (title) => {
    git('add', '-A');
    git('commit', '-m', title);
    return git('rev-parse', 'HEAD');
  };
  git('init', '-b', 'main');
  git('config', 'user.email', 'titan@example.test');
  git('config', 'user.name', 'Titan Test');
  git('config', 'core.autocrlf', 'false');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'merge.conflictStyle', 'diff3');
  const separated = (...lines) => lines.join('\nKeep 1\nKeep 2\nKeep 3\nKeep 4\nKeep 5\nKeep 6\n');
  const resolvedManual = separated('Current one', 'Incoming two', 'Current three\nIncoming three\nReviewed');
  write('both.txt', 'Base content');
  write('remove.txt', 'Base content');
  write('manual.txt', separated('Base one', 'Base two', 'Base three'));
  write('.gitattributes', 'manual.txt conflict-marker-size=10');
  commit('Common ancestor');
  git('switch', '-c', 'feature');
  write('both.txt', 'Incoming content');
  write('manual.txt', separated('Incoming one', 'Incoming two', 'Incoming three'));
  git('rm', 'remove.txt');
  const incoming = commit('Feature changes');
  git('branch', 'feature-alias');
  git('switch', '-c', 'abort-example');
  write('manual.txt', 'Changes to abort');
  const abortExample = commit('Change the manual file again');
  git('switch', 'main');
  for (const name of ['both.txt', 'remove.txt']) write(name, 'Current content');
  write('manual.txt', separated('Current one', 'Current two', 'Current three'));
  const current = commit('Main changes');
  git('remote', 'add', 'github', 'https://github.com/example/fixture.git');

  const app = await _electron.launch({ args: [resolve(__dirname, '..'), `--user-data-dir=${join(fixture, 'profile')}`] });
  try {
    const page = await app.firstWindow();
    await app.evaluate(({ dialog, ipcMain }, { path, commitId, sourceCommitId }) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
      ipcMain.removeHandler('repo:pull-request-sources');
      ipcMain.handle('repo:pull-request-sources', () => [
        { commitId, sourceCommitId, branch: 'topic/hosted', number: 42, repository: 'example/fixture' },
      ]);
    }, { path: repo, commitId: current, sourceCommitId: incoming });
    await page.getByRole('button', { name: 'Open repository' }).click();
    const hostedSource = page.getByText('From topic/hosted', { exact: true });
    await hostedSource.waitFor();
    assert.equal(await page.getByText('Source link', { exact: true }).count(), 0);
    assert.match(await hostedSource.getAttribute('title'), new RegExp(`Source commit ${incoming.slice(0, 7)}`));
    assert.equal(await copyBranchName(app, hostedSource), 'topic/hosted');
    async function verifyDashedLink(commitId, entersCommitLane = false) {
      await page.waitForFunction(({ id, entersCommitLane }) => {
        const canvas = document.querySelector(`[data-commit-id="${id}"] canvas`);
        if (!canvas) return false;
        const { width, height } = canvas;
        const { data } = canvas.getContext('2d').getImageData(0, 0, width, height);
        function isColor(index, red, green, blue) {
          return data[index + 3] > 60 && Math.abs(data[index] - red) <= 2 &&
            Math.abs(data[index + 1] - green) <= 2 && Math.abs(data[index + 2] - blue) <= 2;
        }
        if (entersCommitLane) {
          const middle = Math.floor(height / 2);
          // The dark fill locates the commit dot without assuming a branch order or display scale.
          const nodeX = Array.from({ length: width }, (_, x) => x).filter((x) => isColor((middle * width + x) * 4, 20, 25, 30));
          return nodeX.some((x) => {
            for (let y = 0; y < height / 4; y++) {
              if (isColor((y * width + x) * 4, 120, 130, 140)) return true;
            }
            return false;
          });
        }
        for (let index = 0; index < data.length; index += 4) {
          if (isColor(index, 120, 130, 140)) return true;
        }
        return false;
      }, { id: commitId, entersCommitLane });
    }
    const lowerEndpoint = await page.locator(`[data-commit-id="${current}"], [data-commit-id="${incoming}"]`).last().getAttribute('data-commit-id');
    await verifyDashedLink(current, lowerEndpoint === current);
    await verifyDashedLink(incoming, lowerEndpoint === incoming);
    await page.locator(`[data-commit-id="${current}"]`).click();
    await page.getByRole('complementary', { name: 'Commit details' }).getByText('PR #42 from topic/hosted', { exact: true }).waitFor();
    const references = page.getByRole('complementary', { name: 'Repository references' });
    const branch = (name) => references.getByRole('button', { name, exact: true });
    const merge = page.getByRole('dialog', { name: 'Merge branches' });
    const popup = page.getByRole('alertdialog', { name: 'Git error' });
    await branch('feature').hover();
    const hoverColor = await branch('feature').evaluate((button) => getComputedStyle(button).backgroundColor);
    await branch('feature').click();
    await references.getByRole('searchbox', { name: 'Search branches' }).hover();
    assert.equal(await branch('feature').evaluate((button) => button.matches(':hover')), false);
    assert.equal(await branch('feature').evaluate((button) => getComputedStyle(button).backgroundColor), hoverColor);
    assert.equal(await branch('feature').getAttribute('aria-pressed'), 'true');
    assert.equal(await branch('feature-alias').getAttribute('aria-pressed'), 'false');
    assert.equal(await branch('main').getAttribute('aria-current'), 'true');
    assert.equal(git('rev-parse', 'HEAD'), current);
    await branch('feature').dragTo(branch('main'));
    await merge.getByRole('button', { name: 'Cancel' }).click();
    assert.equal(git('rev-parse', 'HEAD'), current);
    await branch('feature').dragTo(branch('main'));
    await merge.getByRole('button', { name: 'Merge', exact: true }).click();
    await page.getByRole('region', { name: 'Conflict resolver' }).waitFor();
    assert.equal(await popup.count(), 0);

    const local = page.getByRole('complementary', { name: 'Local changes' });
    const files = local.getByRole('region', { name: 'Conflicted files' });
    const resolver = page.getByRole('region', { name: 'Conflict resolver' });
    const indicator = (name) => page.getByRole('button', { name, exact: true });
    await files.getByRole('button', { name: 'Resolve both.txt' }).waitFor();
    assert.equal(await local.getByRole('button', { name: 'Stage All', exact: true }).isDisabled(), true);
    await branch('feature').click();
    await indicator('3 merge conflicts').click();
    const merged = resolver.getByRole('region', { name: 'Merged file' });
    await merged.getByRole('region', { name: 'Current change' }).getByText('Current content', { exact: true }).waitFor();
    await merged.getByRole('region', { name: 'Incoming change' }).getByText('Incoming content', { exact: true }).waitFor();
    const comparison = resolver.getByRole('separator', { name: 'Resize conflict comparison' }).first();
    await comparison.press('End');
    const resizedComparison = comparison.and(page.locator('[aria-valuenow="75"]'));
    await resizedComparison.waitFor();
    await resolver.getByRole('button', { name: 'Use incoming version' }).click();
    await indicator('2 merge conflicts').waitFor();
    assert.equal(git('show', ':both.txt'), 'Incoming content');
    assert.equal(readFileSync(join(repo, 'both.txt'), 'utf8'), 'Incoming content\n');

    await merged.waitFor();
    await resizedComparison.waitFor();
    assert.doesNotMatch(await resolver.innerText(), /<{10}|={10}|>{10}/);
    await resolver.getByText('3 conflict blocks remaining', { exact: true }).waitFor();
    const saveResolution = resolver.getByRole('button', { name: 'Save and stage resolution' });
    assert.equal(await saveResolution.isDisabled(), true);
    await resolver.getByRole('button', { name: 'Stage external edits' }).click();
    await popup.getByText(/Remove the conflict markers/).waitFor();
    await popup.getByRole('button', { name: 'Close' }).click();
    const conflictBlocks = resolver.getByRole('region', { name: /^Conflict at line / });
    await conflictBlocks.nth(0).getByRole('button', { name: 'Accept current' }).click();
    await resolver.getByText('2 conflict blocks remaining', { exact: true }).waitFor();
    await conflictBlocks.nth(0).getByRole('region', { name: 'Accepted lines' }).getByText('Current one', { exact: true }).waitFor();
    await conflictBlocks.nth(1).getByRole('button', { name: 'Accept incoming' }).click();
    await resolver.getByText('1 conflict block remaining', { exact: true }).waitFor();
    // Lines are taken in the order they are picked.
    await conflictBlocks.nth(2).getByRole('checkbox', { name: 'Add incoming line 1' }).check();
    await conflictBlocks.nth(2).getByRole('checkbox', { name: 'Add current line 1' }).check();
    await resolver.getByText('All conflict blocks resolved', { exact: true }).waitFor();
    await conflictBlocks.nth(2).getByRole('button', { name: 'Done' }).click();
    await resolver.getByRole('button', { name: 'Edit as text' }).click();
    const resolvedFile = resolver.getByRole('textbox', { name: 'Resolved file' });
    assert.equal(await resolvedFile.inputValue(), `${separated('Current one', 'Incoming two', 'Incoming three\nCurrent three')}\n`);
    assert.match(git('ls-files', '--unmerged', '--', 'manual.txt'), /manual\.txt/);
    await resolvedFile.fill(`${resolvedManual}\n`);
    await saveResolution.click();
    await indicator('1 merge conflict').waitFor();
    assert.equal(git('show', ':manual.txt'), resolvedManual);

    await resolver.getByRole('button', { name: 'Accept incoming deletion' }).click();
    await indicator('Merge ready to commit').waitFor();
    assert.equal(git('ls-files', 'remove.txt'), '');
    await local.getByRole('textbox', { name: 'Commit title' }).fill('Merge feature');
    await local.getByRole('button', { name: 'Commit merge', exact: true }).click();
    await indicator('Merge ready to commit').waitFor({ state: 'hidden' });
    assert.equal(git('show', '-s', '--format=%P', 'HEAD'), `${current} ${incoming}`);
    assert.equal(git('status', '--porcelain'), '');

    const beforeAbort = git('rev-parse', 'HEAD');
    write('scratch.txt', 'Keep this untracked file');
    await branch('abort-example').dragTo(branch('main'));
    await merge.getByRole('button', { name: 'Merge', exact: true }).click();
    await page.getByRole('region', { name: 'Conflict resolver' }).waitFor();
    assert.equal(await popup.count(), 0);
    const abort = page.getByRole('dialog', { name: 'Abort merge?' });
    await indicator('Abort merge').click();
    await abort.getByText(/Conflict resolutions and edits/).waitFor();
    await abort.getByRole('button', { name: 'Cancel' }).click();
    assert.equal(git('rev-parse', 'MERGE_HEAD'), abortExample);

    await indicator('1 merge conflict').click();
    await resolver.getByRole('button', { name: 'Use incoming version' }).click();
    await indicator('Merge ready to commit').waitFor();
    assert.equal(git('show', ':manual.txt'), 'Changes to abort');
    await indicator('Abort merge').click();
    await abort.getByRole('button', { name: 'Abort merge', exact: true }).click();
    const abortedNotice = page.getByText('Merge aborted.', { exact: true });
    await abortedNotice.or(popup).waitFor();
    assert.equal(await popup.isVisible(), false, await popup.allTextContents());
    await indicator('Abort merge').waitFor({ state: 'hidden' });
    assert.equal(git('rev-parse', 'HEAD'), beforeAbort);
    assert.equal(git('show', ':manual.txt'), resolvedManual);
    assert.equal(readFileSync(join(repo, 'manual.txt'), 'utf8'), `${resolvedManual}\n`);
    assert.equal(git('status', '--porcelain'), '?? scratch.txt');

    await branch('abort-example').dragTo(branch('main'));
    await merge.getByRole('button', { name: 'Merge', exact: true }).click();
    await page.getByRole('region', { name: 'Conflict resolver' }).waitFor();
    assert.equal(await popup.count(), 0);
    await indicator('Abort merge').click();
    await abort.getByRole('button', { name: 'Abort merge', exact: true }).click();
    await abortedNotice.or(popup).waitFor();
    assert.equal(await popup.isVisible(), false, await popup.allTextContents());
    await indicator('1 merge conflict').waitFor({ state: 'hidden' });
    assert.equal(git('rev-parse', 'HEAD'), beforeAbort);
    assert.equal(git('status', '--porcelain'), '?? scratch.txt');

    async function startSquash() {
      await branch('abort-example').dragTo(branch('main'));
      await merge.getByRole('button', { name: 'Squash merge', exact: true }).click();
      await page.getByRole('region', { name: 'Conflict resolver' }).waitFor();
      assert.equal(await popup.count(), 0);
    }
    await startSquash();
    await indicator('Abort merge').click();
    await abort.getByRole('button', { name: 'Abort merge', exact: true }).click();
    await abortedNotice.or(popup).waitFor();
    assert.equal(await popup.isVisible(), false, await popup.allTextContents());
    await indicator('1 merge conflict').waitFor({ state: 'hidden' });
    assert.equal(git('rev-parse', 'HEAD'), beforeAbort);
    assert.equal(git('status', '--porcelain'), '?? scratch.txt');

    await startSquash();
    await indicator('1 merge conflict').click();
    await resolver.getByRole('button', { name: 'Use incoming version' }).click();
    await indicator('Squash ready to commit').waitFor();
    await local.getByRole('textbox', { name: 'Commit title' }).fill('Squash from abort example');
    await local.getByRole('button', { name: 'Commit squash', exact: true }).click();
    const localSource = page.getByText('Squashed from abort-example', { exact: true }).first();
    await localSource.waitFor();
    assert.match(await localSource.getAttribute('title'), new RegExp(`Source commit ${abortExample.slice(0, 7)}`));
    assert.equal(await copyBranchName(app, localSource), 'abort-example');
    await verifyDashedLink(git('rev-parse', 'HEAD'));
    await indicator('Squash ready to commit').waitFor({ state: 'hidden' });
    assert.equal(git('show', '-s', '--format=%P', 'HEAD'), beforeAbort);
    assert.match(git('show', '-s', '--format=%B', 'HEAD'), /Git-Titan-Squash-Source: abort-example/);
    assert.match(git('show', '-s', '--format=%B', 'HEAD'), new RegExp(`Git-Titan-Squash-Source-Commit: ${abortExample}`));
    assert.equal(git('status', '--porcelain'), '?? scratch.txt');
  } finally {
    await app.close();
  }
});

test('browse, stage and commit local changes in the desktop app', { timeout: 90_000 }, async (t) => {
  const fixture = mkdtempSync(join(tmpdir(), 'git-titan-'));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const repo = join(fixture, 'sample repo');
  const empty = join(fixture, 'empty repo');
  const profile = join(fixture, 'profile');
  mkdirSync(repo);
  mkdirSync(empty);
  mkdirSync(profile);
  const nested = join(repo, 'subfolder');
  mkdirSync(nested);

  function git(...args) {
    return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  }

  git('init', '-b', 'main');
  git('config', 'user.email', 'titan@example.test');
  git('config', 'user.name', 'Titan Test');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'tag.gpgsign', 'false');
  git('config', 'core.autocrlf', 'false');
  writeFileSync(join(repo, 'roadmap.txt'), 'First commit\n');
  git('add', '.');
  git('commit', '-m', 'Start roadmap');
  git('switch', '-c', 'feature');
  writeFileSync(join(repo, 'feature notes.txt'), 'Feature from another branch\n');
  git('add', '.');
  git('commit', '-m', 'Add feature notes');
  git('switch', 'main');
  renameSync(join(repo, 'roadmap.txt'), join(repo, 'plan.txt'));
  git('add', '-A');
  git('commit', '-m', 'Rename roadmap');
  git('merge', '--no-ff', 'feature', '-m', 'Merge feature');
  git('tag', '-a', 'v1.0', '-m', 'First release');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  git('update-ref', 'refs/remotes/backup/main', 'HEAD');
  git('update-ref', 'refs/remotes/origin/feature', 'HEAD~2');
  const checkpoints = join(repo, '.git', 'refs', 'codex', 'turn-diffs', 'checkpoints');
  mkdirSync(checkpoints, { recursive: true });
  writeFileSync(join(checkpoints, 'missing-object'), '1'.repeat(40) + '\n');
  git('init', '-b', 'master', empty);

  const launch = () => _electron.launch({ args: [resolve(__dirname, '..'), `--user-data-dir=${profile}`] });
  const paneSizes = {};
  const app = await launch();
  try {
    assert.equal(realpathSync(await app.evaluate(({ app }) => app.getPath('userData'))), realpathSync(profile));
    const page = await app.firstWindow();
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.getByRole('heading', { name: 'Open a repository' }).waitFor();
    assert.equal(await page.locator('body').evaluate((body) => getComputedStyle(body).margin), '0px');

    async function openFolder(folder) {
      await app.evaluate(({ dialog }, path) => {
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
      }, folder);
      await page.getByRole('button', { name: 'Open repository' }).click();
    }

    async function chooseBranchAction(branch, id) {
      await app.evaluate(({ Menu, clipboard }, action) => {
        const popup = Menu.prototype.popup;
        const writeText = clipboard.writeText;
        globalThis.branchMenuResult = new Promise((resolve) => {
          Menu.prototype.popup = function () {
            Menu.prototype.popup = popup;
            let copied = null;
            clipboard.writeText = (text) => { copied = text; };
            try {
              this.getMenuItemById(action).click();
              resolve({ labels: this.items.map(({ label }) => label), disabled: this.items.filter(({ enabled }) => !enabled).map(({ id }) => id), copied });
            } finally {
              clipboard.writeText = writeText;
            }
          };
        });
      }, id);
      await branch.click({ button: 'right' });
      return app.evaluate(() => globalThis.branchMenuResult);
    }

    const broken = join(fixture, 'broken');
    mkdirSync(broken);
    writeFileSync(join(broken, '.git'), `gitdir: ${join(fixture, 'missing')}\n`);
    await openFolder(broken);
    await page.getByRole('alert').filter({ hasText: 'not a git repository' }).waitFor();
    await openFolder(repo);
    const history = page.getByRole('region', { name: 'Commit history' });
    const localRow = history.getByRole('button', { name: 'Local Changes', exact: true });
    await localRow.getByText('0 files', { exact: true }).waitFor();
    assert.equal(await localRow.getAttribute('aria-pressed'), 'true');
    const merge = history.getByRole('button', { name: /Merge feature/ });
    await merge.click();
    assert.equal(await history.locator('.commit-row').count(), 4);
    const mainBadge = merge.locator('.branch-badge');
    assert.equal(await mainBadge.count(), 1);
    assert.equal(await mainBadge.innerText(), 'main');
    assert.match(await mainBadge.getAttribute('title'), /Local main · Remote backup\/main, origin\/main/);
    assert.equal(await mainBadge.getByRole('img', { name: 'Local branch' }).count(), 1);
    assert.equal(await mainBadge.getByRole('img', { name: 'Remote branch' }).count(), 1);
    const localFeatureBadge = history.getByRole('button', { name: /Add feature notes/ }).locator('.branch-badge');
    const remoteFeatureBadge = history.getByRole('button', { name: /Start roadmap/ }).locator('.branch-badge');
    assert.equal(await localFeatureBadge.innerText(), 'feature');
    assert.equal(await localFeatureBadge.getByRole('img', { name: 'Local branch' }).count(), 1);
    assert.equal(await localFeatureBadge.getByRole('img', { name: 'Remote branch' }).count(), 0);
    assert.equal(await remoteFeatureBadge.innerText(), 'feature');
    assert.equal(await remoteFeatureBadge.getByRole('img', { name: 'Local branch' }).count(), 0);
    assert.equal(await remoteFeatureBadge.getByRole('img', { name: 'Remote branch' }).count(), 1);
    // A branch name in the history adds a copy action to the commit menu; the rest of the row does not.
    const badgeMenu = await chooseBranchAction(remoteFeatureBadge, 'copy-branch-name');
    assert.equal(badgeMenu.copied, 'feature');
    assert.ok(badgeMenu.labels.includes('Create branch here…'));
    const rowMenu = await chooseBranchAction(merge.locator('time'), 'create-tag');
    assert.equal(rowMenu.labels.includes('Copy branch name'), false);
    const tagDialog = page.getByRole('dialog', { name: 'Create tag' });
    await tagDialog.waitFor();
    await page.keyboard.press('Escape');
    await tagDialog.waitFor({ state: 'hidden' });
    assert.equal(await merge.locator('canvas').evaluate((canvas) => {
      const x = Math.round(32 * devicePixelRatio);
      const y = canvas.height - 2;
      return canvas.getContext('2d').getImageData(x, y, 1, 1).data[3] > 0;
    }), true, 'the merge draws a connection to a second lane');
    const inspector = page.getByRole('complementary', { name: 'Commit details' });
    await inspector.getByText('Compared with first parent', { exact: false }).waitFor();
    const center = await history.boundingBox();
    const featureFile = inspector.getByRole('button', { name: /feature notes.txt/ });
    const diff = page.getByRole('region', { name: 'Diff viewer' });
    const close = diff.getByRole('button', { name: 'Close diff' });
    await featureFile.click();
    await diff.getByText('+Feature from another branch', { exact: true }).waitFor();
    assert.deepEqual(await diff.boundingBox(), center);
    assert.equal(await history.isVisible(), false);
    assert.equal(await featureFile.getAttribute('aria-pressed'), 'true');
    assert.equal(await page.getByRole('button', { name: 'v1.0', exact: true }).isEnabled(), true);
    await close.press('Enter');
    await history.waitFor({ state: 'visible' });
    assert.equal(await diff.isVisible(), false);
    assert.equal(await featureFile.evaluate((button) => button === document.activeElement), true);
    assert.equal(await merge.getAttribute('aria-pressed'), 'true');

    await history.getByRole('button', { name: /Rename roadmap/ }).click();
    await inspector.getByRole('button', { name: /roadmap.txt → plan.txt/ }).click();
    await diff.getByText('rename to plan.txt', { exact: true }).waitFor();
    await diff.getByRole('button', { name: 'Show whole file' }).click();
    await diff.getByText('First commit', { exact: true }).waitFor();
    assert.deepEqual(await diff.locator('.patch-row').filter({ hasText: 'First commit' }).locator('.patch-number').allTextContents(), ['1', '1']);
    await close.click();

    await history.getByRole('button', { name: /Start roadmap/ }).click();
    await inspector.getByRole('button', { name: /roadmap.txt/ }).click();
    await diff.getByText('+First commit', { exact: true }).waitFor();
    await close.click();

    const references = page.getByRole('complementary', { name: 'Repository references' });
    const gitError = page.getByRole('alertdialog', { name: 'Git error' });
    const featureBranch = references.getByRole('button', { name: 'feature', exact: true });
    const mainBranch = references.getByRole('button', { name: 'main', exact: true });
    const remoteFeature = references.getByRole('button', { name: 'origin/feature', exact: true });
    const branchSearch = references.getByRole('searchbox', { name: 'Search branches' });
    await references.locator('summary').filter({ hasText: 'Remote branches' }).click();
    await remoteFeature.waitFor({ state: 'hidden' });
    await branchSearch.fill(' FEATURE ');
    await featureBranch.waitFor();
    await remoteFeature.waitFor();
    assert.equal(await mainBranch.count(), 0);
    assert.equal(await references.getByRole('button', { name: 'v1.0', exact: true }).isVisible(), true);
    await branchSearch.fill('ORIGIN/');
    await remoteFeature.waitFor();
    assert.equal(await featureBranch.count(), 0);
    await references.getByText('No matching local branches.', { exact: true }).waitFor();
    await branchSearch.fill('missing-topic');
    await references.getByText('No matching remote branches.', { exact: true }).waitFor();
    await branchSearch.clear();
    await mainBranch.waitFor();
    await remoteFeature.waitFor({ state: 'hidden' });
    await references.locator('summary').filter({ hasText: 'Remote branches' }).click();
    await expandFolder(references, 'origin');
    await remoteFeature.waitFor();
    const remoteLimit = references.getByRole('separator', { name: 'Resize remote branches' });
    const remoteList = references.locator('details').filter({ hasText: 'Remote branches' }).locator('.resizable-list-content');
    await remoteLimit.press('Home');
    assert.equal(await remoteList.evaluate((list) => list.clientHeight), 48);
    assert.ok(await remoteList.evaluate((list) => list.scrollHeight > list.clientHeight));
    await dragDivider(remoteLimit, 0, 20);
    assert.equal(await remoteList.evaluate((list) => getComputedStyle(list).maxHeight), '68px');
    const localLimit = references.getByRole('separator', { name: 'Resize local branches' });
    assert.equal(await localLimit.getAttribute('aria-valuenow'), '180');
    await localLimit.press('ArrowUp');
    await references.getByRole('separator', { name: 'Resize stashes' }).press('ArrowUp');
    await references.getByRole('separator', { name: 'Resize tags' }).press('ArrowDown');
    const actions = page.getByRole('group', { name: 'Repository actions' });
    const newBranch = actions.getByRole('button', { name: 'New branch', exact: true });
    const tabBar = await page.getByRole('group', { name: 'Open repositories' }).boundingBox();
    const actionBar = await actions.boundingBox();
    assert.ok(actionBar.y >= tabBar.y + tabBar.height);
    for (const name of ['Pull', 'Push', 'Stash', 'New branch']) {
      await actions.getByRole('button', { name, exact: true }).locator('.action-icon').waitFor();
    }
    const branchName = references.getByRole('textbox', { name: 'Branch name' });
    const createBranch = references.getByRole('button', { name: 'Create', exact: true });
    const currentBranch = (name) => references.locator('button[aria-current="true"]').and(references.getByRole('button', { name, exact: true }));
    const originalHead = git('rev-parse', 'HEAD');
    await merge.click();
    git('switch', '-c', 'terminal/topic');
    await expandFolder(references, 'terminal', 10_000);
    await currentBranch('terminal/topic').waitFor({ timeout: 10_000 });
    git('commit', '--allow-empty', '-m', 'Commit from terminal');
    const terminalCommit = history.getByRole('button', { name: /Commit from terminal/ });
    await terminalCommit.waitFor({ timeout: 10_000 });
    assert.equal(await terminalCommit.getAttribute('aria-pressed'), 'true');
    git('switch', 'main');
    git('branch', '-D', 'terminal/topic');
    await currentBranch('main').waitFor({ timeout: 10_000 });
    await terminalCommit.waitFor({ state: 'hidden', timeout: 10_000 });

    await featureBranch.click();
    assert.equal(git('branch', '--show-current').trim(), 'main');
    await featureBranch.dblclick();
    await currentBranch('feature').waitFor();
    assert.equal(git('branch', '--show-current').trim(), 'feature');
    assert.equal(await history.getByRole('button', { name: /Add feature notes/ }).getAttribute('aria-pressed'), 'true');
    await mainBranch.press('Enter');
    await currentBranch('main').waitFor();
    await newBranch.click();
    await branchName.fill('invalid branch');
    await createBranch.click();
    await gitError.getByText(/not a valid branch name/).waitFor();
    await page.keyboard.press('Escape');
    await gitError.waitFor({ state: 'hidden' });
    assert.equal(git('branch', '--show-current').trim(), 'main');
    await branchName.fill('topic/titan');
    await createBranch.click();
    const topicFolder = references.getByRole('button', { name: 'topic', exact: true });
    await topicFolder.waitFor();
    await currentBranch('topic/titan').waitFor();
    assert.equal(await topicFolder.getAttribute('aria-expanded'), 'true');
    assert.equal(git('branch', '--show-current').trim(), 'topic/titan');
    assert.equal(git('rev-parse', 'HEAD'), originalHead);
    const topicBranch = references.getByRole('button', { name: 'topic/titan', exact: true });
    assert.equal(await topicFolder.locator('.head-dot').count(), 0);
    assert.equal(await topicBranch.locator('.truncate').innerText(), 'titan');
    await topicFolder.click();
    await topicBranch.waitFor({ state: 'hidden' });
    assert.equal(await topicFolder.locator('.head-dot').count(), 1);
    await topicFolder.click();
    await topicBranch.waitFor();
    const renameField = references.getByRole('textbox', { name: 'New branch name' });
    const rename = references.getByRole('button', { name: 'Rename', exact: true });
    assert.deepEqual(await chooseBranchAction(topicBranch, 'copy-branch-name'), {
      labels: ['Copy branch name', 'Create branch here…', 'Solo branch', 'Rename branch', 'Delete branch…'], disabled: ['delete-local-branch'], copied: 'topic/titan',
    });
    assert.deepEqual(await chooseBranchAction(references.getByRole('button', { name: 'origin/main', exact: true }), 'copy-branch-name'), {
      labels: ['Copy branch name', 'Create branch here…', 'Solo branch', 'Check out branch', 'Delete remote branch…'], disabled: [], copied: 'origin/main',
    });
    await chooseBranchAction(topicBranch, 'rename-branch');
    assert.equal(await renameField.inputValue(), 'topic/titan');
    await renameField.fill('main');
    await rename.click();
    await gitError.getByText(/already exists/).waitFor();
    await gitError.getByRole('button', { name: 'Close' }).click();
    await renameField.fill('topic/renamed');
    await rename.click();
    await currentBranch('topic/renamed').waitFor();
    assert.equal(git('branch', '--show-current').trim(), 'topic/renamed');
    assert.equal(git('rev-parse', 'HEAD'), originalHead);
    assert.equal(await topicBranch.count(), 0);
    await mainBranch.dblclick();
    await currentBranch('main').waitFor();
    await chooseBranchAction(references.getByRole('button', { name: 'topic/renamed', exact: true }), 'rename-branch');
    await renameField.fill('topic/archive');
    await rename.click();
    const archiveBranch = references.getByRole('button', { name: 'topic/archive', exact: true });
    await archiveBranch.waitFor();
    assert.equal(git('branch', '--show-current').trim(), 'main');

    for (const [source, created] of [['feature', 'from-feature'], ['origin/main', 'from-origin']]) {
      await chooseBranchAction(references.getByRole('button', { name: source, exact: true }), 'create-branch-from-branch');
      await references.getByText(source, { exact: true }).and(references.locator('.branch-form-start strong')).waitFor();
      await branchName.fill(created);
      await createBranch.click();
      await currentBranch(created).waitFor();
      assert.equal(git('rev-parse', 'HEAD').trim(), git('rev-parse', source).trim());
      assert.throws(() => git('rev-parse', '--abbrev-ref', `${created}@{upstream}`));
      await mainBranch.dblclick();
      await currentBranch('main').waitFor();
    }

    const uniqueTip = git('commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'Unique local work').trim();
    git('update-ref', 'refs/heads/unmerged-work', uniqueTip);
    git('update-ref', 'refs/remotes/origin/topic/archive', originalHead.trim());
    const deleteDialog = page.getByRole('dialog', { name: 'Delete local branch?' });
    const deleteBranch = deleteDialog.getByRole('button', { name: 'Delete branch', exact: true });
    const forceDialog = page.getByRole('dialog', { name: 'Force delete local branch?' });
    const forceDelete = forceDialog.getByRole('button', { name: 'Force delete branch', exact: true });
    const unmergedBranch = references.getByRole('button', { name: 'unmerged-work', exact: true });
    await unmergedBranch.waitFor({ timeout: 10_000 });
    await chooseBranchAction(unmergedBranch, 'delete-local-branch');
    await deleteBranch.click();
    await forceDialog.getByText(/unmerged-work is not fully merged/).waitFor();
    assert.equal(git('rev-parse', 'refs/heads/unmerged-work').trim(), uniqueTip);
    await forceDialog.getByRole('button', { name: 'Cancel' }).click();
    assert.equal(git('rev-parse', 'refs/heads/unmerged-work').trim(), uniqueTip);

    await chooseBranchAction(unmergedBranch, 'delete-local-branch');
    await deleteBranch.click();
    await forceDelete.waitFor();
    git('update-ref', 'refs/heads/unmerged-work', originalHead.trim());
    await forceDelete.click();
    await gitError.getByText(/The local branch changed/).waitFor();
    assert.equal(await forceDialog.count(), 0);
    assert.equal(git('rev-parse', 'refs/heads/unmerged-work'), originalHead);
    await gitError.getByRole('button', { name: 'Close' }).click();
    const uniqueCommit = history.getByRole('button', { name: /Unique local work/ });
    await uniqueCommit.waitFor({ state: 'hidden', timeout: 10_000 });
    git('update-ref', 'refs/heads/unmerged-work', uniqueTip);
    await uniqueCommit.waitFor({ timeout: 10_000 });

    await chooseBranchAction(unmergedBranch, 'delete-local-branch');
    await deleteBranch.click();
    await forceDelete.click();
    const topNotices = page.locator('.toast-area');
    await topNotices.getByRole('status').filter({ hasText: 'Deleted unmerged-work.' }).waitFor();
    await unmergedBranch.waitFor({ state: 'hidden' });
    assert.equal(git('branch', '--list', 'unmerged-work'), '');

    await chooseBranchAction(archiveBranch, 'delete-local-branch');
    await deleteDialog.getByText('Delete the local branch topic/archive?', { exact: true }).waitFor();
    await deleteDialog.getByRole('button', { name: 'Cancel' }).click();
    assert.equal(git('rev-parse', 'refs/heads/topic/archive'), originalHead);
    await chooseBranchAction(archiveBranch, 'delete-local-branch');
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await deleteBranch.click();
    const deletedNotice = topNotices.getByRole('status').filter({ hasText: 'Deleted topic/archive.' });
    await deletedNotice.waitFor();
    assert.equal(await references.getByText('Deleted topic/archive.', { exact: true }).count(), 0);
    const toast = topNotices.locator('.success-toast').filter({ hasText: 'Deleted topic/archive.' });
    const placement = await toast.evaluate(async (element) => {
      const animation = getComputedStyle(element).animationName;
      await Promise.all(element.getAnimations().map((entry) => entry.finished));
      const bounds = element.getBoundingClientRect();
      return { animation, right: window.innerWidth - bounds.right, top: bounds.top };
    });
    assert.deepEqual(placement, { animation: 'toast-in', right: 16, top: 70 });
    await topNotices.getByRole('button', { name: 'Dismiss success message' }).click();
    await deletedNotice.waitFor({ state: 'hidden' });
    await archiveBranch.waitFor({ state: 'hidden' });
    assert.equal(git('branch', '--list', 'topic/archive'), '');
    assert.equal(git('rev-parse', 'refs/remotes/origin/topic/archive'), originalHead);

    const local = page.getByRole('complementary', { name: 'Local changes' });
    const staged = local.getByRole('region', { name: 'Staged files', exact: true });
    const unstaged = local.getByRole('region', { name: 'Unstaged files', exact: true });
    await localRow.getByText('0 files', { exact: true }).waitFor();
    const plan = join(repo, 'plan.txt');
    const outsideEdit = join(repo, 'outside-edit.bin');
    writeFileSync(outsideEdit, Buffer.from([0, 10, 28]));
    writeFileSync(plan, 'Changed outside Git Titan\n');
    await localRow.waitFor({ timeout: 10_000 });
    await localRow.getByText('2 files', { exact: true }).waitFor();
    await localRow.getByText('+1', { exact: true }).waitFor();
    await localRow.getByText('−1', { exact: true }).waitFor();
    rmSync(outsideEdit);
    git('restore', '--', 'plan.txt');
    await localRow.getByText('0 files', { exact: true }).waitFor({ timeout: 10_000 });

    writeFileSync(plan, 'First commit\nStaged line\n');
    git('add', 'plan.txt');
    writeFileSync(plan, 'First commit\nStaged line\nUnstaged line\n');
    writeFileSync(join(repo, 'a local.txt'), 'Another local file\n');
    writeFileSync(join(repo, 'untracked file.txt'), 'Untracked line\n');
    git('mv', 'feature notes.txt', 'release notes.txt');
    git('config', 'core.autocrlf', 'true');
    const statusBefore = git('status', '--porcelain=v2', '-z');

    await featureBranch.dblclick();
    await gitError.getByText(/would be overwritten/).waitFor();
    await gitError.getByRole('button', { name: 'Close' }).click();
    await currentBranch('main').waitFor();
    assert.equal(git('branch', '--show-current').trim(), 'main');
    assert.equal(git('status', '--porcelain=v2', '-z'), statusBefore);
    await localRow.getByText('4 files', { exact: true }).waitFor();
    await localRow.getByText('+4', { exact: true }).waitFor();
    await localRow.getByText('−0', { exact: true }).waitFor();
    await localRow.click();

    await local.getByRole('button', { name: 'Refresh' }).click();
    const stagedLimit = staged.getByRole('separator', { name: 'Resize staged files' });
    const unstagedLimit = unstaged.getByRole('separator', { name: 'Resize unstaged files' });
    const stagedList = staged.locator('.resizable-list-content');
    const unstagedList = unstaged.locator('.resizable-list-content');
    assert.equal(await stagedList.evaluate((list) => getComputedStyle(list).maxHeight), '180px');
    assert.equal(await unstagedList.evaluate((list) => getComputedStyle(list).maxHeight), '180px');
    await stagedLimit.press('Home');
    assert.equal(await stagedList.evaluate((list) => list.clientHeight), 48);
    assert.ok(await stagedList.evaluate((list) => list.scrollHeight > list.clientHeight));
    await dragDivider(stagedLimit, 0, 20);
    assert.equal(await stagedList.evaluate((list) => getComputedStyle(list).maxHeight), '68px');
    assert.equal(await unstagedList.evaluate((list) => getComputedStyle(list).maxHeight), '180px');
    await unstagedLimit.press('Home');
    await unstagedLimit.press('ArrowDown');
    assert.equal(await unstagedList.evaluate((list) => list.clientHeight), 58);
    assert.ok(await unstagedList.evaluate((list) => list.scrollHeight > list.clientHeight));
    await staged.locator('button.file').filter({ hasText: 'plan.txt' }).click();
    await diff.getByText('+Staged line', { exact: true }).waitFor();
    assert.equal(await diff.getByText('+Unstaged line', { exact: true }).count(), 0);
    await diff.getByRole('button', { name: 'Show whole file' }).click();
    await diff.getByText('+Staged line', { exact: true }).waitFor();
    assert.equal(await diff.getByText('+Unstaged line', { exact: true }).count(), 0);
    await unstaged.locator('button.file').filter({ hasText: 'plan.txt' }).click();
    await diff.getByText('+Unstaged line', { exact: true }).waitFor();
    await unstaged.locator('button.file').filter({ hasText: 'untracked file.txt' }).click();
    await diff.getByText('+Untracked line', { exact: true }).waitFor();
    await staged.getByRole('button', { name: /feature notes.txt → release notes.txt/ }).click();
    await diff.getByText('rename to release notes.txt', { exact: true }).waitFor();
    await close.click();
    assert.equal(await localRow.getAttribute('aria-pressed'), 'true');
    assert.equal(git('status', '--porcelain=v2', '-z'), statusBefore);

    const stageUntracked = unstaged.getByRole('button', { name: 'Stage untracked file.txt', exact: true });
    const unstageUntracked = staged.getByRole('button', { name: 'Unstage untracked file.txt', exact: true });
    await unstaged.locator('button.file').filter({ hasText: 'plan.txt' }).click();
    await diff.getByText('+Unstaged line', { exact: true }).waitFor();
    await stageUntracked.click();
    await unstageUntracked.waitFor();
    await diff.getByText('+Unstaged line', { exact: true }).waitFor();
    await unstageUntracked.click();
    await stageUntracked.waitFor();

    await unstaged.locator('button.file').filter({ hasText: 'a local.txt' }).click();
    await diff.getByText('+Another local file', { exact: true }).waitFor();
    await unstaged.getByRole('button', { name: 'Stage a local.txt', exact: true }).click();
    await diff.getByText('+Untracked line', { exact: true }).waitFor();
    await staged.getByRole('button', { name: 'Unstage a local.txt', exact: true }).click();
    await unstaged.getByRole('button', { name: 'Stage a local.txt', exact: true }).waitFor();
    await close.click();
    const title = 'Commit staged plan';
    const description = 'Keep the working copy for the next commit.\nPreserve the existing staged rename.';
    const titleField = local.getByRole('textbox', { name: 'Commit title' });
    const descriptionField = local.getByRole('textbox', { name: 'Description (optional)' });
    const commitButton = local.getByRole('button', { name: 'Commit', exact: true });
    await descriptionField.fill(description);
    assert.equal(await commitButton.isEnabled(), false);
    await titleField.fill(title);
    await commitButton.click();
    await history.getByRole('button', { name: /Commit staged plan/ }).waitFor();
    await staged.getByText('No staged changes.').waitFor();
    const committedNotice = topNotices.getByRole('status').filter({ hasText: /^Committed / });
    await committedNotice.waitFor();
    await topNotices.getByRole('button', { name: 'Dismiss success message' }).click();
    await committedNotice.waitFor({ state: 'hidden' });
    assert.equal(git('log', '-1', '--format=%B').trim(), `${title}\n\n${description}`);
    assert.equal(await titleField.inputValue(), '');
    assert.equal(await descriptionField.inputValue(), '');
    assert.equal(git('show', 'HEAD:plan.txt'), 'First commit\nStaged line\n');
    await unstaged.getByRole('button', { name: 'Stage plan.txt', exact: true }).waitFor();
    await stageUntracked.waitFor();
    await unstaged.locator('button.file').filter({ hasText: 'plan.txt' }).click();
    await diff.getByText('+Unstaged line', { exact: true }).waitFor();
    const headBeforeStageAll = git('rev-parse', 'HEAD');
    await unstaged.getByRole('button', { name: 'Stage All', exact: true }).click();
    await unstaged.getByText('No unstaged changes.').waitFor();
    assert.equal(await diff.isVisible(), false);
    assert.equal(await localRow.isVisible(), true);
    assert.deepEqual(git('diff', '--cached', '--name-only', '-z').split('\0').filter(Boolean), ['a local.txt', 'plan.txt', 'untracked file.txt']);
    assert.equal(git('rev-parse', 'HEAD'), headBeforeStageAll);

    git('mv', 'release notes.txt', 'release draft.txt');
    writeFileSync(join(repo, 'separate edit.txt'), 'Keep this diff open\n');
    await local.getByRole('button', { name: 'Refresh' }).click();
    await staged.getByRole('button', { name: 'Unstage release draft.txt', exact: true }).waitFor();
    await unstaged.locator('button.file').filter({ hasText: 'separate edit.txt' }).click();
    await diff.getByText('+Keep this diff open', { exact: true }).waitFor();
    await staged.getByRole('button', { name: 'Unstage All', exact: true }).click();
    await staged.getByText('No staged changes.').waitFor();
    await diff.getByText('+Keep this diff open', { exact: true }).waitFor();
    assert.equal(git('diff', '--cached', '--name-only'), '');
    assert.equal(git('rev-parse', 'HEAD'), headBeforeStageAll);
    assert.equal(readFileSync(plan, 'utf8'), 'First commit\nStaged line\nUnstaged line\n');
    assert.equal(readFileSync(join(repo, 'release draft.txt'), 'utf8'), 'Feature from another branch\n');
    await close.click();

    await openFolder(empty);
    await history.getByText('This repository has no commits yet.').waitFor();
    await references.locator('[aria-current="true"]').getByText('master', { exact: true }).waitFor();
    await branchSearch.fill('masT');
    await references.getByRole('button', { name: /master/ }).waitFor();
    await branchSearch.fill('missing-topic');
    await references.getByText('No matching local branches.', { exact: true }).waitFor();
    await branchSearch.clear();
    await newBranch.click();
    await branchName.fill('first-work');
    await createBranch.click();
    await references.locator('[aria-current="true"]').getByText('first-work', { exact: true }).waitFor();
    await chooseBranchAction(references.getByRole('button', { name: /first-work/ }), 'rename-branch');
    await renameField.fill('initial-work');
    await rename.click();
    await references.locator('[aria-current="true"]').getByText('initial-work', { exact: true }).waitFor();
    writeFileSync(join(empty, 'initial.txt'), 'Awaiting first commit\n');
    execFileSync('git', ['-C', empty, 'config', 'user.name', 'Titan Test']);
    execFileSync('git', ['-C', empty, 'config', 'user.email', 'titan@example.test']);
    execFileSync('git', ['-C', empty, 'config', 'commit.gpgsign', 'false']);
    await localRow.click();
    const stageInitial = unstaged.getByRole('button', { name: 'Stage initial.txt', exact: true });
    await stageInitial.click();
    await staged.getByRole('button', { name: 'Unstage initial.txt', exact: true }).waitFor();
    assert.equal(await diff.isVisible(), false);
    await staged.getByRole('button', { name: 'Unstage initial.txt', exact: true }).click();
    await stageInitial.click();
    await staged.locator('button.file').filter({ hasText: 'initial.txt' }).click();
    await diff.getByText('+Awaiting first commit', { exact: true }).waitFor();
    await staged.getByRole('button', { name: 'Unstage All', exact: true }).click();
    await stageInitial.waitFor();
    assert.equal(await diff.isVisible(), false);
    await stageInitial.click();
    await titleField.fill('Initial commit from Git Titan');
    await commitButton.click();
    await history.getByRole('button', { name: /Initial commit from Git Titan/ }).waitFor();
    await staged.getByText('No staged changes.').waitFor();
    await localRow.getByText('0 files', { exact: true }).waitFor();
    assert.equal(execFileSync('git', ['-C', empty, 'log', '-1', '--format=%B'], { encoding: 'utf8' }).trim(), 'Initial commit from Git Titan');
    const tabs = page.getByRole('group', { name: 'Open repositories' });
    await tabs.getByRole('button', { name: 'sample repo', exact: true }).click();
    await tabs.getByRole('button', { name: 'sample repo', exact: true, pressed: true }).waitFor();
    await localRow.waitFor();
    assert.equal(await localRow.getAttribute('aria-pressed'), 'true');
    const referencesDivider = page.getByRole('separator', { name: 'Resize References' });
    const detailsDivider = page.getByRole('separator', { name: 'Resize details' });
    const formDivider = page.getByRole('separator', { name: 'Resize commit form' });
    const form = page.locator('.workspace:visible .commit-form');
    const initialWidths = [(await references.boundingBox()).width, (await form.boundingBox()).width];
    const initialFormHeight = (await form.boundingBox()).height;
    await dragDivider(referencesDivider, 30, 0);
    await detailsDivider.press('ArrowLeft');
    await dragDivider(formDivider, 0, -25);
    paneSizes.references = (await references.boundingBox()).width;
    paneSizes.details = (await form.boundingBox()).width;
    paneSizes.commit = (await form.boundingBox()).height;
    assert.ok(Math.abs(paneSizes.references - initialWidths[0] - 30) < 1);
    assert.ok(Math.abs(paneSizes.details - initialWidths[1] - 10) < 1);
    assert.ok(Math.abs(paneSizes.commit - initialFormHeight - 25) < 1);

    const shell = page.locator('.shell');
    const sidebarFits = await shell.evaluate((element) => {
      const sidebars = [...element.querySelectorAll('.sidebar, .local-inspector')].filter((sidebar) => sidebar.offsetHeight > 0);
      const lists = sidebars.flatMap((sidebar) => [...sidebar.querySelectorAll('.resizable-list-content')]);
      const extraRows = lists.map((list) => {
        const rows = document.createElement('div');
        rows.style.height = '1000px';
        list.append(rows);
        list.parentElement.style.setProperty('--drag-list-height', '800px');
        return rows;
      });
      element.style.height = '540px';
      try {
        return sidebars.map((sidebar) => {
          const bounds = sidebar.getBoundingClientRect();
          const sections = [...sidebar.querySelectorAll('.pane-divider, .commit-form, summary')];
          return {
            name: sidebar.getAttribute('aria-label'),
            fits: sidebar.scrollHeight <= sidebar.clientHeight + 1 &&
              sections.every((section) => section.getBoundingClientRect().bottom <= bounds.bottom + 1),
            scrolls: [...sidebar.querySelectorAll('.resizable-list-content')].every((list) =>
              list.clientHeight > 0 && list.scrollHeight > list.clientHeight),
          };
        });
      } finally {
        element.style.removeProperty('height');
        lists.forEach((list) => list.parentElement.style.removeProperty('--drag-list-height'));
        extraRows.forEach((rows) => rows.remove());
      }
    });
    assert.deepEqual(sidebarFits, [
      { name: 'Repository references', fits: true, scrolls: true },
      { name: 'Local changes', fits: true, scrolls: true },
    ]);

    await shell.evaluate((element) => { element.style.width = '780px'; });
    assert.ok((await references.boundingBox()).width < paneSizes.references);
    assert.ok((await form.boundingBox()).width < paneSizes.details);
    assert.ok((await history.boundingBox()).width >= 300);
    await shell.evaluate((element) => element.style.removeProperty('width'));

    await tabs.getByRole('button', { name: 'empty repo', exact: true }).click();
    await tabs.getByRole('button', { name: 'empty repo', exact: true, pressed: true }).waitFor();
    assert.equal((await references.boundingBox()).width, paneSizes.references);
    await references.locator('summary').filter({ hasText: 'Local branches' }).click();
    await references.locator('summary').filter({ hasText: 'Stashes' }).click();
    await references.getByRole('separator', { name: 'Resize stashes' }).waitFor({ state: 'hidden' });
    await openFolder(nested);
    await tabs.getByRole('button', { name: 'sample repo', exact: true, pressed: true }).waitFor();
    assert.equal((await form.boundingBox()).height, paneSizes.commit);
    assert.equal(await tabs.getByRole('button', { name: 'sample repo', exact: true }).count(), 1);
    await references.locator('summary').filter({ hasText: 'Remote branches' }).click();
    await references.locator('summary').filter({ hasText: 'Tags' }).click();
    await references.getByRole('separator', { name: 'Resize tags' }).waitFor({ state: 'hidden' });
    await page.getByRole('button', { name: 'Command history', exact: true }).click();
    const tabLabels = tabs.locator('.tab-label');
    assert.deepEqual(await tabLabels.allTextContents(), ['sample repo', 'empty repo']);
    await tabs.locator('.repository-tab').nth(1).dragTo(tabs.locator('.repository-tab').nth(0), { targetPosition: { x: 4, y: 10 } });
    await page.waitForFunction(() => [...document.querySelectorAll('.tab-label')].map((label) => label.textContent).join() === 'empty repo,sample repo');
    await tabs.getByRole('button', { name: 'sample repo', exact: true, pressed: true }).waitFor();
    assert.deepEqual(errors, []);
  } finally {
    await app.close();
  }

  // Keep the extra branches visible as individual rows instead of hiding them in one collapsed folder.
  for (let index = 0; index < 12; index++) git('branch', `ahead-in-list-${index}`);
  const restored = await launch();
  try {
    const page = await restored.firstWindow();
    const tabs = page.getByRole('group', { name: 'Open repositories' });
    await tabs.getByRole('button', { name: 'sample repo', exact: true, pressed: true }).waitFor();
    assert.deepEqual(await tabs.locator('.tab-label').allTextContents(), ['empty repo', 'sample repo']);
    await page.getByRole('region', { name: 'Commit history' }).getByRole('button', { name: /Commit staged plan/ }).waitFor();
    assert.equal((await page.getByRole('complementary', { name: 'Repository references' }).boundingBox()).width, paneSizes.references);
    assert.equal(await page.getByRole('button', { name: 'Local Changes', exact: true }).getAttribute('aria-pressed'), 'true');
    assert.equal((await page.getByRole('complementary', { name: 'Local changes' }).boundingBox()).width, paneSizes.details);
    const checkedOut = page.getByRole('complementary', { name: 'Repository references' }).locator('button[aria-current="true"]');
    const branchScroll = await checkedOut.evaluate((button) => {
      const list = button.closest('.resizable-list-content');
      const bounds = list.getBoundingClientRect();
      const row = button.getBoundingClientRect();
      return { scrollTop: list.scrollTop, listTop: bounds.top, listBottom: bounds.bottom, rowTop: row.top, rowBottom: row.bottom, scrollHeight: list.scrollHeight, clientHeight: list.clientHeight };
    });
    // Scroll positions and layout bounds can round to different fractional pixels.
    assert.ok(branchScroll.scrollTop > 0 && branchScroll.rowTop >= branchScroll.listTop - 1 && branchScroll.rowBottom <= branchScroll.listBottom + 1, JSON.stringify(branchScroll));
    const references = page.getByRole('complementary', { name: 'Repository references' });
    const commandHistory = page.getByRole('button', { name: 'Command history', exact: true });
    assert.equal(await commandHistory.getAttribute('aria-expanded'), 'true');
    assert.equal(await references.getByRole('separator', { name: 'Resize stashes' }).isVisible(), true);
    for (const name of ['Remote branches', 'Tags']) {
      const summary = references.locator('summary').filter({ hasText: name });
      assert.equal(await summary.evaluate((element) => element.parentElement.open), false);
      await summary.click();
    }
    await commandHistory.click();
    for (const [name, height] of [['local branches', '170'], ['remote branches', '68'], ['stashes', '210'], ['tags', '190']]) {
      assert.equal(await page.getByRole('separator', { name: `Resize ${name}` }).getAttribute('aria-valuenow'), height);
    }
    await page.getByRole('button', { name: 'Local Changes', exact: true }).click();
    await page.getByRole('separator', { name: 'Resize commit form' }).waitFor();
    assert.equal((await page.locator('.workspace:visible .commit-form').boundingBox()).height, paneSizes.commit);
    assert.equal(await page.getByRole('separator', { name: 'Resize staged files' }).getAttribute('aria-valuenow'), '68');
    assert.equal(await page.getByRole('separator', { name: 'Resize unstaged files' }).getAttribute('aria-valuenow'), '58');
    await tabs.getByRole('button', { name: 'Close sample repo' }).click();
    await tabs.getByRole('button', { name: 'empty repo', exact: true, pressed: true }).waitFor();
    assert.equal(await commandHistory.getAttribute('aria-expanded'), 'false');
    for (const name of ['Local branches', 'Stashes', 'Remote branches', 'Tags']) {
      const summary = references.locator('summary').filter({ hasText: name });
      const open = name === 'Remote branches' || name === 'Tags';
      assert.equal(await summary.evaluate((element) => element.parentElement.open), open, name);
    }
  } finally {
    await restored.close();
  }

  renameSync(empty, join(fixture, 'moved repo'));
  const unavailable = await launch();
  try {
    const page = await unavailable.firstWindow();
    await page.getByRole('heading', { name: 'Repository unavailable' }).waitFor();
    const tabs = page.getByRole('group', { name: 'Open repositories' });
    assert.deepEqual(await tabs.locator('.tab-label').allTextContents(), ['empty repo']);
    await tabs.getByRole('button', { name: 'Close empty repo' }).click();
    await page.getByRole('heading', { name: 'Open a repository' }).waitFor();
  } finally {
    await unavailable.close();
  }
});

test('delete multiple branches and nested branch folders', { timeout: 60_000 }, async (t) => {
  const fixture = mkdtempSync(join(tmpdir(), 'git-titan-bulk-branches-'));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const repo = join(fixture, 'repo');
  mkdirSync(repo);
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '-b', 'main');
  git('config', 'user.email', 'titan@example.test');
  git('config', 'user.name', 'Titan Test');
  git('config', 'commit.gpgsign', 'false');
  git('commit', '--allow-empty', '-m', 'Main commit');
  const uniqueTip = git('commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'Unique local work').trim();
  const remote = join(fixture, 'remote.git');
  git('init', '--bare', '-b', 'main', remote);
  git('remote', 'add', 'origin', remote);
  git('push', 'origin', 'main', 'main:refs/heads/cleanup/one', 'main:refs/heads/cleanup/nested/two');
  const app = await _electron.launch({ args: [resolve(__dirname, '..'), `--user-data-dir=${join(fixture, 'profile')}`] });
  try {
    const page = await app.firstWindow();
    await app.evaluate(({ dialog }, path) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] }); }, repo);
    await page.getByRole('button', { name: 'Open repository', exact: true }).click();
    const references = page.getByRole('complementary', { name: 'Repository references' });
    const mainBranch = references.getByRole('button', { name: 'main', exact: true });
    await mainBranch.waitFor();
    git('branch', 'bulk/merged');
    git('branch', 'bulk/nested/merged');
    git('branch', 'bulk/nested/unmerged', uniqueTip);
    git('branch', 'bulk-outside');
    git('branch', 'keep');
    const bulkFolder = references.getByRole('button', { name: 'bulk', exact: true });
    await bulkFolder.waitFor({ timeout: 10_000 });
    await expandFolder(references, 'bulk');
    await expandFolder(references, 'nested');
    const branch = (name) => references.getByRole('button', { name, exact: true });
    const modifier = process.platform === 'darwin' ? 'Meta' : 'Control';
    await branch('bulk/nested/merged').click();
    await branch('bulk/merged').click({ modifiers: ['Shift'] });
    for (const name of ['bulk/nested/merged', 'bulk/nested/unmerged', 'bulk/merged']) {
      assert.equal(await branch(name).getAttribute('aria-pressed'), 'true');
    }
    await branch('bulk-outside').click({ modifiers: [modifier] });
    await branch('keep').click({ modifiers: [modifier] });
    assert.equal(await branch('keep').getAttribute('aria-pressed'), 'true');
    await branch('keep').click({ modifiers: [modifier] });
    assert.equal(await branch('keep').getAttribute('aria-pressed'), 'false');
    assert.equal(await mainBranch.isDisabled(), false);

    async function openDeletionMenu(row, action, label) {
      await app.evaluate(({ Menu }) => {
        const popup = Menu.prototype.popup;
        globalThis.branchDeletionMenu = new Promise((resolve) => {
          Menu.prototype.popup = function () {
            Menu.prototype.popup = popup;
            globalThis.pendingBranchDeletionMenu = this;
            resolve(this.items.map((item) => item.label));
          };
        });
      });
      await row.click({ button: 'right' });
      assert.deepEqual(await app.evaluate(() => globalThis.branchDeletionMenu), [label]);
      assert.equal(await page.getByRole('dialog', { name: 'Delete selected branches?' }).count(), 0);
      await app.evaluate((_electron, id) => globalThis.pendingBranchDeletionMenu.getMenuItemById(id).click(), action);
    }

    await openDeletionMenu(branch('bulk/nested/unmerged'), 'delete-branches', 'Delete branches…');
    const bulkDialog = page.getByRole('dialog', { name: 'Delete selected branches?' });
    await bulkDialog.getByText('bulk/nested/unmerged (local)', { exact: true }).waitFor();
    await bulkDialog.getByRole('button', { name: 'Delete 4 branches' }).click();
    const bulkForce = page.getByRole('dialog', { name: 'Force delete branches?' });
    await bulkForce.getByText('bulk/nested/unmerged (local)', { exact: true }).waitFor();
    assert.equal(git('branch', '--list', 'bulk/merged', 'bulk/nested/merged', 'bulk-outside'), '');
    assert.equal(git('rev-parse', 'refs/heads/bulk/nested/unmerged').trim(), uniqueTip);
    await bulkForce.getByRole('button', { name: 'Force delete 1 branch' }).click();
    await bulkFolder.waitFor({ state: 'hidden' });
    assert.equal(git('branch', '--list', 'bulk/*'), '');
    assert.equal(git('branch', '--show-current').trim(), 'main');
    assert.match(git('branch', '--list', 'keep'), /keep/);

    await expandFolder(references, 'origin');
    const cleanupFolder = references.getByRole('button', { name: 'cleanup', exact: true });
    await openDeletionMenu(cleanupFolder, 'delete-branch-directory', 'Delete directory…');
    await bulkDialog.getByText('cleanup/nested/two (remote: origin)', { exact: true }).waitFor();
    await bulkDialog.getByRole('button', { name: 'Delete 2 branches' }).click();
    await cleanupFolder.waitFor({ state: 'hidden' });
    assert.equal(git('ls-remote', '--heads', 'origin', 'refs/heads/cleanup/*'), '');
    assert.match(git('ls-remote', '--heads', 'origin', 'refs/heads/main'), /refs\/heads\/main/);

    git('switch', '-c', 'local-folder/current');
    git('branch', 'local-folder/other');
    git('branch', 'local-folder/nested/deep');
    const localFolder = references.getByRole('button', { name: 'local-folder', exact: true });
    await localFolder.waitFor({ timeout: 10_000 });
    await openDeletionMenu(localFolder, 'delete-branch-directory', 'Delete directory…');
    await bulkDialog.getByText('local-folder/nested/deep (local)', { exact: true }).waitFor();
    assert.equal(await bulkDialog.getByText('local-folder/current (local)', { exact: true }).count(), 0);
    await bulkDialog.getByRole('button', { name: 'Delete 2 branches' }).click();
    await bulkDialog.waitFor({ state: 'hidden' });
    await expandFolder(references, 'local-folder');
    await branch('local-folder/other').waitFor({ state: 'hidden' });
    assert.match(git('branch', '--list', 'local-folder/*'), /local-folder\/current/);
    assert.equal(git('branch', '--list', 'local-folder/other', 'local-folder/nested/deep'), '');
    assert.equal(git('branch', '--show-current').trim(), 'local-folder/current');
  } finally {
    await app.close();
  }
});

test('refresh remote branches and tags only while focused or on manual fetch', { timeout: 80_000 }, async (t) => {
  const fixture = mkdtempSync(join(tmpdir(), 'git-titan-auto-fetch-'));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const repo = join(fixture, 'repo');
  const remote = join(fixture, 'remote.git');
  const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git(fixture, 'init', '-b', 'main', repo);
  git(fixture, 'init', '--bare', '-b', 'main', remote);
  git(repo, 'config', 'user.name', 'Titan Test');
  git(repo, 'config', 'user.email', 'titan@example.test');
  git(repo, 'config', 'commit.gpgsign', 'false');
  git(repo, 'commit', '--allow-empty', '-m', 'Initial commit');
  const head = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'remote', 'add', 'origin', remote);
  git(repo, 'push', '-u', 'origin', 'main');
  git(repo, 'tag', 'local-only');
  git(repo, 'config', '--add', 'remote.origin.fetch', '+refs/tags/*:refs/tags/*');
  git(repo, 'config', '--add', 'remote.origin.fetch', '^refs/heads/private/*');
  git(repo, 'config', '--add', 'remote.origin.fetch', '+refs/heads/server-initial:refs/remotes/origin/initial-alias');
  git(remote, 'update-ref', 'refs/heads/server-initial', head);
  git(remote, 'update-ref', 'refs/heads/private/excluded', head);
  git(remote, '-c', 'user.name=Titan Test', '-c', 'user.email=titan@example.test', 'tag', '-a', '-m', 'Initial release', 'initial-release', head);
  const fetchHead = join(repo, '.git', 'FETCH_HEAD');
  writeFileSync(fetchHead, 'original fetch head\n');
  const dirty = join(repo, 'untracked.txt');
  writeFileSync(dirty, 'Uncommitted work\n');

  const app = await _electron.launch({ args: [resolve(__dirname, '..'), `--user-data-dir=${join(fixture, 'profile')}`] });
  try {
    const page = await app.firstWindow();
    await app.evaluate(({ app, BrowserWindow }) => {
      if (process.platform === 'darwin') app.focus({ steal: true });
      BrowserWindow.getAllWindows()[0].focus();
    });
    await page.waitForFunction(() => document.hasFocus());
    await app.evaluate(({ dialog }, path) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] }); }, repo);
    await page.getByRole('button', { name: 'Open repository', exact: true }).click();
    const references = page.getByRole('complementary', { name: 'Repository references' });
    await expandFolder(references, 'origin', 10_000);
    const initial = references.getByRole('button', { name: 'origin/server-initial', exact: true });
    await initial.waitFor({ timeout: 12_000 });
    const alias = references.getByRole('button', { name: 'origin/initial-alias', exact: true });
    await alias.waitFor();
    assert.equal(git(repo, 'rev-parse', 'refs/remotes/origin/server-initial'), head);
    const tagsSection = references.locator('summary').filter({ hasText: 'Tags' });
    if (!(await tagsSection.evaluate((summary) => summary.parentElement.open))) await tagsSection.click();
    await references.getByRole('button', { name: 'initial-release', exact: true }).waitFor();
    assert.equal(git(repo, 'rev-parse', 'refs/tags/initial-release^{}'), head);

    await app.evaluate(({ BrowserWindow }) => {
      globalThis.repositoryWindow = BrowserWindow.getAllWindows()[0];
      globalThis.focusTestWindow = new BrowserWindow({ width: 200, height: 120, show: false });
      return new Promise((resolve) => {
        globalThis.focusTestWindow.once('focus', () => resolve());
        globalThis.focusTestWindow.show();
      });
    });
    assert.equal(await app.evaluate(() => globalThis.repositoryWindow.isFocused()), false);
    const tip = git(remote, '-c', 'user.name=Titan Test', '-c', 'user.email=titan@example.test',
      'commit-tree', `${head}^{tree}`, '-p', head, '-m', 'New remote work');
    git(remote, 'update-ref', 'refs/heads/server-new', tip);
    git(remote, 'update-ref', '-d', 'refs/heads/server-initial');
    git(remote, 'update-ref', 'refs/tags/remote-release', tip);
    git(remote, 'update-ref', '-d', 'refs/tags/initial-release');
    await new Promise((resolve) => setTimeout(resolve, 33_000));
    assert.equal(await app.evaluate(() => globalThis.repositoryWindow.isFocused()), false);
    assert.equal(git(repo, 'for-each-ref', '--format=%(refname)', 'refs/remotes/origin/server-new'), '');
    assert.equal(git(repo, 'tag', '--list', 'remote-release'), '');
    assert.equal(git(repo, 'rev-parse', 'refs/remotes/origin/server-initial'), head);

    await app.evaluate(({ app }) => {
      globalThis.focusTestWindow.destroy();
      if (process.platform === 'darwin') app.focus({ steal: true });
      globalThis.repositoryWindow.focus();
    });
    await page.waitForFunction(() => document.hasFocus());
    await references.getByRole('button', { name: 'origin/server-new', exact: true }).waitFor({ timeout: 10_000 });
    await references.getByRole('button', { name: 'remote-release', exact: true }).waitFor();
    await initial.waitFor({ state: 'hidden' });
    await alias.waitFor({ state: 'hidden' });
    assert.equal(git(repo, 'rev-parse', 'refs/remotes/origin/server-new'), tip);
    assert.equal(git(repo, 'for-each-ref', '--format=%(refname)', 'refs/remotes/origin/server-initial', 'refs/remotes/origin/private'), '');
    assert.equal(git(repo, 'rev-parse', 'HEAD'), head);
    assert.equal(git(repo, 'rev-parse', 'refs/tags/local-only'), head);
    assert.equal(git(repo, 'rev-parse', 'refs/tags/initial-release^{}'), head);
    assert.equal(readFileSync(fetchHead, 'utf8'), 'original fetch head\n');
    assert.equal(readFileSync(dirty, 'utf8'), 'Uncommitted work\n');
    await page.getByRole('button', { name: /New remote work/ }).waitFor();

    const remoteSection = references.locator('summary').filter({ hasText: 'Remote branches' });
    async function requestFetch(section = remoteSection) {
      await app.evaluate(({ Menu }) => {
        const popup = Menu.prototype.popup;
        globalThis.remoteBranchesMenu = new Promise((resolve) => {
          Menu.prototype.popup = function () {
            Menu.prototype.popup = popup;
            const fetch = this.getMenuItemById('fetch-remote-branches');
            resolve({ labels: this.items.map(({ label }) => label), enabled: fetch.enabled });
            fetch.click();
          };
        });
      });
      await section.click({ button: 'right' });
      assert.deepEqual(await app.evaluate(() => globalThis.remoteBranchesMenu), { labels: ['Fetch'], enabled: true });
    }

    git(remote, 'update-ref', 'refs/heads/manual-refresh', tip);
    git(remote, 'update-ref', '-d', 'refs/heads/server-new');
    const tagOnlyTip = git(remote, '-c', 'user.name=Titan Test', '-c', 'user.email=titan@example.test',
      'commit-tree', `${head}^{tree}`, '-p', head, '-m', 'Tag-only remote work');
    git(remote, 'update-ref', 'refs/tags/manual-release', tagOnlyTip);
    await requestFetch(tagsSection);
    await page.getByRole('status').filter({ hasText: 'Fetch complete.' }).waitFor({ timeout: 10_000 });
    await references.getByRole('button', { name: 'origin/manual-refresh', exact: true }).waitFor();
    await references.getByRole('button', { name: 'origin/server-new', exact: true }).waitFor({ state: 'hidden' });
    await references.getByRole('button', { name: 'manual-release', exact: true }).waitFor();
    assert.equal(git(repo, 'rev-parse', 'refs/tags/manual-release'), tagOnlyTip);
    await page.getByRole('button', { name: /Tag-only remote work/ }).waitFor();

    git(repo, 'remote', 'add', 'unavailable', join(fixture, 'missing.git'));
    git(remote, 'update-ref', 'refs/heads/partial-fetch', tip);
    git(remote, 'update-ref', 'refs/tags/local-only', tip);
    await requestFetch();
    const fetchError = page.getByRole('alertdialog', { name: 'Git error' });
    await fetchError.getByText(/unavailable:/).waitFor({ timeout: 10_000 });
    await fetchError.getByRole('button', { name: 'Close' }).click();
    await references.getByRole('button', { name: 'origin/partial-fetch', exact: true }).waitFor();
    assert.equal(git(repo, 'rev-parse', 'refs/tags/local-only'), head);
  } finally {
    await app.close();
  }
});

test('publish, push, pull, check out and delete branches through local Git remotes', { timeout: 60_000 }, async (t) => {
  const fixture = mkdtempSync(join(tmpdir(), 'git-titan-sync-'));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const repo = join(fixture, 'worktree');
  const origin = join(fixture, 'origin.git');
  const backup = join(fixture, 'backup.git');
  const peer = join(fixture, 'peer');
  const profile = join(fixture, 'profile');
  mkdirSync(profile);

  function git(folder, ...args) {
    return execFileSync('git', ['-C', folder, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  }

  function commit(folder, filename, subject) {
    writeFileSync(join(folder, filename), `${subject}\n`);
    git(folder, 'add', '--', filename);
    git(folder, '-c', 'user.name=Titan Test', '-c', 'user.email=titan@example.test', '-c', 'commit.gpgsign=false', 'commit', '--message', subject);
    return git(folder, 'rev-parse', 'HEAD');
  }

  git(fixture, 'init', '-b', 'main', repo);
  git(fixture, 'init', '--bare', '-b', 'main', origin);
  git(fixture, 'init', '--bare', '-b', 'main', backup);
  git(repo, 'config', 'core.autocrlf', 'false');
  git(repo, 'remote', 'add', 'origin', origin);
  git(repo, 'remote', 'add', 'backup', backup);
  const initial = commit(repo, 'start.txt', 'Start remote workflow');

  const app = await _electron.launch({ args: [resolve(__dirname, '..'), `--user-data-dir=${profile}`] });
  try {
    const page = await app.firstWindow();
    await app.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
    }, repo);
    await page.getByRole('button', { name: 'Open repository' }).click();
    const actions = page.getByRole('group', { name: 'Remote actions' });
    const pull = actions.getByRole('button', { name: 'Pull', exact: true });
    const push = actions.getByRole('button', { name: 'Push', exact: true });
    const history = page.getByRole('region', { name: 'Commit history' });
    const alert = page.getByRole('alert');

    await pull.click();
    await alert.filter({ hasText: 'needs an upstream' }).waitFor();
    await push.click();
    const setup = page.getByRole('form', { name: 'Push to a remote' });
    await setup.getByRole('combobox', { name: 'Remote' }).selectOption('backup');
    await setup.getByRole('button', { name: 'Push and set upstream' }).click();
    await page.getByRole('status').filter({ hasText: 'Push complete.' }).waitFor();
    assert.equal(git(repo, 'config', '--get', 'branch.main.remote').trim(), 'backup');
    assert.equal(git(backup, 'rev-parse', 'refs/heads/main'), initial);
    assert.equal(git(origin, 'for-each-ref', '--format=%(refname)', 'refs/heads'), '');
    git(repo, 'branch', 'obsolete');
    git(repo, 'config', 'remote.origin.fetch', '+refs/heads/obsolete:refs/remotes/origin/obsolete');
    git(repo, 'config', '--add', 'remote.origin.fetch', '+refs/heads/obsolete:refs/remotes/origin/cleanup');
    git(repo, 'push', 'origin', 'refs/heads/obsolete');
    git(repo, 'push', 'backup', 'refs/heads/obsolete');
    git(repo, 'fetch', 'origin');

    git(fixture, 'clone', backup, peer);
    const incoming = commit(peer, 'incoming.txt', 'Pull this commit');
    git(peer, 'push', 'origin', 'main');
    const mainBranch = page.getByRole('complementary', { name: 'Repository references' }).getByRole('button', { name: 'main', exact: true });
    await mainBranch.click();
    await history.getByRole('button', { name: /Start remote workflow/, pressed: true }).waitFor();
    await pull.click();
    const pulledNotice = page.getByRole('status').filter({ hasText: 'Pull complete.' });
    await pulledNotice.waitFor();
    assert.equal(git(repo, 'rev-parse', 'HEAD'), incoming);
    await history.getByRole('button', { name: /Pull this commit/, pressed: true }).waitFor();
    await page.getByRole('complementary', { name: 'Commit details' }).getByRole('heading', { name: 'Pull this commit' }).waitFor();
    await pulledNotice.waitFor({ state: 'hidden', timeout: 9_000 });

    const outgoing = commit(repo, 'outgoing.txt', 'Push this commit');
    await push.click();
    await page.getByRole('status').filter({ hasText: 'Push complete.' }).waitFor();
    assert.equal(git(backup, 'rev-parse', 'refs/heads/main'), outgoing);

    git(peer, 'pull', '--ff-only');
    const remoteHead = commit(peer, 'remote.txt', 'Remote side of divergence');
    git(peer, 'push', 'origin', 'main');
    const localHead = commit(repo, 'local.txt', 'Local side of divergence');
    git(repo, 'config', 'pull.rebase', 'true');
    await pull.click();
    await alert.filter({ hasText: /fast-forward/i }).waitFor();
    assert.equal(git(repo, 'rev-parse', 'HEAD'), localHead);
    await history.getByRole('button', { name: /Remote side of divergence/ }).waitFor();
    await push.click();
    await alert.filter({ hasText: /non-fast-forward|fetch first/i }).waitFor();
    assert.equal(git(backup, 'rev-parse', 'refs/heads/main'), remoteHead);

    const refs = page.getByRole('complementary', { name: 'Repository references' });
    await expandFolder(refs, 'origin');
    await expandFolder(refs, 'backup');
    const remoteBranch = refs.getByRole('button', { name: 'origin/cleanup', exact: true });
    const confirmation = page.getByRole('dialog', { name: 'Delete remote branch?' });
    const gitError = page.getByRole('alertdialog', { name: 'Git error' });
    async function requestDeletion(ref = remoteBranch, text = 'Delete obsolete from remote origin?') {
      await app.evaluate(({ Menu }) => {
        const popup = Menu.prototype.popup;
        Menu.prototype.popup = function () {
          Menu.prototype.popup = popup;
          this.getMenuItemById('delete-remote-branch').click();
        };
      });
      await ref.click({ button: 'right' });
      await confirmation.or(gitError).waitFor();
      assert.equal(await gitError.isVisible(), false, await gitError.allTextContents());
      await confirmation.getByText(text, { exact: true }).waitFor();
    }
    await requestDeletion(refs.getByRole('button', { name: 'backup/main', exact: true }), 'Delete main from remote backup?');
    await confirmation.getByRole('button', { name: 'Delete branch' }).click();
    await gitError.getByText(/“main” is the default branch on “backup”/).waitFor();
    await gitError.getByRole('button', { name: 'Close' }).click();
    assert.equal(git(backup, 'rev-parse', 'refs/heads/main'), remoteHead);

    await requestDeletion();
    await confirmation.getByRole('button', { name: 'Cancel' }).click();
    assert.equal(git(origin, 'rev-parse', 'refs/heads/obsolete'), initial);

    await requestDeletion();
    git(peer, 'push', origin, 'main:refs/heads/obsolete');
    await confirmation.getByRole('button', { name: 'Delete branch' }).click();
    await gitError.getByText(/stale info/).waitFor();
    await gitError.getByRole('button', { name: 'Close' }).click();
    assert.equal(git(origin, 'rev-parse', 'refs/heads/obsolete'), remoteHead);

    git(repo, 'fetch', 'origin');
    await requestDeletion();
    await confirmation.getByRole('button', { name: 'Delete branch' }).click();
    await page.locator('.toast-area').getByRole('status').filter({ hasText: 'Deleted origin/cleanup.' }).waitFor();
    await remoteBranch.waitFor({ state: 'hidden' });
    assert.equal(git(origin, 'for-each-ref', '--format=%(refname)', 'refs/heads/obsolete'), '');
    assert.equal(git(repo, 'for-each-ref', '--format=%(refname)', 'refs/remotes/origin/'), '');
    assert.equal(git(repo, 'rev-parse', 'refs/heads/obsolete'), initial);
    assert.equal(git(backup, 'rev-parse', 'refs/heads/obsolete'), initial);

    git(peer, 'switch', '-c', 'feature');
    const feature = commit(peer, 'feature.txt', 'Remote feature work');
    git(peer, 'push', 'origin', 'feature');
    git(repo, 'fetch', 'backup');
    const remoteFeature = refs.getByRole('button', { name: 'backup/feature', exact: true });
    await remoteFeature.dblclick();
    await page.locator('.toast-area').getByRole('status').filter({ hasText: 'Created feature tracking backup/feature.' }).waitFor();
    assert.equal(git(repo, 'symbolic-ref', '--short', 'HEAD').trim(), 'feature');
    assert.equal(git(repo, 'rev-parse', 'HEAD'), feature);
    assert.equal(git(repo, 'config', '--get', 'branch.feature.remote').trim(), 'backup');
    assert.equal(git(repo, 'config', '--get', 'branch.feature.merge').trim(), 'refs/heads/feature');
    await refs.getByRole('button', { name: 'feature', exact: true }).and(refs.locator('[aria-current="true"]')).waitFor();

    git(repo, 'switch', 'main');
    await refs.getByRole('button', { name: 'main', exact: true }).and(refs.locator('[aria-current="true"]')).waitFor();
    await app.evaluate(({ Menu }) => {
      const popup = Menu.prototype.popup;
      Menu.prototype.popup = function () {
        Menu.prototype.popup = popup;
        this.getMenuItemById('checkout-remote-branch').click();
      };
    });
    await remoteFeature.click({ button: 'right' });
    await page.locator('.toast-area').getByRole('status').filter({ hasText: 'Switched to feature.' }).waitFor();
    assert.equal(git(repo, 'symbolic-ref', '--short', 'HEAD').trim(), 'feature');

    await refs.getByRole('button', { name: 'backup/obsolete', exact: true }).focus();
    await page.keyboard.press('Enter');
    await gitError.getByText(/A local branch named “obsolete” already exists and does not track backup\/obsolete/).waitFor();
    await gitError.getByRole('button', { name: 'Close' }).click();
    assert.equal(git(repo, 'symbolic-ref', '--short', 'HEAD').trim(), 'feature');
  } finally {
    await app.close();
  }
});

test('save, apply, pop and remove stashes from the desktop app', { timeout: 60_000 }, async (t) => {
  const fixture = mkdtempSync(join(tmpdir(), 'git-titan-stash-'));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const repo = join(fixture, 'worktree');
  const profile = join(fixture, 'profile');
  mkdirSync(repo);
  mkdirSync(profile);

  function git(...args) {
    return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  }

  git('init', '-b', 'main');
  git('config', 'core.autocrlf', 'false');
  git('config', 'user.name', 'Titan Test');
  git('config', 'user.email', 'titan@example.test');
  git('config', 'commit.gpgsign', 'false');
  const tracked = join(repo, 'tracked.txt');
  const context = Array.from({ length: 5_000 }, (_, index) => `Unchanged line ${index + 1}\n`).join('');
  writeFileSync(tracked, context + 'Original\n');
  git('add', '--', 'tracked.txt');
  git('commit', '-m', 'Stash test base');
  writeFileSync(tracked, context + 'Staged edit\n');
  git('add', '--', 'tracked.txt');
  writeFileSync(tracked, context + 'Staged edit\nUnstaged edit\n');
  writeFileSync(join(repo, 'untracked.txt'), 'Untracked edit\n');
  const originalStatus = git('status', '--porcelain=v2', '-z');

  const app = await _electron.launch({ args: [resolve(__dirname, '..'), `--user-data-dir=${profile}`] });
  try {
    const page = await app.firstWindow();
    await app.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
    }, repo);
    const open = page.getByRole('button', { name: 'Open repository' });
    await open.click();
    const history = page.getByRole('region', { name: 'Commit history' });
    const local = page.getByRole('complementary', { name: 'Local changes' });
    const actions = page.getByRole('group', { name: 'Repository actions' });
    const stash = actions.getByRole('button', { name: 'Stash', exact: true });
    const applyStash = actions.getByRole('button', { name: 'Apply stash', exact: true });
    const popStash = actions.getByRole('button', { name: 'Pop stash', exact: true });
    const removeStash = actions.getByRole('button', { name: 'Remove stash', exact: true });
    const stashSection = page.locator('.stash-section');
    const stashDetails = page.getByRole('complementary', { name: 'Stash details' });
    const diff = page.getByRole('region', { name: 'Diff viewer' });
    const closeDiff = diff.getByRole('button', { name: 'Close diff' });
    const localRow = history.getByRole('button', { name: 'Local Changes' });
    const notify = (message) => page.getByRole('status').filter({ hasText: message });

    git('stash', 'push', '-m', 'Created in terminal', '--include-untracked');
    const terminalStash = history.getByRole('button', { name: /Created in terminal/ });
    await terminalStash.waitFor({ timeout: 10_000 });
    git('stash', 'pop', '--index');
    await terminalStash.waitFor({ state: 'hidden', timeout: 10_000 });
    assert.equal(git('status', '--porcelain=v2', '-z'), originalStatus);

    await localRow.click();
    const headers = await history.getByText('Graph', { exact: true }).boundingBox();
    const localBounds = await localRow.boundingBox();
    assert.ok(headers.y + headers.height < localBounds.y);
    await page.locator('.stash-section > summary').click();
    await stash.click();
    await notify('Changes stashed.').waitFor();
    await local.getByText('No staged changes.').waitFor();
    await local.getByText('No unstaged changes.').waitFor();
    await localRow.getByText('0 files', { exact: true }).waitFor();
    assert.equal(git('status', '--porcelain=v2', '-z'), '');
    assert.equal(readFileSync(tracked, 'utf8'), context + 'Original\n');
    const sidebarStash = stashSection.getByRole('button', { name: /On main: WIP on main/ });
    const graphStash = history.getByRole('button', { name: /On main: WIP on main/ });
    await sidebarStash.waitFor({ state: 'hidden' });
    await stashSection.locator('summary').click();
    await sidebarStash.click();
    assert.equal(await graphStash.getAttribute('aria-pressed'), 'true');
    assert.equal(await sidebarStash.getAttribute('aria-pressed'), 'true');
    await applyStash.waitFor();
    await popStash.waitFor();
    const stashBounds = await graphStash.boundingBox();
    assert.ok(headers.y + headers.height < stashBounds.y);

    await stashDetails.getByRole('region', { name: 'Staged files', exact: true }).getByRole('button', { name: /tracked.txt/ }).click();
    await diff.getByText('+Staged edit', { exact: true }).waitFor();
    assert.equal(await diff.getByText('+Unstaged edit', { exact: true }).count(), 0);
    const numbers = (line) => diff.locator('.patch-row').filter({ has: page.getByText(line, { exact: true }) })
      .locator('.patch-number').allTextContents();
    assert.deepEqual(await numbers('-Original'), ['5001', '']);
    assert.deepEqual(await numbers('+Staged edit'), ['', '5001']);
    assert.equal(await diff.getByText('Unchanged line 1', { exact: true }).count(), 0);
    await diff.getByRole('button', { name: 'Show whole file' }).click();
    await diff.getByText('Unchanged line 1', { exact: true }).waitFor();
    assert.deepEqual(await numbers('Unchanged line 1'), ['1', '1']);
    await diff.getByRole('button', { name: 'Show more lines' }).click();
    await diff.getByText('Unchanged line 5000', { exact: true }).waitFor();
    assert.deepEqual(await numbers('+Staged edit'), ['', '5001']);
    await diff.getByRole('button', { name: 'Show changes only' }).click();
    await diff.getByText('+Staged edit', { exact: true }).waitFor();
    assert.equal(await diff.getByText('Unchanged line 1', { exact: true }).count(), 0);
    await closeDiff.click();
    await stashDetails.getByRole('region', { name: 'Unstaged files', exact: true }).getByRole('button', { name: /tracked.txt/ }).click();
    await diff.getByText('+Unstaged edit', { exact: true }).waitFor();
    await closeDiff.click();
    await stashDetails.getByRole('region', { name: 'Untracked files', exact: true }).getByRole('button', { name: /untracked.txt/ }).click();
    await diff.getByText('+Untracked edit', { exact: true }).waitFor();
    await closeDiff.click();
    await history.getByRole('button', { name: /Stash test base/ }).click();
    await applyStash.waitFor({ state: 'hidden' });
    await popStash.waitFor({ state: 'hidden' });
    await graphStash.click();
    assert.equal(await sidebarStash.getAttribute('aria-pressed'), 'true');

    await open.click();
    await open.waitFor();
    assert.equal(await history.locator('.commit-row').count(), 1);
    await sidebarStash.click();
    await stashSection.locator('summary').click();
    await applyStash.click();
    await notify('Stash applied.').waitFor();
    assert.equal(git('status', '--porcelain=v2', '-z'), originalStatus);
    assert.equal(git('stash', 'list', '--format=%gs').trim(), 'On main: WIP on main');
    await localRow.click();
    await local.getByRole('button', { name: 'Unstage tracked.txt' }).waitFor();

    await stash.click();
    await notify('Changes stashed.').waitFor();
    assert.equal(git('status', '--porcelain'), '');
    assert.deepEqual(git('stash', 'list', '--format=%gs').trim().split('\n'), ['On main: WIP on main', 'On main: WIP on main']);
    await stashSection.locator('summary').click();
    await stashSection.getByRole('button', { name: 'stash@{0} On main: WIP on main', exact: true }).click();
    await stashSection.locator('summary').click();
    await popStash.click();
    await notify('Stash popped.').waitFor();
    await popStash.waitFor({ state: 'hidden' });
    assert.equal(await localRow.getAttribute('aria-pressed'), 'true');
    assert.equal(git('status', '--porcelain=v2', '-z'), originalStatus);
    assert.equal(git('stash', 'list', '--format=%gs').trim(), 'On main: WIP on main');
    await local.getByRole('button', { name: 'Unstage tracked.txt' }).waitFor();
    await stashSection.locator('summary').click();
    await page.getByRole('button', { name: 'Pop stash@{0}' }).click();
    const dialog = page.getByRole('alertdialog', { name: 'Git error' });
    await dialog.waitFor();
    await dialog.getByRole('button', { name: 'Close' }).click();
    assert.equal(await stashSection.getByRole('alert').count(), 0);
    assert.equal(git('stash', 'list', '--format=%gs').trim(), 'On main: WIP on main');

    const beforeRemoval = git('status', '--porcelain=v2', '-z');
    const confirmRemove = page.getByRole('dialog', { name: 'Remove stash?' });
    await graphStash.click();
    await removeStash.click();
    await confirmRemove.getByText(/stash@\{0\} · On main: WIP on main/).waitFor();
    await confirmRemove.getByRole('button', { name: 'Cancel' }).click();
    await stashSection.getByRole('button', { name: 'Remove stash@{0}', exact: true }).click();
    await confirmRemove.getByRole('button', { name: 'Cancel' }).click();
    assert.equal(git('stash', 'list', '--format=%gs').trim(), 'On main: WIP on main');

    for (const entry of [sidebarStash, graphStash]) {
      await app.evaluate(({ Menu }) => {
        const popup = Menu.prototype.popup;
        Menu.prototype.popup = function () {
          Menu.prototype.popup = popup;
          this.getMenuItemById('remove-stash').click();
        };
      });
      await entry.click({ button: 'right' });
      await confirmRemove.getByText(/WIP on main/).waitFor();
      if (entry === sidebarStash) await confirmRemove.getByRole('button', { name: 'Cancel' }).click();
    }
    await confirmRemove.getByRole('button', { name: 'Remove stash', exact: true }).click();
    await notify('Stash removed.').waitFor();
    await graphStash.waitFor({ state: 'hidden' });
    await sidebarStash.waitFor({ state: 'hidden' });
    await removeStash.waitFor({ state: 'hidden' });
    assert.equal(git('stash', 'list'), '');
    assert.equal(git('status', '--porcelain=v2', '-z'), beforeRemoval);
  } finally {
    await app.close();
  }
});

test('place stashes in the history above the commit they were created on', { timeout: 30_000 }, async (t) => {
  const fixture = mkdtempSync(join(tmpdir(), 'git-titan-stash-order-'));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const repo = join(fixture, 'worktree');
  const profile = join(fixture, 'profile');
  mkdirSync(repo);
  mkdirSync(profile);

  function git(...args) {
    return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  }
  function commit(subject) {
    writeFileSync(join(repo, 'log.txt'), `${subject}\n`);
    git('add', '--', 'log.txt');
    git('commit', '-m', subject);
  }
  function stash(message) {
    writeFileSync(join(repo, 'log.txt'), `${message}\n`);
    git('stash', 'push', '-m', message);
  }

  git('init', '-b', 'main');
  git('config', 'user.name', 'Titan Test');
  git('config', 'user.email', 'titan@example.test');
  git('config', 'commit.gpgsign', 'false');
  commit('First commit');
  stash('Stashed on first');
  commit('Second commit');
  stash('Stashed on second');
  commit('Third commit');

  const app = await _electron.launch({ args: [resolve(__dirname, '..'), `--user-data-dir=${profile}`] });
  try {
    const page = await app.firstWindow();
    await app.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
    }, repo);
    await page.getByRole('button', { name: 'Open repository' }).click();
    const history = page.getByRole('region', { name: 'Commit history' });
    await history.getByRole('button', { name: /Stashed on first/ }).waitFor();
    const rows = await history.locator('.commit-row, .stash-row').allTextContents();
    const order = ['Third commit', 'Stashed on second', 'Second commit', 'Stashed on first', 'First commit'];
    assert.deepEqual(rows.map((row) => order.find((label) => row.includes(label))), order);
  } finally {
    await app.close();
  }
});

test('generate editable commit messages with each installed CLI command', { timeout: 60_000 }, async (t) => {
  const fixture = mkdtempSync(join(tmpdir(), 'git-titan-agents-'));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const repo = join(fixture, 'repo');
  const profile = join(fixture, 'profile');
  const windows = process.platform === 'win32';
  const shims = windows ? join(fixture, 'bin') : join(fixture, '.local', 'bin');
  const shellShims = join(fixture, 'shell-bin');
  const runner = join(fixture, 'agent.cjs');
  mkdirSync(profile);
  mkdirSync(shims, { recursive: true });
  mkdirSync(shellShims);
  execFileSync('git', ['init', '-qb', 'main', repo]);
  const modified = join(repo, 'feature.txt');
  writeFileSync(modified, 'STAGED_EDIT @example\n');
  execFileSync('git', ['-C', repo, '-c', 'core.autocrlf=false', 'add', 'feature.txt']);
  writeFileSync(modified, 'STAGED_EDIT @example\nUNSTAGED_ONLY\n');
  writeFileSync(join(repo, 'untracked.txt'), 'UNTRACKED_ONLY\n');
  const status = () => execFileSync('git', ['-C', repo, 'status', '--porcelain=v2', '-z'], { encoding: 'utf8' });
  const before = status();

  writeFileSync(runner, String.raw`
const assert = require('node:assert/strict');
const fs = require('node:fs');
const [agent, ...args] = process.argv.slice(2);
if (agent === 'codex' && args[0] === '--version') {
  console.log('codex-cli 999.0.0');
  process.exit(0);
}
if (fs.existsSync(process.env.TITAN_TEST_AGENT_FAILURE)) {
  console.error('GitHub Copilot CLI was not found.');
  process.exit(1);
}
const prompt = fs.readFileSync(0, 'utf8');
assert.match(prompt, /STAGED_EDIT/);
assert.match(prompt, /\\u0040example/);
assert.doesNotMatch(prompt, /UNSTAGED_ONLY|UNTRACKED_ONLY/);
assert.deepEqual(fs.readdirSync(process.cwd()), []);
const draft = JSON.stringify({ title: 'Draft from ' + agent, description: 'Summarize the staged edit.' });
if (agent === 'codex') {
  assert.ok(args.includes('--json'));
  console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: draft } }));
} else {
  if (agent === 'claude') assert.equal(args[args.indexOf('--tools') + 1], '');
  if (agent === 'copilot') assert.ok(args.includes('--available-tools=ask_user'));
  console.log(draft);
}
`);
  for (const name of ['codex', 'claude', 'copilot']) {
    if (process.platform === 'win32') {
      writeFileSync(join(shims, `${name}.cmd`), `@"%TITAN_TEST_NODE%" "%TITAN_TEST_AGENT_SCRIPT%" ${name} %*\r\n`);
    } else {
      // Copilot is only on the PATH that the login shell's startup file adds.
      writeFileSync(join(name === 'copilot' ? shellShims : shims, name), `#!/bin/sh\nexec "$TITAN_TEST_NODE" "$TITAN_TEST_AGENT_SCRIPT" ${name} "$@"\n`, { mode: 0o700 });
    }
  }
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^path$/i.test(key)));
  env.PATH = [shims, process.env.PATH].join(delimiter);
  if (!windows) {
    // Match an app started from Finder or a desktop launcher, which does not inherit the shell's PATH.
    env.HOME = fixture;
    env.SHELL = '/bin/sh';
    env.PATH = '/usr/bin:/bin:/usr/sbin:/sbin';
    writeFileSync(join(fixture, '.profile'), `PATH="${shellShims}:/usr/bin:/bin:/usr/sbin:/sbin"\n`);
  }
  if (process.platform === 'win32') {
    const olderCodex = join(fixture, 'older codex');
    mkdirSync(olderCodex);
    writeFileSync(join(olderCodex, 'codex.cmd'), [
      '@if "%~1"=="--version" (echo codex-cli 0.130.0-alpha.5& exit /b 0)',
      '@echo failed to load models cache: unknown variant max 1>&2',
      '@exit /b 1',
    ].join('\r\n'));
    env.PATH = [olderCodex, env.PATH].join(delimiter);
  }
  env.TITAN_TEST_NODE = process.execPath;
  env.TITAN_TEST_AGENT_SCRIPT = runner;
  env.TITAN_TEST_AGENT_FAILURE = join(fixture, 'agent-failure');
  const app = await _electron.launch({ args: [resolve(__dirname, '..'), `--user-data-dir=${profile}`], env });
  try {
    const page = await app.firstWindow();
    await app.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
    }, repo);
    await page.getByRole('button', { name: 'Open repository' }).click();
    await page.getByRole('button', { name: 'Local Changes', exact: true }).click();
    const local = page.getByRole('complementary', { name: 'Local changes' });
    const selector = local.getByRole('combobox', { name: 'Commit message agent' });
    const title = local.getByRole('textbox', { name: 'Commit title' });
    const description = local.getByRole('textbox', { name: 'Description (optional)' });
    for (const agent of ['codex', 'claude', 'copilot']) {
      await selector.selectOption(agent);
      await local.getByRole('button', { name: 'Generate message' }).click();
      await page.waitForFunction((value) => document.querySelector('.commit-form input[type=text]')?.value === value ||
        document.querySelector('dialog[open][role=alertdialog]'), `Draft from ${agent}`);
      const actualTitle = await title.inputValue();
      if (actualTitle !== `Draft from ${agent}`) {
        assert.equal(actualTitle, `Draft from ${agent}`, await page.getByRole('alertdialog').textContent());
      }
      assert.equal(await description.inputValue(), 'Summarize the staged edit.');
    }
    await title.fill('My edited commit title');
    writeFileSync(env.TITAN_TEST_AGENT_FAILURE, '');
    await local.getByRole('button', { name: 'Generate message' }).click();
    const popup = page.getByRole('alertdialog', { name: 'Git error' });
    await popup.getByText(/Install GitHub Copilot CLI/).waitFor();
    await popup.getByRole('button', { name: 'Close' }).click();
    assert.equal(await title.inputValue(), 'My edited commit title');
    assert.equal(status(), before);

    await selector.selectOption('claude');
    await page.reload();
    await page.getByRole('button', { name: 'Local Changes', exact: true }).click();
    assert.equal(await selector.inputValue(), 'claude');
  } finally {
    await app.close();
  }
});

test('discard selected local changes from the file menu and diff', { timeout: 25_000 }, async (t) => {
  const fixture = mkdtempSync(join(tmpdir(), 'git-titan-discard-'));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const repo = join(fixture, 'repo');
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  const write = (name, content) => writeFileSync(join(repo, name), `${content}\n`);
  const read = (name) => readFileSync(join(repo, name), 'utf8').trim();
  execFileSync('git', ['init', '-qb', 'main', repo]);
  git('config', 'user.name', 'Titan Test');
  git('config', 'user.email', 'titan@example.test');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'core.autocrlf', 'false');
  write('tracked.txt', 'Committed');
  write('other.txt', 'Clean');
  const original = Array.from({ length: 40 }, (_, index) => `Original line ${index + 1}`);
  original[31] = 'Wide context '.repeat(20).trimEnd();
  const stagedHunks = original.with(1, 'Staged one').with(2, 'Staged neighbor').with(18, 'Staged two');
  write('hunks.txt', original.join('\n'));
  git('add', '.');
  git('commit', '-qm', 'Initial');
  write('tracked.txt', 'Staged');
  git('add', 'tracked.txt');
  write('tracked.txt', 'Unstaged');
  write('other.txt', 'Keep this change');
  write('scratch.txt', 'New file');
  write('hunks.txt', stagedHunks.join('\n'));
  git('add', 'hunks.txt');
  write('hunks.txt', stagedHunks.with(29, 'Working neighbor').with(30, 'Working one').with(38, 'Working two').join('\n'));

  const app = await _electron.launch({ args: [resolve(__dirname, '..'), `--user-data-dir=${join(fixture, 'profile')}`] });
  try {
    const page = await app.firstWindow();
    await app.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
    }, repo);
    await page.getByRole('button', { name: 'Open repository', exact: true }).click();
    const local = page.getByRole('complementary', { name: 'Local changes' });
    const staged = local.getByRole('region', { name: 'Staged files', exact: true });
    const unstaged = local.getByRole('region', { name: 'Unstaged files', exact: true });
    const file = (group, name) => group.locator('button.file').filter({ hasText: name });
    const confirmation = page.getByRole('dialog', { name: 'Discard changes?' });
    const confirm = confirmation.getByRole('button', { name: 'Discard changes', exact: true });
    const diff = page.getByRole('region', { name: 'Diff viewer' });
    const discardFromDiff = diff.getByRole('button', { name: 'Discard changes…', exact: true });

    async function copyFromMenu(row, id) {
      await app.evaluate(({ Menu, clipboard }, id) => {
        const popup = Menu.prototype.popup;
        globalThis.copiedFromMenu = new Promise((resolve) => {
          Menu.prototype.popup = function () {
            Menu.prototype.popup = popup;
            const writeText = clipboard.writeText;
            clipboard.writeText = resolve;
            try { this.getMenuItemById(id).click(); } finally { clipboard.writeText = writeText; }
          };
        });
      }, id);
      await row.click({ button: 'right' });
      return app.evaluate(() => globalThis.copiedFromMenu);
    }
    assert.equal(await copyFromMenu(file(unstaged, 'tracked.txt'), 'copy-file-path'), 'tracked.txt');
    assert.equal(await copyFromMenu(file(unstaged, 'tracked.txt'), 'copy-file-name'), 'tracked.txt');

    await app.evaluate(({ Menu }) => {
      const popup = Menu.prototype.popup;
      Menu.prototype.popup = function () {
        Menu.prototype.popup = popup;
        const action = this.getMenuItemById('discard-file');
        globalThis.discardMenuLabel = action?.label;
        action?.click();
      };
    });
    await file(unstaged, 'tracked.txt').click({ button: 'right' });
    await confirmation.getByText(/Discard unstaged changes/).waitFor();
    assert.equal(await app.evaluate(() => globalThis.discardMenuLabel), 'Discard changes…');
    await confirmation.getByRole('button', { name: 'Cancel' }).click();
    assert.equal(read('tracked.txt'), 'Unstaged');

    await file(unstaged, 'tracked.txt').click();
    await discardFromDiff.click();
    await confirmation.waitFor();
    write('tracked.txt', 'Edited during confirmation');
    await confirm.click();
    const error = page.getByRole('alertdialog', { name: 'Git error' });
    await error.getByText(/changed after you opened the confirmation/).waitFor();
    assert.equal(read('tracked.txt'), 'Edited during confirmation');
    await error.getByRole('button', { name: 'Close' }).click();
    await discardFromDiff.click();
    await confirm.click();
    await file(unstaged, 'tracked.txt').waitFor({ state: 'hidden' });
    await diff.waitFor({ state: 'hidden' });
    assert.equal(read('tracked.txt'), 'Staged');
    assert.equal(git('show', ':tracked.txt'), 'Staged');

    await staged.getByRole('button', { name: 'Discard staged changes to tracked.txt', exact: true }).click();
    await confirmation.getByText(/Discard staged and unstaged changes/).waitFor();
    await confirm.click();
    await file(staged, 'tracked.txt').waitFor({ state: 'hidden' });
    assert.equal(read('tracked.txt'), 'Committed');
    assert.equal(git('show', ':tracked.txt'), 'Committed');

    await unstaged.getByRole('button', { name: 'Discard unstaged changes to scratch.txt', exact: true }).click();
    await confirmation.getByText(/Permanently delete the untracked file/).waitFor();
    await confirm.click();
    await file(unstaged, 'scratch.txt').waitFor({ state: 'hidden' });
    assert.throws(() => read('scratch.txt'), { code: 'ENOENT' });
    assert.equal(read('other.txt'), 'Keep this change');

    const hunkButtons = diff.getByRole('button', { name: 'Discard Hunk', exact: true });
    const hunkDialog = page.getByRole('dialog', { name: 'Discard Hunk?' });
    const confirmHunk = hunkDialog.getByRole('button', { name: 'Discard Hunk', exact: true });
    const discardLines = diff.getByRole('button', { name: 'Discard Selected Lines', exact: true });
    const linesDialog = page.getByRole('dialog', { name: 'Discard Selected Lines?' });
    const confirmLines = linesDialog.getByRole('button', { name: 'Discard Selected Lines', exact: true });
    await file(unstaged, 'hunks.txt').click();
    await hunkButtons.nth(1).waitFor();
    const placement = await hunkButtons.first().evaluate((button) => {
      const patch = button.closest('.patch');
      return {
        directlyAboveChange: button.closest('.hunk-controls').nextElementSibling.matches('.patch-row.addition, .patch-row.deletion'),
        headerBesideButton: button.closest('.hunk-controls').firstElementChild.textContent.startsWith('@@ '),
        overflows: patch.scrollWidth > patch.clientWidth,
        rightGap: patch.getBoundingClientRect().left + patch.clientWidth - button.getBoundingClientRect().right,
      };
    });
    assert.equal(placement.directlyAboveChange, true);
    assert.equal(placement.headerBesideButton, true);
    assert.equal(placement.overflows, true);
    assert.ok(placement.rightGap >= 0 && placement.rightGap <= 12, `button right gap was ${placement.rightGap}px`);
    await hunkButtons.first().click();
    await hunkDialog.getByRole('button', { name: 'Cancel' }).click();
    assert.match(read('hunks.txt'), /Working one/);

    await diff.getByRole('button', { name: 'Show whole file', exact: true }).click();
    await diff.getByLabel('Whole-file diff', { exact: true }).getByText('Original line 10', { exact: true }).waitFor();
    assert.equal(await discardFromDiff.isVisible(), true);
    await hunkButtons.nth(1).waitFor();
    await diff.getByRole('checkbox', { name: 'Select removed line 30', exact: true }).check();
    await diff.getByRole('checkbox', { name: 'Select added line 30', exact: true }).check();
    await discardLines.click();
    await linesDialog.getByRole('button', { name: 'Cancel' }).click();
    assert.match(read('hunks.txt'), /Working neighbor/);
    await discardLines.click();
    await confirmLines.click();
    await diff.getByText('+Working neighbor', { exact: true }).waitFor({ state: 'hidden' });
    await hunkButtons.nth(1).waitFor();
    assert.equal(read('hunks.txt'), stagedHunks.with(30, 'Working one').with(38, 'Working two').join('\n'));
    assert.equal(git('show', ':hunks.txt'), stagedHunks.join('\n'));

    await hunkButtons.first().click();
    await confirmHunk.click();
    await diff.getByText('+Working one', { exact: true }).waitFor({ state: 'hidden' });
    await diff.getByText('+Working two', { exact: true }).waitFor();
    assert.equal(read('hunks.txt'), stagedHunks.with(38, 'Working two').join('\n'));
    assert.equal(git('show', ':hunks.txt'), stagedHunks.join('\n'));

    await hunkButtons.first().click();
    await confirmHunk.click();
    await file(unstaged, 'hunks.txt').waitFor({ state: 'hidden' });
    await file(staged, 'hunks.txt').click();
    await diff.getByRole('button', { name: 'Show whole file', exact: true }).click();
    await hunkButtons.nth(1).waitFor();
    await diff.getByRole('checkbox', { name: 'Select removed line 2', exact: true }).check();
    await diff.getByRole('checkbox', { name: 'Select added line 2', exact: true }).check();
    await discardLines.click();
    await confirmLines.click();
    await diff.getByText('+Staged one', { exact: true }).waitFor({ state: 'hidden' });
    await hunkButtons.nth(1).waitFor();
    const partial = stagedHunks.with(1, original[1]).join('\n');
    assert.equal(read('hunks.txt'), partial);
    assert.equal(git('show', ':hunks.txt'), partial);

    await hunkButtons.first().click();
    await confirmHunk.click();
    await diff.getByText('+Staged neighbor', { exact: true }).waitFor({ state: 'hidden' });
    await diff.getByText('+Staged two', { exact: true }).waitFor();
    const remaining = original.with(18, 'Staged two').join('\n');
    assert.equal(read('hunks.txt'), remaining);
    assert.equal(git('show', ':hunks.txt'), remaining);
  } finally {
    await app.close();
  }
});

test('discard all staged or unstaged local changes', { timeout: 25_000 }, async (t) => {
  const fixture = mkdtempSync(join(tmpdir(), 'git-titan-discard-all-'));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const repo = join(fixture, 'repo');
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  const write = (name, content) => writeFileSync(join(repo, name), `${content}\n`);
  const read = (name) => readFileSync(join(repo, name), 'utf8').trim();
  execFileSync('git', ['init', '-qb', 'main', repo]);
  git('config', 'user.name', 'Titan Test');
  git('config', 'user.email', 'titan@example.test');
  git('config', 'commit.gpgsign', 'false');
  write('one.txt', 'Committed one');
  write('two.txt', 'Committed two');
  write('[glob].txt', 'Committed glob');
  git('add', '.');
  git('commit', '-qm', 'Initial');
  write('one.txt', 'Staged one');
  write('added.txt', 'Staged addition');
  git('add', 'one.txt', 'added.txt');
  write('one.txt', 'Unstaged one');
  write('two.txt', 'Unstaged two');
  write('[glob].txt', 'Unstaged glob');
  write('scratch.txt', 'Untracked');

  const app = await _electron.launch({ args: [resolve(__dirname, '..'), `--user-data-dir=${join(fixture, 'profile')}`] });
  try {
    const page = await app.firstWindow();
    await app.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
    }, repo);
    await page.getByRole('button', { name: 'Open repository', exact: true }).click();
    const local = page.getByRole('complementary', { name: 'Local changes' });
    const staged = local.getByRole('region', { name: 'Staged files', exact: true });
    const unstaged = local.getByRole('region', { name: 'Unstaged files', exact: true });
    const file = (group, name) => group.locator('button.file').filter({ hasText: name });
    await file(unstaged, 'scratch.txt').waitFor();

    const unstagedDialog = page.getByRole('dialog', { name: 'Discard all unstaged changes?' });
    await unstaged.getByRole('button', { name: 'Discard all unstaged changes', exact: true }).click();
    await unstagedDialog.getByText(/untracked file is permanently deleted/).waitFor();
    write('two.txt', 'Edited during confirmation');
    await unstagedDialog.getByRole('button', { name: 'Discard all', exact: true }).click();
    const error = page.getByRole('alertdialog', { name: 'Git error' });
    await error.getByText(/changed after you opened the confirmation/).waitFor();
    assert.equal(read('two.txt'), 'Edited during confirmation');
    await error.getByRole('button', { name: 'Close' }).click();

    await unstaged.getByRole('button', { name: 'Discard all unstaged changes', exact: true }).click();
    await unstagedDialog.getByRole('button', { name: 'Discard all', exact: true }).click();
    await unstaged.getByText('No unstaged changes.').waitFor();
    assert.equal(read('one.txt'), 'Staged one');
    assert.equal(read('two.txt'), 'Committed two');
    assert.equal(read('[glob].txt'), 'Committed glob');
    assert.throws(() => read('scratch.txt'), { code: 'ENOENT' });
    assert.equal(git('show', ':one.txt'), 'Staged one');

    write('one.txt', 'Unstaged again');
    await local.getByRole('button', { name: 'Refresh', exact: true }).click();
    await file(unstaged, 'one.txt').waitFor();
    const stagedDialog = page.getByRole('dialog', { name: 'Discard all staged changes?' });
    await staged.getByRole('button', { name: 'Discard all staged changes', exact: true }).click();
    await stagedDialog.getByText(/Files added in the index are deleted/).waitFor();
    await stagedDialog.getByRole('button', { name: 'Discard all', exact: true }).click();
    await staged.getByText('No staged changes.').waitFor();
    await unstaged.getByText('No unstaged changes.').waitFor();
    assert.equal(read('one.txt'), 'Committed one');
    assert.throws(() => read('added.txt'), { code: 'ENOENT' });
    assert.equal(git('status', '--porcelain'), '');
  } finally {
    await app.close();
  }
});

test('stage and unstage hunks and selected lines from the diff', { timeout: 25_000 }, async (t) => {
  const fixture = mkdtempSync(join(tmpdir(), 'git-titan-stage-hunk-'));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const repo = join(fixture, 'repo');
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  const write = (name, content) => writeFileSync(join(repo, name), `${content}\n`);
  execFileSync('git', ['init', '-qb', 'main', repo]);
  git('config', 'user.name', 'Titan Test');
  git('config', 'user.email', 'titan@example.test');
  git('config', 'commit.gpgsign', 'false');
  const original = Array.from({ length: 40 }, (_, index) => `Original line ${index + 1}`);
  write('hunks.txt', original.join('\n'));
  git('add', '.');
  git('commit', '-qm', 'Initial');
  const working = original.with(1, 'Work one').with(2, 'Work neighbor').with(30, 'Work two');
  write('hunks.txt', working.join('\n'));
  const index = () => git('show', ':hunks.txt');
  const worktree = working.join('\n');

  const app = await _electron.launch({ args: [resolve(__dirname, '..'), `--user-data-dir=${join(fixture, 'profile')}`] });
  try {
    const page = await app.firstWindow();
    await app.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
    }, repo);
    await page.getByRole('button', { name: 'Open repository', exact: true }).click();
    const local = page.getByRole('complementary', { name: 'Local changes' });
    const staged = local.getByRole('region', { name: 'Staged files', exact: true });
    const unstaged = local.getByRole('region', { name: 'Unstaged files', exact: true });
    const file = (group, name) => group.locator('button.file').filter({ hasText: name });
    const diff = page.getByRole('region', { name: 'Diff viewer' });
    const button = (name) => diff.getByRole('button', { name, exact: true });
    const check = (name) => diff.getByRole('checkbox', { name, exact: true }).check();
    const status = (text) => page.getByRole('status').filter({ hasText: text }).waitFor();

    await file(unstaged, 'hunks.txt').click();
    await button('Stage Hunk').nth(1).waitFor();
    assert.equal(await button('Discard Hunk').count(), 2);
    const sideBySide = await button('Stage Hunk').first().evaluate((stage) => stage.nextElementSibling?.textContent);
    assert.equal(sideBySide, 'Discard Hunk');

    await button('Stage Hunk').first().click();
    await status('Staged hunk in hunks.txt.');
    await diff.getByText('+Work one', { exact: true }).waitFor({ state: 'hidden' });
    assert.equal(index(), original.with(1, 'Work one').with(2, 'Work neighbor').join('\n'));
    assert.equal(git('show', 'HEAD:hunks.txt'), original.join('\n'));

    // Staging only the addition keeps the removed line in the index.
    await check('Select added line 31');
    await button('Stage Selected Lines').click();
    await status('Staged selected lines in hunks.txt.');
    const partlyStaged = [...original.with(1, 'Work one').with(2, 'Work neighbor').slice(0, 31), 'Work two', ...original.slice(31)];
    await diff.getByText('-Original line 31', { exact: true }).waitFor();
    await diff.getByText('+Work two', { exact: true }).waitFor({ state: 'hidden' });
    assert.equal(index(), partlyStaged.join('\n'));

    await button('Stage Hunk').click();
    await file(unstaged, 'hunks.txt').waitFor({ state: 'hidden' });
    assert.equal(index(), worktree);

    await file(staged, 'hunks.txt').click();
    await button('Unstage Hunk').nth(1).waitFor();
    assert.equal(await button('Stage Hunk').count(), 0);
    await check('Select removed line 2');
    await check('Select added line 2');
    await button('Unstage Selected Lines').click();
    await status('Unstaged selected lines in hunks.txt.');
    await diff.getByText('+Work one', { exact: true }).waitFor({ state: 'hidden' });
    assert.equal(index(), original.with(2, 'Work neighbor').with(30, 'Work two').join('\n'));

    await button('Unstage Hunk').nth(1).click();
    await status('Unstaged hunk in hunks.txt.');
    await diff.getByText('+Work two', { exact: true }).waitFor({ state: 'hidden' });
    assert.equal(index(), original.with(2, 'Work neighbor').join('\n'));
    assert.equal(readFileSync(join(repo, 'hunks.txt'), 'utf8'), `${worktree}\n`);
  } finally {
    await app.close();
  }
});

test('close file views with Escape and refresh open local diffs after edits', { timeout: 25_000 }, async (t) => {
  const fixture = mkdtempSync(join(tmpdir(), 'git-titan-ignore-'));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const repo = join(fixture, 'repo');
  execFileSync('git', ['init', '-qb', 'main', repo]);
  writeFileSync(join(repo, 'scratch.local'), 'Untracked content\n');

  const app = await _electron.launch({ args: [resolve(__dirname, '..'), `--user-data-dir=${join(fixture, 'profile')}`] });
  try {
    const page = await app.firstWindow();
    await app.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
    }, repo);
    await page.getByRole('button', { name: 'Open repository', exact: true }).click();
    const local = page.getByRole('complementary', { name: 'Local changes' });
    const file = local.getByRole('button', { name: /scratch\.local/ }).and(local.locator('button.file'));
    await file.click();
    const diff = page.getByRole('region', { name: 'Diff viewer' });
    await diff.getByText('+Untracked content', { exact: true }).waitFor();

    await app.evaluate(({ Menu }) => {
      const popup = Menu.prototype.popup;
      Menu.prototype.popup = function () {
        Menu.prototype.popup = popup;
        this.getMenuItemById('file-history').click();
      };
    });
    await file.click({ button: 'right' });
    const history = page.getByRole('region', { name: 'File history diff' });
    await history.waitFor();
    await page.keyboard.press('Control+k');
    const search = page.getByRole('dialog', { name: 'Search repository' });
    await search.waitFor();
    await page.keyboard.press('Escape');
    await search.waitFor({ state: 'hidden' });
    assert.equal(await history.isVisible(), true);
    await page.keyboard.press('Escape');
    await history.waitFor({ state: 'hidden' });
    await diff.waitFor();
    await page.keyboard.press('Escape');
    await diff.waitFor({ state: 'hidden' });
    await file.and(page.locator(':focus')).waitFor();
    await file.click();
    await diff.getByText('+Untracked content', { exact: true }).waitFor();

    const commandCount = () => page.evaluate(async () => {
      const { activePath } = await window.titan.session();
      return (await window.titan.commandHistory(activePath)).length;
    });
    const initialCommandCount = await commandCount();
    writeFileSync(join(repo, 'scratch.local'), 'Edited content\n');
    await diff.getByText('+Edited content', { exact: true }).waitFor({ timeout: 7_000 });
    assert.equal(await diff.getByText('+Untracked content', { exact: true }).count(), 0);
    assert.equal(await commandCount(), initialCommandCount);

    writeFileSync(join(repo, '.gitignore'), 'scratch.local\n');
    await file.waitFor({ state: 'hidden', timeout: 7_000 });
    await diff.waitFor({ state: 'hidden', timeout: 1_000 });
    writeFileSync(join(repo, '.gitignore'), '');
    await file.waitFor({ state: 'visible', timeout: 7_000 });
  } finally {
    await app.close();
  }
});

test('reveal a branch tip below the sticky commit history header', { timeout: 30_000 }, async (t) => {
  const fixture = mkdtempSync(join(tmpdir(), 'git-titan-branch-scroll-'));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const repo = join(fixture, 'repo');
  mkdirSync(repo);
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { stdio: 'pipe' });
  git('init', '-qb', 'main');
  git('config', 'user.name', 'Titan Test');
  git('config', 'user.email', 'titan@example.test');
  git('config', 'commit.gpgsign', 'false');
  for (let index = 0; index < 25; index++) git('commit', '-qm', `Older commit ${index}`, '--allow-empty');
  git('commit', '-qm', 'Branch tip to reveal', '--allow-empty');
  git('branch', 'topic');
  git('commit', '-qm', 'Main tip', '--allow-empty');

  const app = await _electron.launch({ args: [resolve(__dirname, '..'), `--user-data-dir=${join(fixture, 'profile')}`] });
  try {
    const page = await app.firstWindow();
    await app.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
    }, repo);
    await page.getByRole('button', { name: 'Open repository', exact: true }).click();
    const history = page.getByRole('region', { name: 'Commit history' });
    const header = history.locator('.history-header');
    const tip = history.getByRole('button', { name: /Branch tip to reveal/ });
    await tip.evaluate((row) => {
      const scroll = row.closest('.history-scroll');
      scroll.scrollTop = row.getBoundingClientRect().top - scroll.getBoundingClientRect().top;
    });
    const headerBottom = async () => {
      const box = await header.boundingBox();
      return box.y + box.height;
    };
    assert.ok((await tip.boundingBox()).y < await headerBottom());

    const references = page.getByRole('complementary', { name: 'Repository references' });
    await references.getByRole('button', { name: 'topic', exact: true }).click();
    assert.equal(await tip.getAttribute('aria-pressed'), 'true');
    assert.ok((await tip.boundingBox()).y >= await headerBottom() - 1, 'The selected commit should clear the column header');
  } finally {
    await app.close();
  }
});

test('solo a branch to show only its history', { timeout: 30_000 }, async (t) => {
  const fixture = mkdtempSync(join(tmpdir(), 'git-titan-solo-'));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const repo = join(fixture, 'repo');
  mkdirSync(repo);
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const commit = (subject) => {
    writeFileSync(join(repo, 'log.txt'), `${subject}\n`);
    git('add', 'log.txt');
    git('commit', '-qm', subject);
  };
  git('init', '-qb', 'main');
  git('config', 'user.name', 'Titan Test');
  git('config', 'user.email', 'titan@example.test');
  git('config', 'commit.gpgsign', 'false');
  commit('Shared base');
  git('switch', '-qc', 'feature');
  commit('Feature work');
  git('switch', '-q', 'main');
  commit('Main only work');

  const app = await _electron.launch({ args: [resolve(__dirname, '..'), `--user-data-dir=${join(fixture, 'profile')}`] });
  try {
    const page = await app.firstWindow();
    await app.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
    }, repo);
    await page.getByRole('button', { name: 'Open repository' }).click();
    const subjects = (region) => region.locator('.commit-row .commit-summary > .truncate').allTextContents();
    const fullHistory = page.getByRole('region', { name: 'Commit history', exact: true });
    await fullHistory.getByText('Main only work').waitFor();
    assert.deepEqual((await subjects(fullHistory)).sort(), ['Feature work', 'Main only work', 'Shared base']);

    const references = page.getByRole('complementary', { name: 'Repository references' });
    const feature = references.getByRole('button', { name: 'feature', exact: true });
    async function soloMenu(open) {
      await app.evaluate(({ Menu }) => {
        globalThis.soloLabel = undefined;
        const popup = Menu.prototype.popup;
        Menu.prototype.popup = function () {
          Menu.prototype.popup = popup;
          const item = this.getMenuItemById('solo-branch');
          globalThis.soloLabel = item.label;
          item.click();
        };
      });
      await open();
      for (;;) {
        const label = await app.evaluate(() => globalThis.soloLabel);
        if (label) return label;
        await new Promise((done) => setTimeout(done, 20));
      }
    }

    assert.equal(await soloMenu(() => feature.click({ button: 'right' })), 'Solo branch');
    const soloHistory = page.getByRole('region', { name: 'Commit history of feature' });
    await soloHistory.getByText('Feature work').waitFor();
    assert.deepEqual(await subjects(soloHistory), ['Feature work', 'Shared base']);
    await soloHistory.locator('.solo-title', { hasText: 'feature' }).waitFor();
    await feature.getByRole('img', { name: 'Soloed in commit history' }).waitFor();

    assert.equal(await soloMenu(() => feature.click({ button: 'right' })), 'Show all branches');
    await fullHistory.getByText('Main only work').waitFor();
    assert.equal(await feature.locator('.solo-pill').count(), 0);

    await soloMenu(() => feature.click({ button: 'right' }));
    await soloHistory.getByText('Feature work').waitFor();
    await soloHistory.getByRole('button', { name: 'Show all branches' }).click();
    await fullHistory.getByText('Main only work').waitFor();

    await soloMenu(() => feature.click({ button: 'right' }));
    await soloHistory.waitFor();
    git('branch', '-qD', 'feature');
    await fullHistory.getByText('Main only work').waitFor({ timeout: 10_000 });
  } finally {
    await app.close();
  }
});

test('edit commit and stash messages from the desktop app', { timeout: 45_000 }, async (t) => {
  const fixture = mkdtempSync(join(tmpdir(), 'git-titan-edit-messages-'));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const repo = join(fixture, 'repo');
  mkdirSync(repo);
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const write = (file, content) => writeFileSync(join(repo, file), `${content}\n`);
  git('init', '-qb', 'main');
  git('config', 'user.name', 'Titan Test');
  git('config', 'user.email', 'titan@example.test');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'core.autocrlf', 'false');
  write('a.txt', 'A');
  git('add', '.');
  git('commit', '-qm', 'First commit');
  write('b.txt', 'B');
  git('add', '.');
  git('commit', '-qm', 'Second commit', '-m', 'Body text');
  const second = git('rev-parse', 'HEAD');
  write('c.txt', 'C');
  git('add', '.');
  git('commit', '-qm', 'Third commit');
  const third = git('rev-parse', 'HEAD');
  const tree = git('rev-parse', 'HEAD^{tree}');
  git('switch', '-qc', 'other', 'HEAD~2');
  write('other.txt', 'Other');
  git('add', '.');
  git('commit', '-qm', 'Other branch commit');
  const otherCommit = git('rev-parse', 'HEAD');
  git('switch', '-q', 'main');
  for (const name of ['one', 'two', 'three']) {
    write('stashed.txt', name);
    git('add', 'stashed.txt');
    git('stash', 'push', '-q', '-m', `Stash ${name}`);
  }
  const stashIds = git('stash', 'list', '--format=%H').split('\n');
  write('staged.txt', 'Staged work');
  git('add', 'staged.txt');

  const app = await _electron.launch({ args: [resolve(__dirname, '..'), `--user-data-dir=${join(fixture, 'profile')}`] });
  try {
    const page = await app.firstWindow();
    await app.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
    }, repo);
    await page.getByRole('button', { name: 'Open repository' }).click();
    const row = (id) => page.locator(`[data-commit-id="${id}"]`);
    async function menu(id, open) {
      await app.evaluate(({ Menu }, id) => {
        globalThis.lastMenuItem = undefined;
        const popup = Menu.prototype.popup;
        Menu.prototype.popup = function () {
          Menu.prototype.popup = popup;
          globalThis.lastMenuItem = { enabled: this.getMenuItemById(id).enabled };
          if (globalThis.lastMenuItem.enabled) this.getMenuItemById(id).click();
        };
      }, id);
      await open();
      for (;;) {
        const item = await app.evaluate(() => globalThis.lastMenuItem);
        if (item) return item;
        await new Promise((done) => setTimeout(done, 20));
      }
    }

    await row(otherCommit).waitFor();
    assert.deepEqual(await menu('edit-commit-message', () => row(otherCommit).click({ button: 'right' })), { enabled: false });

    const dialog = page.getByRole('dialog', { name: 'Edit commit message' });
    await menu('edit-commit-message', () => row(second).click({ button: 'right' }));
    const field = dialog.getByRole('textbox', { name: 'Commit message' });
    assert.equal(await field.inputValue(), 'Second commit\n\nBody text');
    await dialog.getByText(/rewritten too/).waitFor();
    await field.fill('Second commit, reworded\n\nNew body  \n\n\n');
    await dialog.getByRole('button', { name: 'Save' }).click();
    await page.getByRole('status').filter({ hasText: 'Commit message updated.' }).waitFor();
    assert.equal(git('log', '-1', '--format=%B', 'HEAD~1'), 'Second commit, reworded\n\nNew body');
    assert.equal(git('log', '-1', '--format=%s'), 'Third commit');
    assert.equal(git('rev-parse', 'HEAD^{tree}'), tree);
    assert.notEqual(git('rev-parse', 'HEAD'), third);
    assert.notEqual(git('rev-parse', 'HEAD~1'), second);
    assert.equal(git('rev-parse', 'HEAD~2'), git('rev-parse', 'other~1'));
    assert.equal(git('status', '--porcelain'), 'A  staged.txt');
    await row(git('rev-parse', 'HEAD~1')).and(page.locator('[aria-pressed="true"]')).waitFor();
    await page.getByRole('button', { name: 'Dismiss success message' }).click();
    await page.getByRole('status').filter({ hasText: 'Commit message updated.' }).waitFor({ state: 'hidden' });

    const head = git('rev-parse', 'HEAD');
    await menu('edit-commit-message', () => row(head).click({ button: 'right' }));
    assert.equal(await dialog.getByText(/rewritten too/).count(), 0);
    await field.fill('Third commit, reworded');
    await page.keyboard.press('Control+Enter');
    await page.getByRole('status').filter({ hasText: 'Commit message updated.' }).last().waitFor();
    await page.waitForFunction(() => !document.querySelector('dialog[open]'));
    assert.equal(git('log', '-1', '--format=%B'), 'Third commit, reworded');
    assert.equal(git('rev-parse', 'HEAD~1'), git('rev-parse', `${head}~1`));
    assert.equal(git('status', '--porcelain'), 'A  staged.txt');

    const stashDialog = page.getByRole('dialog', { name: 'Edit stash message' });
    const stashRow = page.locator('[data-stash-selector="stash@{1}"]').first();
    await menu('rename-stash', () => stashRow.click({ button: 'right' }));
    const stashField = stashDialog.getByRole('textbox', { name: 'Stash message' });
    assert.equal(await stashField.inputValue(), 'On main: Stash two');
    await stashField.fill('Renamed stash');
    await stashDialog.getByRole('button', { name: 'Save' }).click();
    await page.getByRole('status').filter({ hasText: 'Stash message updated.' }).waitFor();
    assert.equal(git('stash', 'list', '--format=%gs'), 'On main: Stash three\nRenamed stash\nOn main: Stash one');
    assert.deepEqual(git('stash', 'list', '--format=%H').split('\n'), stashIds);
  } finally {
    await app.close();
  }
});

test('force push with lease after editing a pushed commit message', { timeout: 45_000 }, async (t) => {
  const fixture = mkdtempSync(join(tmpdir(), 'git-titan-force-push-'));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const origin = join(fixture, 'origin.git');
  const repo = join(fixture, 'repo');
  const peer = join(fixture, 'peer');
  const run = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const configure = (cwd) => {
    run(cwd, 'config', 'user.name', 'Titan Test');
    run(cwd, 'config', 'user.email', 'titan@example.test');
    run(cwd, 'config', 'commit.gpgsign', 'false');
  };
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  execFileSync('git', ['clone', '-q', origin, repo], { stdio: 'ignore' });
  configure(repo);
  writeFileSync(join(repo, 'a.txt'), 'A\n');
  run(repo, 'add', '.');
  run(repo, 'commit', '-qm', 'Typo in mesage');
  run(repo, 'push', '-q', '-u', 'origin', 'main');

  const app = await _electron.launch({ args: [resolve(__dirname, '..'), `--user-data-dir=${join(fixture, 'profile')}`] });
  try {
    const page = await app.firstWindow();
    await app.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
    }, repo);
    await page.getByRole('button', { name: 'Open repository' }).click();
    const push = page.getByRole('group', { name: 'Repository actions' }).getByRole('button', { name: 'Push', exact: true });
    const alert = page.locator('.notice.error');
    const forceButton = alert.getByRole('button', { name: 'Force push with lease…' });
    const confirm = page.getByRole('dialog', { name: 'Force push?' });
    async function editHead(text) {
      const head = run(repo, 'rev-parse', 'HEAD');
      await app.evaluate(({ Menu }) => {
        const popup = Menu.prototype.popup;
        Menu.prototype.popup = function () {
          Menu.prototype.popup = popup;
          this.getMenuItemById('edit-commit-message').click();
        };
      });
      await page.locator(`[data-commit-id="${head}"]`).click({ button: 'right' });
      const dialog = page.getByRole('dialog', { name: 'Edit commit message' });
      await dialog.getByRole('textbox', { name: 'Commit message' }).fill(text);
      await dialog.getByRole('button', { name: 'Save' }).click();
      await dialog.waitFor({ state: 'hidden' });
      await page.locator('.commit-row[aria-pressed="true"]').filter({ hasText: text }).waitFor();
      assert.notEqual(await page.locator('.commit-row[aria-pressed="true"]').getAttribute('data-commit-id'), head);
      assert.equal(run(repo, 'log', '-1', '--format=%s'), text);
    }

    await editHead('Typo in message');
    await push.click();
    await alert.filter({ hasText: /non-fast-forward/ }).waitFor();
    await alert.getByText('Your branch and origin/main have diverged.').waitFor();
    await forceButton.click();
    await confirm.getByText('origin/main', { exact: true }).waitFor();
    await confirm.getByRole('button', { name: 'Cancel' }).click();
    assert.equal(run(origin, 'log', '-1', '--format=%s', 'main'), 'Typo in mesage');
    await forceButton.click();
    await confirm.getByRole('button', { name: 'Force push', exact: true }).click();
    await page.getByRole('status').filter({ hasText: 'Force push complete.' }).waitFor();
    assert.equal(run(origin, 'log', '-1', '--format=%s', 'main'), 'Typo in message');
    assert.equal(run(origin, 'rev-parse', 'main'), run(repo, 'rev-parse', 'HEAD'));
    assert.equal(await alert.count(), 0);

    // Someone else pushes after our last fetch: the lease protects their commit.
    execFileSync('git', ['clone', '-q', origin, peer], { stdio: 'ignore' });
    configure(peer);
    writeFileSync(join(peer, 'b.txt'), 'B\n');
    run(peer, 'add', '.');
    run(peer, 'commit', '-qm', 'Peer work');
    run(peer, 'push', '-q', 'origin', 'main');
    await editHead('Typo in message, again');
    await push.click();
    await forceButton.click();
    await confirm.getByRole('button', { name: 'Force push', exact: true }).click();
    await alert.filter({ hasText: /stale info/ }).waitFor();
    assert.equal(run(origin, 'log', '-1', '--format=%s', 'main'), 'Peer work');
  } finally {
    await app.close();
  }
});

test('reset the checked-out branch to a commit with each mode', { timeout: 45_000 }, async (t) => {
  const fixture = mkdtempSync(join(tmpdir(), 'git-titan-reset-'));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const repo = join(fixture, 'repo');
  mkdirSync(repo);
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const write = (file, content) => writeFileSync(join(repo, file), `${content}\n`);
  git('init', '-qb', 'main');
  git('config', 'user.name', 'Titan Test');
  git('config', 'user.email', 'titan@example.test');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'core.autocrlf', 'false');
  const commits = [];
  for (const name of ['a', 'b', 'c', 'd']) {
    write(`${name}.txt`, name.toUpperCase());
    git('add', '.');
    git('commit', '-qm', `Add ${name}`);
    commits.push(git('rev-parse', 'HEAD'));
  }
  const [, second, third, fourth] = commits;
  git('branch', 'keep');

  const app = await _electron.launch({ args: [resolve(__dirname, '..'), `--user-data-dir=${join(fixture, 'profile')}`] });
  try {
    const page = await app.firstWindow();
    await app.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
    }, repo);
    await page.getByRole('button', { name: 'Open repository' }).click();
    const row = (id) => page.locator(`[data-commit-id="${id}"]`);
    async function menu(id, open) {
      await app.evaluate(({ Menu }, id) => {
        globalThis.lastMenuItem = undefined;
        const popup = Menu.prototype.popup;
        Menu.prototype.popup = function () {
          Menu.prototype.popup = popup;
          globalThis.lastMenuItem = { enabled: this.getMenuItemById(id).enabled };
          if (globalThis.lastMenuItem.enabled) this.getMenuItemById(id).click();
        };
      }, id);
      await open();
      for (;;) {
        const item = await app.evaluate(() => globalThis.lastMenuItem);
        if (item) return item;
        await new Promise((done) => setTimeout(done, 20));
      }
    }
    const dialog = page.getByRole('dialog', { name: 'Hard reset?' });
    async function reset(id, mode) {
      await menu(`reset-${mode}`, () => row(id).click({ button: 'right' }));
      if (mode === 'hard') await dialog.getByRole('button', { name: 'Reset and discard changes' }).click();
    }

    await row(fourth).waitFor();
    assert.deepEqual(await menu('reset-to-commit', () => row(fourth).click({ button: 'right' })), { enabled: false });

    await reset(third, 'soft');
    await page.getByRole('status').filter({ hasText: `Reset main to ${third.slice(0, 7)}.` }).waitFor();
    assert.equal(git('rev-parse', 'HEAD'), third);
    assert.equal(git('status', '--porcelain'), 'A  d.txt');

    await reset(second, 'mixed');
    await page.getByRole('status').filter({ hasText: `Reset main to ${second.slice(0, 7)}.` }).waitFor();
    assert.equal(git('rev-parse', 'HEAD'), second);
    assert.equal(git('status', '--porcelain'), '?? c.txt\n?? d.txt');
    await row(second).and(page.locator('[aria-pressed="true"]')).waitFor();

    await menu('reset-hard', () => row(fourth).click({ button: 'right' }));
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await page.waitForFunction(() => !document.querySelector('dialog[open]'));
    assert.equal(git('rev-parse', 'HEAD'), second);

    // A hard reset to a commit that tracks c.txt would overwrite the untracked copy.
    await reset(fourth, 'hard');
    await page.getByRole('alertdialog').getByText('Move the untracked files at c.txt before resetting.').waitFor();
    assert.equal(git('rev-parse', 'HEAD'), second);
    await page.getByRole('alertdialog').getByRole('button', { name: 'Close' }).click();
    await page.waitForFunction(() => !document.querySelector('dialog[open]'));

    rmSync(join(repo, 'c.txt'));
    rmSync(join(repo, 'd.txt'));
    write('a.txt', 'Edited A');
    git('add', 'a.txt');
    await reset(fourth, 'hard');
    await page.getByRole('status').filter({ hasText: `Reset main to ${fourth.slice(0, 7)}.` }).waitFor();
    assert.equal(git('rev-parse', 'HEAD'), fourth);
    assert.equal(git('status', '--porcelain'), '');
    assert.equal(readFileSync(join(repo, 'a.txt'), 'utf8'), 'A\n');
  } finally {
    await app.close();
  }
});

test('reveal the checked-out branch centered inside nested folders', { timeout: 60_000 }, async (t) => {
  const fixture = mkdtempSync(join(tmpdir(), 'git-titan-reveal-branch-'));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const repo = join(fixture, 'repo');
  mkdirSync(repo);
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '-b', 'main');
  git('-c', 'user.name=Titan Test', '-c', 'user.email=titan@example.test', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-m', 'Main commit');
  for (let index = 10; index < 40; index++) git('branch', `team/feature/item-${index}`);
  git('switch', 'team/feature/item-25');
  const app = await _electron.launch({ args: [resolve(__dirname, '..'), `--user-data-dir=${join(fixture, 'profile')}`] });
  try {
    const page = await app.firstWindow();
    await app.evaluate(({ dialog }, path) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] }); }, repo);
    await page.getByRole('button', { name: 'Open repository', exact: true }).click();
    const references = page.getByRole('complementary', { name: 'Repository references' });
    const assertCentered = async (name) => {
      const row = references.locator('button[aria-current="true"]').and(references.getByRole('button', { name, exact: true }));
      await row.waitFor({ timeout: 10_000 });
      const offset = await row.evaluate((button) => {
        const bounds = button.getBoundingClientRect();
        const list = button.closest('.resizable-list-content').getBoundingClientRect();
        return bounds.top + bounds.height / 2 - (list.top + list.height / 2);
      });
      assert.ok(Math.abs(offset) <= 2, `${name} is ${offset}px from the center`);
    };
    await assertCentered('team/feature/item-25');
    // Collapsing the folder sticks until another branch is checked out.
    const folder = references.getByRole('button', { name: 'feature', exact: true });
    await folder.click();
    await folder.and(references.locator('[aria-expanded="false"]')).waitFor();
    git('switch', 'team/feature/item-20');
    await assertCentered('team/feature/item-20');
  } finally {
    await app.close();
  }
});
