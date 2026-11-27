const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { mkdtempSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { test } = require('node:test');
const { _electron } = require('playwright');

test('browse, stage and commit local changes in the desktop app', { timeout: 60_000 }, async (t) => {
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
  git('init', '-b', 'master', empty);

  const launch = () => _electron.launch({ args: [resolve(__dirname, '..'), `--user-data-dir=${profile}`] });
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

    await openFolder(fixture);
    await page.getByRole('alert').filter({ hasText: 'not a git repository' }).waitFor();
    await openFolder(repo);
    const history = page.getByRole('region', { name: 'Commit history' });
    const merge = history.getByRole('button', { name: /Merge feature/ });
    await merge.click();
    assert.equal(await history.locator('.commit-row').count(), 4);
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
    await close.click();

    await history.getByRole('button', { name: /Start roadmap/ }).click();
    await inspector.getByRole('button', { name: /roadmap.txt/ }).click();
    await diff.getByText('+First commit', { exact: true }).waitFor();
    await close.click();

    const localRow = history.getByRole('button', { name: 'Local Changes' });
    const local = page.getByRole('complementary', { name: 'Local changes' });
    const staged = local.getByRole('region', { name: 'Staged files', exact: true });
    const unstaged = local.getByRole('region', { name: 'Unstaged files', exact: true });
    await localRow.click();
    await staged.getByText('No staged changes.').waitFor();
    await unstaged.getByText('No unstaged changes.').waitFor();

    const plan = join(repo, 'plan.txt');
    writeFileSync(plan, 'First commit\nStaged line\n');
    git('add', 'plan.txt');
    writeFileSync(plan, 'First commit\nStaged line\nUnstaged line\n');
    writeFileSync(join(repo, 'a local.txt'), 'Another local file\n');
    writeFileSync(join(repo, 'untracked file.txt'), 'Untracked line\n');
    git('mv', 'feature notes.txt', 'release notes.txt');
    git('config', 'core.autocrlf', 'true');
    const statusBefore = git('status', '--porcelain=v2', '-z');

    await local.getByRole('button', { name: 'Refresh' }).click();
    await staged.locator('button.file').filter({ hasText: 'plan.txt' }).click();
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
    const references = page.getByRole('complementary', { name: 'Repository references' });
    await references.locator('[aria-current="true"]').getByText('master', { exact: true }).waitFor();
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
    assert.equal(execFileSync('git', ['-C', empty, 'log', '-1', '--format=%B'], { encoding: 'utf8' }).trim(), 'Initial commit from Git Titan');
    const tabs = page.getByRole('group', { name: 'Open repositories' });
    await tabs.getByRole('button', { name: 'sample repo', exact: true }).click();
    await localRow.waitFor();
    assert.equal(await localRow.getAttribute('aria-pressed'), 'true');
    await tabs.getByRole('button', { name: 'empty repo', exact: true }).click();
    await tabs.getByRole('button', { name: 'empty repo', exact: true, pressed: true }).waitFor();
    await openFolder(nested);
    await tabs.getByRole('button', { name: 'sample repo', exact: true, pressed: true }).waitFor();
    assert.equal(await tabs.getByRole('button', { name: 'sample repo', exact: true }).count(), 1);
    assert.deepEqual(errors, []);
  } finally {
    await app.close();
  }

  const restored = await launch();
  try {
    const page = await restored.firstWindow();
    const tabs = page.getByRole('group', { name: 'Open repositories' });
    await tabs.getByRole('button', { name: 'sample repo', exact: true, pressed: true }).waitFor();
    assert.deepEqual(await tabs.locator('.tab-label').allTextContents(), ['sample repo', 'empty repo']);
    await page.getByRole('region', { name: 'Commit history' }).getByRole('button', { name: /Commit staged plan/ }).waitFor();
    await tabs.getByRole('button', { name: 'Close sample repo' }).click();
    await tabs.getByRole('button', { name: 'empty repo', exact: true, pressed: true }).waitFor();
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
