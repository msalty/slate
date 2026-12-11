# Slate

A local-first, offline-capable Markdown notes PWA. The README is the reference
for what it does, how it is built and how sync works.

## The container (`docker/`)

A `slate` Docker image serves the built app and the vault over WebDAV from one
origin. **Read `docs/hosting.md` before any work in `docker/`.**

- `docker/` is self-contained. Work there never requires a change in `src/`,
  and work in `src/` never has to think about the container.
- The image ships the tracked `dist/`; it does not build its own.
- Slate must keep working on every other host. The container is one way to
  host it, never a requirement.

## Helpers

Calendars and contacts reach the vault through helpers in other repositories
(Slate Bridge for Mac, and a planned Linux container). Slate ships no
integration code. The file format between them is
`docs/calendar-contacts.md`, which wins over the helpers' own plans.

## Rules

- No personal data in the repo, the image or commit messages.
- Ask before pushing or opening a PR.
