# chores

The page for the weekly chore planner, served by GitHub Pages. It is an empty shell: all chore
data lives in a private repository and is read through the GitHub API with a token kept only on
the phone that uses it. This repository holds code only (no chore names, notes or tokens).

Files: `index.html`, `app.js` (plain JavaScript), `style.css` (screen and one-page print sheet),
`manifest.webmanifest` and icons (home-screen web app). Browser tests live in the private data
repository (they use chore data). After deploy only bugs are fixed; ideas go to `V2.md` in the data repository.

Releasing a change: bump the same version string in `app.js` (VERSION), `version.json` and the two `?v=` in `index.html` (the data repo browser test checks they match). Installed apps pick it up on next open or Refresh.
