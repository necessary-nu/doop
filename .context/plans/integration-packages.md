# Plan: integration packages

Spec: [../specs/integration-packages.md](../specs/integration-packages.md). Each task names its test first; tests
live in `tests/` and run with `bun run test`. A prebuilt fixture package, `tests/fixtures/integrations/fixture/`
(a manifest, hand-written ES modules and one migration), exercises every hook. The localisation and planning
packages are built in their own repos against the released API: planning needs Phases 1-4, localisation Phases
1-5.

## Phase 1 — Loading on the server

0. **Fixture package.** `tests/fixtures/integrations/fixture/`: `manifest.json`, hand-written `server.js` and
   `client.js` (plain ES modules, no build step), `client.css` and one drizzle-kit migration creating
   `fixture_items`. Each later task adds what its test needs to it. Beside it, `tests/fixtures/integrations/broken/`
   holds the packages that must be refused (a bad manifest, a failing migration, a throwing factory, an unsupported
   `apiVersion`), one folder each.
1. **Manifest.** `tests/integrationManifest.test.ts`: a valid manifest parses; a malformed id, a built-in's id, a
   duplicate id, a file the folder does not have and an unsupported `apiVersion` are each refused with the reason.
   `shared/integrationManifest.ts` (zod) and `INTEGRATION_API_VERSION`.
2. **Directory and config.** Same test file: `DOOP_INTEGRATIONS_DIR` defaults to `integrations` under the working
   directory, and `integrationConfig('my-thing')` returns the `DOOP_INTEGRATION_MY_THING_*` variables without the
   prefix. Both in `server/env.ts`; `.env.example` documents them.
3. **Loader.** `tests/integrationLoader.server.test.ts`, a server started on the fixture directory: (a) the
   fixture's migration ran under `__integration_fixture` and its table exists; (b) its `connectRouter` answers
   under `/api/integrations/fixture/` and its `canvasRouter` under `/api/canvases/:id/fixture/`; (c) a package
   whose migration fails, whose factory throws or whose `apiVersion` is unsupported is skipped and the server
   starts; (d) `GET /api/integrations` lists every package, loaded or not, with the reason. `server/integrationLoader.ts`
   runs as a boot step right after `initDb()` and appends the loaded packages to `extensions`; code that read
   `extensions` while modules loaded (the connect routes in `server/integrations.ts`) moves into
   `mountIntegrationRoutes()`, called after it.
4. **Server API.** Same server test: the fixture's factory receives `IntegrationServerApi`, and a table it defines
   with `doop.drizzle` is read and written through `doop.db`. `server/integrationApi.ts`, listed in `knip.jsonc`'s
   `entry`, since only packages use its exports.
5. **Volume.** `docker-compose.yml` mounts `./integrations` at `/app/integrations`.

## Phase 2 — Loading in the browser

6. **Shim entries.** `tests/integrationBuild.test.ts`: after `vite build`, `dist/.vite/manifest.json` names an entry
   chunk for each of `src/integrationApi/react.ts`, `react-jsx-runtime.ts`, `react-dom.ts` and `index.ts`, and
   each keeps its exports. `vite.config.ts` build options; the shims listed in `knip.jsonc`'s `entry`.
7. **Page HTML.** `tests/integrationHtml.test.ts`: `pageHtml` puts the import map, the stylesheet links and
   `__DOOP_INTEGRATIONS__` ahead of the first module script, and the `/c/:canvasId` banner where it went before.
   `server/pageHtml.ts`; every HTML route in `server/index.ts` answers through it, `express.static` takes
   `index: false`, and `BUILD_ID` hashes the loaded packages too.
8. **Package files.** `tests/integrationLoader.server.test.ts`: `/integrations/fixture/client.js` answers the file
   with long caching under its hash query; a path outside the package's folder is a 404.
9. **Import before mount.** `tests/integrationClient.browser.test.ts`, on a fixture page carrying the map the
   server writes: the fixture's `client.js` registers, its component renders with the app's React (a hook from
   `@doop-design/integration-api` works inside it), and a client that fails to import is skipped while the app
   still mounts. `src/main.tsx`; `registerIntegration` in `src/integrations/index.tsx` with the list read at call
   time; `ACTIONS` read through a function.
10. **Development.** The Vite plugin that writes the map for `bun run dev`, and the `/integrations/` proxy. Checked
    by running `bun run dev` with `DOOP_INTEGRATIONS_DIR` at the fixture directory and opening a canvas.

