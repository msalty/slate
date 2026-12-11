# Working on Slate

A local-first, offline-capable Markdown notes PWA. The README is the reference
for what it does, how it is built and how sync works.

## Rebuild `dist/` with every change

`dist/` is committed and is what gets deployed, so every change to the app
ships with a fresh build in the same commit:

1. Make the change, then run `npm test`.
2. Run `npm run build` (typechecks, then builds).
3. Commit the source and everything the build changed under `dist/` together:
   the hashed bundles in `dist/assets/`, `dist/index.html` and `dist/sw.js`.

`dist/sw.js` carries the service worker's precache manifest, so a commit without
it leaves installed copies of the app running the old code. Changes that touch
nothing the build reads (docs, tests only) don't need a rebuild.

## The container (`docker/`)

A `slate` Docker image serves the built app and the vault over WebDAV from one
origin. **Read `docs/hosting.md` before any work in `docker/`.**

- `docker/` is self-contained. Work there never requires a change in `src/`,
  and work in `src/` never has to think about the container.
- The image ships the tracked `dist/`; it does not build its own.
- Slate must keep working on every other host. The container is one way to
  host it, never a requirement.
- After a change there, build the image and run its checks:
  `docker build -f docker/Dockerfile -t slate:test .` then
  `docker/test/integration.sh slate:test`. The build runs `slate-admin`'s
  unit tests (`go test` in `docker/admin/`).
- A user's vault must keep its own `<Location>` block in Apache's config. One
  regex block for every user lets a MOVE or COPY write into another user's
  vault; `docs/hosting.md` explains why.

## Helpers

Calendars and contacts reach the vault through helpers in other repositories
(Slate Bridge for Mac, and a planned Linux container). Slate ships no
integration code. The file format between them is
`docs/calendar-contacts.md`, which wins over the helpers' own plans.

## Rules

- No personal data in the repo, the image or commit messages.
- Ask before pushing or opening a PR.
