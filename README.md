# Git Titan

Git Titan is a desktop Git history browser built with Electron, React, and TypeScript. Open a local repository to browse branches, tags, and commit history, then select a commit and a changed file to see its patch.

Select **Local Changes** above the graph to inspect staged, unstaged, and untracked files. Use **Stage** or **Unstage** beside a file, or use **Stage All** and **Unstage All** for the entire group. Enter a commit title and an optional description, then select **Commit**. Use **Refresh** after editing or staging files outside the app.

To draft a commit message, choose Codex, Claude Code, or GitHub Copilot and select **Generate message**. Git Titan uses your existing sign-in and sends the staged diff to the selected agent. On Windows, Git Titan can use the Codex desktop app installed from Microsoft Store. Agent CLIs on your PATH also work. Review or edit the generated fields before committing.

Use **Open repository** to add a tab. Git Titan remembers the open tabs, their order, and the active tab when you restart it.

The toolbar below the repository tabs contains **Pull**, **Push**, **Stash**, and **New branch**. Use **New branch** to create and switch to a branch from the current checkout. Double-click a local branch to switch to it. Right-click a branch to copy its name or rename it if it is local.

Drag one local branch onto another and confirm to merge into the destination. If Git finds conflicts, the toolbar shows how many files need attention. Open a file under **Conflicted files** in **Local Changes** to compare both versions, choose a side, or edit the result. Each resolution is staged. Select **Commit merge** when the files are resolved, or select **Abort merge** in the toolbar to cancel the merge before committing.

Use **Pull** to fast-forward the current branch from its upstream. Use **Push** to send its commits to the upstream branch. For a branch without an upstream, choose a configured remote and select **Push and set upstream** to publish it under the same name.

Use **Stash** to save staged and unstaged changes temporarily. Add a message or select **Include untracked files** if needed. Select a stash in the commit graph or the References sidebar, then select a changed file to open its diff. In the sidebar, **Apply** restores a stash and keeps it in the list. **Pop** restores it and removes it from the list after a successful restore. Both restore the staged state.

## Run locally

Install Node.js 24 and make sure Git is on your PATH. From this directory, run:

```sh
npm ci
npm start
```

The app opens any local working tree, including a subfolder inside one. This milestone shows up to 300 commits. Merge commits are compared with their first parent.

## Verify

`npm test` builds the app and launches Electron against a temporary Git repository. On a headless Linux runner, use `xvfb-run --auto-servernum npm test`. The CI workflow is configured for Windows, Ubuntu 24.04, and macOS.