## Phase 3 — Lifecycle, and the built-ins on the hooks

11. **Deletion and reseal.** `tests/integrationLifecycle.server.test.ts`: deleting a canvas calls the fixture's
    `onCanvasDeleted`; deleting an account calls its `onUserDeleted` before the account's canvases go; its
    `sealedColumns` are sealed by the backfill. Called from `persist.deleteCanvas`, `purgeUserData` and
    `server/secretBackfill.ts`.
12. **Built-ins off the core.** The existing Linear, Slack and Storybook tests, `accountDeletion.test.ts` and
    `secretBox.test.ts` pass unchanged after: the definitions of `linear_*`, `slack_*` and `storybook_sources` move
    to their folders (`drizzle.config.ts` lists them, and `npx drizzle-kit generate` then writes no migration),
    and their entries in `server/accountDeletion.ts`, `server/secretBackfill.ts` and `server/db/persist.ts` move to
    the hooks. A new case in `tests/importBoundariesLint.test.ts` (or a test beside it): no file outside
    `server/linear/`, `server/slack/`, `server/storybook/` and `server/extensions.ts` imports from those folders or
    names their tables.
13. **Automation steps.** `tests/automations.server.test.ts`: a stored Slack step and a stored Linear step parse
    and run as before; the fixture's step is checked by its schema and run through `runAutomationAction`. A new
    component test, `tests/automationStepEditor.test.tsx`: the fixture's step is offered in the editor and its
    incomplete reason shows. `IntegrationStep` in `shared/automations.ts`; `automationStep` on both sides; the
    Slack and Linear code in `src/pages/AutomationEditor.tsx`, `src/components/AutomateShell.tsx`,
    `src/pages/Automations.tsx` and `src/lib/api.ts` moves into their integrations.

## Phase 4 — Room data and UI slots

14. **Room data.** `tests/integrationRoom.server.test.ts`: a joining browser's `init` carries the fixture's
    `initData` for that user; `doop.broadcast` inside a write reaches the room after commit, and never when the
    write is refused. `init` and `ServerMessage` in `shared/types.ts`, the join in `server/index.ts`,
    `src/lib/ws.ts`.
15. **Commands and menus.** `tests/integrationSlots.test.tsx`: the fixture's action shows in the palette and runs;
    its `elementMenu`, `frameMenu` and `pageMenu` items render in their menus; a component that throws shows the
    error fallback and leaves the rest of the menu working. `ACTIONS`, `ElementContextMenu.tsx`,
    `FrameContextMenu.tsx`, `PagesPanel.tsx`. `tests/actionRegistry.test.ts` checks the fixture's chord against the
    built-in ones.
16. **Sections, badges, bar and tab.** Same file: `elementSection`, `frameSection`, `pageSection`, `layerBadge`,
    `topBar` and `layersTab` render where the spec puts them, and only for an editor where the slot changes the
    canvas.
17. **Markers.** `tests/integrationMarkers.browser.test.ts`, on the canvas page fixture
    (`tests/canvasPageFixture.ts`): a marker for an element id sits on that element, follows it when the frame
    moves, and hides with its view option.
18. **Client API.** Same browser file: `saveFrameHtml` through the API is one undo step; a `beginIntegrationEdit`
    entry undoes and redoes; `ensureElementId` stamps once and answers the same id after.
19. **Integrations page.** `tests/integrationsPage.test.tsx`: a package with no connection fields shows its name
    and version; a package that did not load shows the reason; a package with a `SettingsCard` shows it.

## Phase 5 — Frame pipeline

20. **Compose on the server.** `tests/integrationCompose.server.test.ts`, with a fixture `apply` that upper-cases
    the text of the elements its data names: `/i/<id>.png`, the version preview and a non-composing client's
    `frame:updated` show the change; `doop.bumpRender` retires the cached image; `doop.restyle` sends a legacy
    connection the frame again; `store.loadPages` awaits the fixture's `loadPages` before it answers.
    `server/frameCompose.ts`, `server/styleVersion.ts`, `server/legacyFrames.ts`, `server/store.ts`.
21. **Frame written.** Same server test: `onFrameWritten` sees a create, an update and a delete, each after commit,
    and nothing for a refused write.
