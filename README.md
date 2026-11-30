# Git Titan

Git Titan is a desktop Git history browser built with Electron, React, and TypeScript. Open a local repository to browse branches, tags, and commit history, then select a commit and a changed file to see its patch.

Select **Local Changes** above the graph to inspect staged, unstaged, and untracked files. Use **Stage** or **Unstage** beside a file, or use **Stage All** and **Unstage All** for the entire group. Enter a commit title and an optional description, then select **Commit**. Git Titan checks the active repository for external changes every few seconds and when the window regains focus. Select **Refresh** to update Local Changes immediately.

To draft a commit message, choose Codex, Claude Code, or GitHub Copilot and select **Generate message**. Git Titan uses your existing sign-in and sends the staged diff to the selected agent. On Windows, Git Titan can use the Codex desktop app installed from Microsoft Store. Agent CLIs on your PATH also work. Review or edit the generated fields before committing.

Use **Open repository** to add a tab. Git Titan remembers the open tabs, their order, and the active tab when you restart it.

On Windows, choose **Open WSL repository** to browse from your default distro’s home folder. Git Titan uses Git from the distro for repositories on `\\wsl.localhost\` and `\\wsl$\`, including folders opened with the standard picker. Install Git in the distro if needed.

The toolbar below the repository tabs contains **Pull**, **Push**, **Stash**, and **New branch**. Use **New branch** to create and switch to a branch from the current checkout. Double-click a local branch to switch to it. Right-click a branch to copy its name or rename it if it is local.

Drag one local branch onto another and confirm to merge into the destination. If Git finds conflicts, the toolbar shows how many files need attention. Open a file under **Conflicted files** in **Local Changes** to compare both versions, choose a side, or edit the result. Each resolution is staged. Select **Commit merge** when the files are resolved, or select **Abort merge** in the toolbar to cancel the merge before committing.

Choose **Squash merge** in the branch merge dialog, then use **Commit squash** in **Local Changes**. Git Titan records the source branch on the commit and shows it in the graph. When you open a repository, Git Titan uses your existing GitHub CLI sign-in to match recently merged GitHub PRs to commits in the graph. Use **Load GitHub PR sources** to refresh the labels.

A gray dashed **Source link** connects the result to the original source commit when both commits are visible in the graph.

Use **Pull** to fast-forward the current branch from its upstream. Use **Push** to send its commits to the upstream branch. For a branch without an upstream, choose a configured remote and select **Push and set upstream** to publish it under the same name.

To delete a branch on the server, right-click it under **Remote branches**, select **Delete remote branch…**, and confirm the branch and remote.

To delete a local branch, right-click it under **Local branches** and choose **Delete branch…**. If Git reports that the branch is unmerged, Git Titan asks whether to force delete it. Git still protects checked-out branches.

Use **Stash** to save staged and unstaged changes temporarily. Add a message or select **Include untracked files** if needed. Select a stash in the commit graph or the References sidebar, then select a changed file to open its diff. In the sidebar, **Apply** restores a stash and keeps it in the list. **Pop** restores it and removes it from the list after a successful restore. Both restore the staged state.

## Run locally

Install Bun 1.4.5 and make sure Git is on your PATH. From this directory, run:

```sh
bun install --frozen-lockfile
bun run start
```

Bun installs dependencies, builds the app, and runs the tests. Electron supplies its own embedded Node.js runtime for the desktop app, so a separate Node.js installation is unnecessary.

The app opens any local working tree, including a subfolder inside one. This milestone shows up to 300 commits. Merge commits are compared with their first parent.

## Verify

`bun run test` builds the app and launches Electron against temporary Git repositories. On a headless Linux runner, use `xvfb-run --auto-servernum bun run test`. The CI workflow is configured for Windows, Ubuntu 24.04, and macOS.
