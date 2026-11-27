# Git Titan

Git Titan is a desktop Git history browser built with Electron, React, and TypeScript. Open a local repository to browse branches, tags, and commit history, then select a commit and a changed file to see its patch.

Select **Local Changes** above the graph to inspect staged, unstaged, and untracked files. Use **Stage** or **Unstage** beside a file, or use **Stage All** and **Unstage All** for the entire group. Enter a commit title and an optional description, then select **Commit**. Use **Refresh** after editing or staging files outside the app.

Use **Open repository** to add a tab. Git Titan remembers the open tabs, their order, and the active tab when you restart it.

## Run locally

Install Node.js 24 and make sure Git is on your PATH. From this directory, run:

```sh
npm ci
npm start
```

The app opens any local working tree, including a subfolder inside one. This milestone shows up to 300 commits. Merge commits are compared with their first parent.

## Verify

`npm test` builds the app and launches Electron against a temporary Git repository. On a headless Linux runner, use `xvfb-run --auto-servernum npm test`. The CI workflow is configured for Windows, Ubuntu 24.04, and macOS.
