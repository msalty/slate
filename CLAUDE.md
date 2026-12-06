# Working on Slate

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
