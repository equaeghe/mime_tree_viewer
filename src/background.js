// MV3 replaced messageDisplayScripts (manifest-registered or .register()-
// registered) with scripting.messageDisplay, which must be registered
// programmatically -- there is no manifest key for it. We unregister any
// stale registration first so re-running this on every background restart
// is idempotent rather than erroring on a duplicate id.
const PANE_SCRIPT_ID = "mime-tree-pane";

async function ensurePaneScriptRegistered() {
  try {
    await messenger.scripting.messageDisplay.unregisterScripts({
      ids: [PANE_SCRIPT_ID],
    });
  } catch (e) {
    // Nothing registered yet -- fine.
  }
  try {
    await messenger.scripting.messageDisplay.registerScripts([
      {
        id: PANE_SCRIPT_ID,
        js: ["mime/colors.js", "mime/bfs.js", "pane/pane.js"],
        css: ["pane/pane.css"],
        runAt: "document_idle",
      },
    ]);
  } catch (err) {
    console.error("MIME Tree Viewer: failed to register the pane script", err);
  }
}

// Deliberately a *pull* model: the pane script (running inside a specific
// message's document) asks "what's the MIME tree for the message I'm
// currently showing?" once it has finished initializing, rather than the
// background trying to guess/race when to push data into a document whose
// load timing it doesn't control. sender.tab.id identifies which tab (and
// therefore which currently displayed message) is asking.
async function buildTreeForTab(tabId) {
  const displayed = await messenger.messageDisplay.getDisplayedMessages(tabId);
  const messages = (displayed && displayed.messages) || [];
  debugLog(
    "getDisplayedMessages(",
    tabId,
    ") -> messages.length =",
    messages.length,
  );
  if (!messages.length) return null;
  const messageId = messages[0].id;
  const full = await messenger.messages.getFull(messageId, {
    decodeHeaders: true,
  });
  const tree = MimeBfs.buildAnnotatedTree(full);
  await fillDeletedAttachmentBodies(messageId, tree);
  return tree;
}

// getFull() only returns a text `body` for parts it renders inline (e.g.
// text/plain, text/html); parts with Content-Disposition: attachment --
// which includes text/x-moz-deleted placeholders -- come back with
// body === null regardless of their content-type. Fetch those specific
// parts' content the same way any other attachment's content would be
// fetched, via getAttachmentFile(), so the pane can recover the original
// attachment's content-type from the placeholder text.
async function fillDeletedAttachmentBodies(messageId, node) {
  if (!node) return;
  if (
    node.body === null &&
    node.partName &&
    MimeColors.baseContentType(node.contentType) === "text/x-moz-deleted"
  ) {
    try {
      const file = await messenger.messages.getAttachmentFile(
        messageId,
        node.partName,
      );
      node.body = await file.text();
    } catch (err) {
      debugLog(
        "failed to fetch deleted-attachment body for partName",
        node.partName,
        String(err),
      );
    }
  }
  const kids = (node.children || []).flatMap((c) =>
    c.isGroup ? c.items : [c],
  );
  await Promise.all(kids.map((c) => fillDeletedAttachmentBodies(messageId, c)));
}

// Relays console messages from the pane script (which runs inside the
// message document and has no visible console via the normal UI) into
// this background page's console, which IS reachable via
// Tools -> Developer Tools -> Debug Add-ons -> Inspect.
function debugLog(...args) {
  console.log("[MIME Tree Viewer]", ...args);
}

function resolveSenderTabId(sender) {
  const tabId = sender && sender.tab && sender.tab.id;
  debugLog("request from sender.tab.id =", tabId);
  if (typeof tabId === "number") return Promise.resolve(tabId);
  return messenger.tabs
    .query({ active: true, currentWindow: true })
    .then((tabs) => {
      const fallback = tabs && tabs[0] && tabs[0].id;
      debugLog("sender.tab missing, falling back to active tab id =", fallback);
      return fallback;
    });
}

async function displayedMessageId(tabId) {
  const displayed = await messenger.messageDisplay.getDisplayedMessages(tabId);
  const messages = (displayed && displayed.messages) || [];
  if (!messages.length) throw new Error("no displayed message");
  return messages[0].id;
}

// ---- part actions: download (save as) and open ----

const EXTENSION_BY_TYPE = {
  "text/plain": ".txt",
  "text/html": ".html",
  "image/jpeg": ".jpg",
  "image/svg+xml": ".svg",
  "application/pdf": ".pdf",
};