22. **Compose and save in the browser.** `tests/integrationCompose.browser.test.ts`: the frame shows the composed
    text; a change to the fixture's data posts the frame again; editing the composed text saves a source without
    it, and the fixture's `strip` sees the edit. `src/lib/frameCompose.ts`, with the frame id passed through
    `frameSource`'s callers. Then the browsers that cannot compose a package's part:
    `tests/integrationComposeFallback.browser.test.ts` (the fixture's client composing, failing to load, and a
    signed-out guest), `tests/integrationCompose.server.test.ts` (a room join and REST answers naming which
    packages the client composes, a guest's join whatever it names), `tests/integrationCompose.test.ts` and
    `tests/integrationComposeClient.test.ts`. `server/legacyFrames.ts` (`frameForClient`), `server/index.ts`,
    `src/lib/frameCompose.ts` (`composedIntegrations`, `composesHeaders`, `composeAsGuest`), `src/lib/ws.ts`.
23. **Overflow.** `tests/integrationOverflow.browser.test.ts`: the overflow request reports an element whose text
    runs past its box and not one that fits. `src/frame-runtime/protocol.ts` and its handler.

## Phase 6 — Release and docs

24. **Types package.** `tests/integrationApiPack.test.ts`: `bun run pack:integration-api` writes declarations that
    a small package type-checks against. `scripts/pack-integration-api.mjs`, the `package.json` script and the
    publish workflow on `vX.Y.Z` release-please tags.
25. **Docs.** A TECHSTACK.md entry for the packages and their hooks; in RELEASE.md, mounting integrations on a
    self-hosted server and releasing the types package. Each phase's TECHSTACK lines land with that phase.

## Phase 7 — Follow-up polish (provenance, scoped writes, streaming previews & agent hints)

26. **Version previews while streaming.** `tests/integrationCompose.server.test.ts`: opening `GET /api/frames/:id/versions/:versionId`
    while an agent is mid-stream on that frame still composes every package's part into the version snapshot.
    `integrationParts` (`server/frameCompose.ts`) respects explicit `partial: false`, and the version preview route
    (`server/index.ts`) passes `{ partial: false }`.
27. **Surface-neutral Storybook hints & resident tool-name mapping.** `tests/residentIntegrationTools.test.ts` and
    `tests/storybookImport.test.ts`: Storybook's `NEXT_STEPS` (`server/storybook/mcpTool.ts`) and fidelity notes
    (`server/storybook/importer.ts`) avoid hardcoding `get_component_preview` without the Doop Agent equivalent, and
    the `# Integration tools` block in `server/resident.ts` notes the MCP-to-resident tool-name mapping for third-party
    `mcpGuideLines`.
28. **Scoped frame loading for package write routes (`doop.withFrames`).** `tests/integrationCanvasRoutes.server.test.ts`
    and `tests/integrationApiTypes.test.ts`: an `htmlFreeCanvasRoutes` write route (`POST`/`PATCH`) loads and holds only
    the frames it targets via `doop.withFrames(canvasId, frameIds, work)` (`server/integrationApi.ts`, backed by
    `store.withFrames`) without loading the rest of the canvas.
29. **Element copy & cross-frame move provenance (`onElementsCopied`).**
    - `tests/layersCopyIds.test.ts` (unit): `renameIds` (`src/lib/layers.ts`) and `remapElementIds` (`src/lib/layerEdits.ts`)
      assign fresh `newElementId()` values to copied elements that carry `data-doop-id`, leaving originals' comments/links
      untouched and returning `{ fromElementId, toElementId }` pairs; cross-frame moves keep ids when free and assign fresh
      ones on clash.
    - `tests/integrationElementCopies.server.test.ts` (server): `ElementCopyClaim` (`shared/frameCopy.ts`) on
      `PATCH /api/frames/:id` and `POST /api/canvases/:id/frames` verifies read access on `fromFrameId`, valid
      `isElementId`s, and `toElementId` presence in the stored HTML; queues `onElementsCopied` (`duplicate`, `paste`,
      `move`) durably after storage and strictly before `onFrameWritten`; drops invalid/unauthorized entries without
      failing the frame write.
    - Wire all editor copy/move paths (`duplicateLayers`, `dropLayerCopy`, `copyLayerOut`, `pasteLayer`,
      `replaceWithClip`, `transferLayer`/`transferLayers`, `detachLayer`, `groupCanvasShapes`, `ungroupCanvasGroup`)
      to pass `copiedElements` through `saveFrameHtml` / `api.updateFrame` / `api.createFrame`, and extend the fixture
      package and `@doop-design/integration-api` types pack (`bun run pack:integration-api`).
