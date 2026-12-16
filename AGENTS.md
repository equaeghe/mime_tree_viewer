# Notes for AI coding sessions on this repo

Read `README.md` first (layout, build, install, debugging). This file holds
what is *not* obvious from the code: constraints, verified API facts,
decisions the owner has already made, and workflow tips.

## Hard constraints / owner preferences

- Thunderbird MailExtension, **Manifest V3**, **no Experiment APIs**. The
  owner runs **Thunderbird 162** (`strict_min_version` is 155).
- Keep the code small. Prefer reusing Thunderbird-native functionality over
  re-implementing it (e.g. no own HTML rendering/sanitising -- that is why the
  single-part view only does `text/plain` and images).
- No test framework and no way to run Thunderbird headless here. Validation
  is `node --check src/**/*.js`; the owner then reloads the add-on
  (Debug Add-ons -> Load Temporary Add-on -> `src/manifest.json`) and tests
  manually. Say clearly what was not run.
- Owner's working style: concise, one step at a time, discuss before
  building larger features, ask a question when a design choice is open.
- Do not create stray files in the repo (see "Looking up Thunderbird APIs").

## Message protocol (pane -> background, `runtime.sendMessage`)

| type                  | purpose                                                    |
| --------------------- | ---------------------------------------------------------- |
| `MIME_TREE_REQUEST`   | pane asks for the annotated tree of its message            |
| `MIME_TREE_GET_PART`  | text (decoded) or image (`dataUrl`) of one part, for the single-part view |
| `MIME_TREE_DOWNLOAD`  | save a part (`downloads.download`, Save As dialog)         |
| `MIME_TREE_OPEN`      | open a part (`messages.openAttachment`)                    |
| `MIME_TREE_GET_STATE` / `MIME_TREE_SET_STATE` | persisted pane height/collapsed          |
| `MIME_TREE_DEBUG`     | pane console relay                                         |

The background identifies the message from `sender.tab.id` ->
`messageDisplay.getDisplayedMessages(tabId)` (returns a `MessageList`
`{id, messages}`, not an array). Parts are addressed by `partName`.

## Features and how they work

- **Single-part view** (click a `text/plain` or `image/*` chip, inline or
  attachment): `pane.js` adds `body.mime-override`; CSS hides every child of
  `<body>` except `.mime-view` and the scroll spacer, and `.mime-view`
  holds a `<pre>` (`textContent`) or `<img src="data:...">`. Clicking again
  restores the native view. Inline text uses `node.body` from the tree;
  everything else is fetched on demand with `getAttachmentFile`.
- **Selected-node aura**: each family rule in `pane.css` sets
  `--mime-node-color`; `.mime-active` uses it in a `box-shadow`. The glow
  must fade out within half the vertical sibling gap (`.mime-children`
  gap), so spread+blur are tied to that gap.
- **Pictograms** on leaf chips (`isActionable`: has `partName`, no
  children, not `multipart/*`, not `text/x-moz-deleted`): Open (only if the
  part has a `name`) and Save. All such chips are the same width
  (`.mime-has-actions`, 158px); an unavailable Open leaves an empty
  `.mime-action-spacer` so the Save icons align. Blob URLs for downloads
  are revoked from `downloads.onChanged`.
- Sizes are duplicated between `pane.css` and the constants at the top of
  `pane.js` (`NODE_HEIGHT`, `NODE_GAP`, padding); keep them in sync.

## Code map (where to hook in)

- `background.js`: `resolveSenderTabId(sender)` (message -> tab),
  `displayedMessageId(tabId)` (tab -> message id), `getPartContent`,
  `downloadPart`, `openPart`, `buildTreeForTab`, and the single
  `handleRuntimeMessage` dispatcher. New per-part actions belong here as a
  new `MIME_TREE_*` type taking `{partName, ...}`.
- `pane.js`: `buildChip` (per-node DOM), `buildActions`/`buildActionButton`
  (pictograms; SVG paths are constants `ICON_*`), `isActionable`,
  `isViewable`/`toggleView` (single-part view), `requestAction` (generic
  pane -> background call for the pictograms).
- `colors.js` `classify()` is the one place that maps content-type /
  disposition / deleted placeholders to family + shade.

## Conventions

- Bump `version` in `manifest.json` per feature and add a README changelog
  entry (the changelog has no entries for 0.2.x; do not backfill unless
  asked).
- The owner tuned the aura to `box-shadow: 0 0 6px 4px var(--mime-node-color)`
  after seeing it live (more than the 5px the half-gap rule suggests);
  do not "correct" it back.
- Chips with pictograms must keep one common width, whether or not Open is
  available (owner request: Save icons must align).
- Everything above was confirmed working by the owner in Thunderbird 162
  (viewing text/images, aura, Open/Save, aligned icons).

## Verified Thunderbird 162 API facts / quirks

- `messages.getFull()` gives `body` only for parts it renders inline;
  `Content-Disposition: attachment` parts (including `text/x-moz-deleted`
  placeholders) have `body === null`; fetch via `getAttachmentFile`.
- `getAttachmentFile` works for inline parts too (confirmed by owner).
- `messages.openAttachment(messageId, partName, tabId)` **throws**
  (`this.name is undefined`) for parts without a filename, typically body
  parts. Hence Open is only shown for named parts.
- `downloads.download({url: blobUrl, filename, saveAs: true})` works;
  cancelling Save As rejects with a message containing "cancel" (ignored).
- `data:` URLs for `<img>` work in the message document.
- `messages.deleteAttachments(messageId, partNames)` exists (permission
  `messagesModifyPermanent`) but only replaces parts by inline
  `text/x-moz-deleted` placeholders. **The owner dislikes that and
  declined to build a trash pictogram on it.**
- Considered and declined: opening unnamed parts via `downloads.open`
  (needs `downloads.open` permission, user-input requirement, leaves files
  in Downloads).

## Planned / future

- Deleting (really removing) subparts by piping messages through the
  owner's separate **tb_mail_pipe** add-on (arbitrary Python scripts).
  Not started. The pane already has the pieces such a feature needs:
  per-node `partName`, a place for more pictograms (`buildActions`), and a
  background request/response protocol. Expect to design the
  cross-extension call (`runtime.sendMessage(otherExtensionId, ...)`)
  together with the owner.

## Looking up Thunderbird APIs offline

The sandbox has no network. The installed Thunderbird (Nix store path,
find it with `readlink -f $(which thunderbird)`) contains the API schemas in
`lib/thunderbird/omni.ja`:

- Thunderbird APIs: `chrome/messenger/content/messenger/schemas/*.json`
- Toolkit/WebExtension APIs (e.g. `downloads`):
  `chrome/toolkit/content/extensions/schemas/*.json`

Extract **into /tmp, in the same terminal call you search in** (`/tmp` is
wiped between calls), e.g.:

```
mkdir -p /tmp/tb && cd /tmp/tb && unzip -o -q <omni.ja> 'chrome/messenger/content/messenger/schemas/messages.json' && grep -n '"name": "openAttachment"' chrome/messenger/content/messenger/schemas/messages.json
```

Chain with `&&` so a failed `cd` cannot cause the extraction to land in the
repo (this once created a stray `chrome/` directory here).