function suggestedFilename(msg) {
  let name = (msg.name || "").replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").trim();
  if (name) return name;
  const ct = msg.contentType || "";
  let ext = EXTENSION_BY_TYPE[ct];
  if (!ext) {
    const subtype = ct.split("/")[1] || "";
    ext = /^[a-z0-9]{1,5}$/.test(subtype) ? `.${subtype}` : "";
  }
  return `part-${msg.partName}${ext}`;
}

// Blob URLs handed to downloads.download() must stay alive until the
// download finishes; release them when it does.
const downloadUrls = new Map();
messenger.downloads.onChanged.addListener((delta) => {
  if (delta.state && delta.state.current !== "in_progress") {
    const url = downloadUrls.get(delta.id);
    if (url) URL.revokeObjectURL(url);
    downloadUrls.delete(delta.id);
  }
});

async function downloadPart(tabId, msg) {
  const messageId = await displayedMessageId(tabId);
  const file = await messenger.messages.getAttachmentFile(
    messageId,
    msg.partName,
  );
  const url = URL.createObjectURL(file);
  try {
    const id = await messenger.downloads.download({
      url,
      filename: suggestedFilename(msg),
      saveAs: true,
    });
    downloadUrls.set(id, url);
  } catch (err) {
    URL.revokeObjectURL(url);
    // Cancelling the Save As dialog rejects; that is not an error for us.
    if (!/cancel/i.test(String(err))) throw err;
  }
  return { ok: true };
}

async function openPart(tabId, msg) {
  const messageId = await displayedMessageId(tabId);
  await messenger.messages.openAttachment(messageId, msg.partName, tabId);
  return { ok: true };
}

// Fetches one part's content for the pane's single-part view. Text comes
// back decoded using the part's declared charset (default UTF-8); images
// come back as a data: URL so the pane can show them without blob/CSP
// questions.
async function getPartContent(tabId, msg) {
  const messageId = await displayedMessageId(tabId);
  const file = await messenger.messages.getAttachmentFile(
    messageId,
    msg.partName,
  );
  const buffer = await file.arrayBuffer();

  if ((msg.contentType || "").startsWith("image/")) {
    const blob = new Blob([buffer], { type: msg.contentType });
    const dataUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    });
    return { dataUrl };
  }

  const m = /charset\s*=\s*"?([^";\s]+)/i.exec(msg.contentTypeHeader || "");
  let decoder;
  try {
    decoder = new TextDecoder(m ? m[1] : "utf-8");
  } catch (e) {
    decoder = new TextDecoder("utf-8");
  }
  return { text: decoder.decode(buffer) };
}

function handleRuntimeMessage(msg, sender) {
  if (!msg) return undefined;

  if (msg.type === "MIME_TREE_DEBUG") {
    debugLog("(pane)", ...(msg.args || []));
    return undefined;
  }

  if (msg.type === "MIME_TREE_DOWNLOAD" || msg.type === "MIME_TREE_OPEN") {
    const action = msg.type === "MIME_TREE_DOWNLOAD" ? downloadPart : openPart;
    return resolveSenderTabId(sender)
      .then((tabId) => action(tabId, msg))
      .catch((err) => {
        console.error("MIME Tree Viewer:", msg.type, "failed", err);
        return { error: String(err) };
      });
  }

  if (msg.type === "MIME_TREE_GET_PART") {
    return resolveSenderTabId(sender)
      .then((tabId) => getPartContent(tabId, msg))
      .catch((err) => ({ error: String(err) }));
  }

  if (msg.type === "MIME_TREE_REQUEST") {
    return resolveSenderTabId(sender).then((resolvedTabId) => {
      if (typeof resolvedTabId !== "number") {
        debugLog("no usable tab id, returning null tree");
        return { tree: null };
      }
      return buildTreeForTab(resolvedTabId)
        .then((tree) => {
          debugLog(
            "built tree:",
            tree
              ? `root=${tree.contentType}, parts=${JSON.stringify(tree).length}b`
              : "null",
          );
          return { tree };
        })
        .catch((err) => {
          console.error(
            "MIME Tree Viewer: failed to build tree for tab",
            resolvedTabId,
            err,
          );
          return { tree: null };
        });
    });
  }

  if (msg.type === "MIME_TREE_GET_STATE") {
    return messenger.storage.local.get([
      "mimeTreePane.collapsed",
      "mimeTreePane.height",
    ]);
  }

  if (msg.type === "MIME_TREE_SET_STATE") {
    return messenger.storage.local.set(msg.state || {});
  }

  return undefined;
}

messenger.runtime.onMessage.addListener(handleRuntimeMessage);
ensurePaneScriptRegistered();
