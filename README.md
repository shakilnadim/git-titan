# Git Titan

Git Titan is a desktop Git history browser built with Electron, React, and TypeScript. Open a local repository to browse branches, tags, and commit history, then select a commit and a changed file to see its patch.

Select **Local Changes** above the graph to inspect staged, unstaged, and untracked files. Use **Stage** or **Unstage** beside a file, or use **Stage All** and **Unstage All** for the entire group. Enter a commit title and an optional description, then select **Commit**. Git Titan checks the active repository for external changes every few seconds and when the window regains focus. Select **Refresh** to update Local Changes immediately.

To draft a commit message, choose Codex, Claude Code, or GitHub Copilot and select **Generate message**. Git Titan uses your existing sign-in and sends the staged diff to the selected agent. It finds agent CLIs on your PATH and checks common install locations on macOS, including the Codex CLI bundled with ChatGPT. On Windows, it can use the Codex desktop app installed from Microsoft Store. Review or edit the generated fields before committing.

Use **Open repository** to add a tab. Git Titan remembers the open tabs, their order, and the active tab when you restart it.

Git Titan shows GitHub author profile pictures in the commit history and details. For private GitHub repositories, install the GitHub CLI and sign in with `gh auth login` using an account that can access the repository. Public repositories can load pictures without signing in.

On Windows, choose **Open WSL repository** to browse from your default distro’s home folder. Git Titan uses Git from the distro for repositories on `\\wsl.localhost\` and `\\wsl$\`, including folders opened with the standard picker. Install Git in the distro if needed.

The toolbar below the repository tabs contains **Pull**, **Push**, **Stash**, and **New branch**. Use **New branch** to create and switch to a branch from the current checkout. Double-click a local branch to switch to it. Double-click a remote branch, or right-click it and choose **Check out branch**, to create a local branch with the same name that tracks it. If that local branch already tracks the remote branch, Git Titan switches to it instead. Right-click a branch to copy its name or rename it if it is local.

Drag one local branch onto another and confirm to merge into the destination. If Git finds conflicts, the toolbar shows how many files need attention. Open a file under **Conflicted files** in **Local Changes** to compare both versions, choose a side, or edit the result. Each resolution is staged. Select **Commit merge** when the files are resolved, or select **Abort merge** in the toolbar to cancel the merge before committing.

Choose **Squash merge** in the branch merge dialog, then use **Commit squash** in **Local Changes**. Git Titan records the source branch on the commit and shows it in the graph. When you open a repository, Git Titan uses your existing GitHub CLI sign-in to match recently merged GitHub PRs to commits in the graph. Use **Load GitHub PR sources** to refresh the labels.

A gray dashed **Source link** connects the result to the original source commit when both commits are visible in the graph.

Use **Pull** to fast-forward the current branch from its upstream. Use **Push** to send its commits to the upstream branch. For a branch without an upstream, choose a configured remote and select **Push and set upstream** to publish it under the same name.

To delete a branch on the server, right-click it under **Remote branches**, select **Delete remote branch…**, and confirm the branch and remote.

To delete a local branch, right-click it under **Local branches** and choose **Delete branch…**. If Git reports that the branch is unmerged, Git Titan asks whether to force delete it. Git still protects checked-out branches.

Right-click a commit in the history or open **Actions** in its details. Right-click a branch name in the history, including a **From** or **Squashed from** label, to also get **Copy branch name**. **Revert commit…** creates a new commit that reverses the selected changes. **Cherry-pick commit…** applies the selected changes to the current checkout. For a merge commit, choose the parent Git should use as the baseline. If you encounter conflicts, resolve them in **Local Changes**, then use **Continue** or **Abort** in the toolbar.

Use **Stash** to save staged and unstaged changes temporarily. Add a message or select **Include untracked files** if needed. Select a stash in the commit graph or the References sidebar, then select a changed file to open its diff. In the sidebar, **Apply** restores a stash and keeps it in the list. **Pop** restores it and removes it from the list after a successful restore. Both restore the staged state.

## Run locally

Install Node.js 26.13 (the current LTS) or later and make sure Git is on your PATH. From this directory, run:

```sh
npm ci
npm start
```

`npm start` builds and launches the app in Electron.

The app opens any local working tree, including a subfolder inside one. This milestone shows up to 300 commits. Merge commits are compared with their first parent.

## Build a macOS DMG

On macOS, run:

```sh
npm ci
npm run make:mac
```

Electron Forge writes the DMG under `out/make/dmg/` for your Mac’s architecture. Open it and drag **Git Titan** into **Applications**.

By default the app gets an ad hoc signature. When someone downloads it, macOS says it can’t verify the developer. To open it the first time, try to open **Git Titan**, then go to **System Settings** > **Privacy & Security** and select **Open Anyway**.

To publish a build that opens without warnings, sign it with a Developer ID Application certificate from the Apple Developer Program and notarize it. Install the certificate in your login keychain, create an app-specific password for your Apple Account, and run:

```sh
export APPLE_SIGNING_IDENTITY="Developer ID Application: Your Name (TEAMID)"
export APPLE_ID="you@example.com"
export APPLE_APP_SPECIFIC_PASSWORD="xxxx-xxxx-xxxx-xxxx"
export APPLE_TEAM_ID="TEAMID"
npm run make:mac
```

## Build a Linux package

On Ubuntu or Debian, run `npm run make:linux`. Electron Forge writes the package under `out/make/deb/`. Install it with `sudo apt install ./out/make/deb/x64/git-titan_<version>_amd64.deb`.

## Build a Windows installer

On Windows, run

```powershell
npm ci
npm run make:windows
```

The x64 installer is written to `out/make/squirrel.windows/x64/Git Titan Setup.exe`. Run it to install Git Titan. The accompanying `RELEASES` and `.nupkg` files are for Squirrel updates. To use another output directory, set `GIT_TITAN_BUILD_DIR` before running the build.

## Verify

`npm test` builds the app and launches Electron against temporary Git repositories. On headless Linux, use `xvfb-run --auto-servernum npm test`.

## License

Git Titan is free to use, including for work at a company. You may copy, modify and share it. You may not sell it, or sell a product or service whose value comes entirely or mostly from Git Titan, including paid hosting or support for it. See [LICENSE](LICENSE) for the full terms: the MIT License with the Commons Clause condition.
