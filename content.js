/*
 * content.js — runs in the ISOLATED world, in EVERY frame of the instance.
 *
 * Why all frames: the classic ServiceNow UI runs the actual app inside an
 * iframe named "gsft_main". The toolbar/shell is the top frame. Form DOM
 * (labels, fields) lives in gsft_main. By injecting into all frames we make
 * sure DOM features run where the form actually is.
 *
 * This world can read/modify the DOM but CANNOT read page JS globals
 * (g_form, g_user, g_ck). For those we use chrome.scripting in popup.js
 * with world:"MAIN". Here we only touch the DOM.
 */

const SNH = {
  varInsightOn: false,
  // Cached affecting-logic for the open catalog item, so every icon click and
  // re-apply reuses one fetch: { rows, setCount, setIds, itemName, itemSysId, index }.
  varInsightData: null,
  lastPrefillVariables: [],
  lastPrefillSource: null,
  lastPrefillResult: null,
};
const SNH_FRAME_COMMAND_SOURCE = "SN_DEV_HELPER_FRAME_COMMAND";
const SNH_PREFILL_PROGRESS_SOURCE = "SN_DEV_HELPER_PREFILL_PROGRESS";
/* Deliberately far above the worker's own inactivity bound: this only catches
 * a reply that never arrives at all, never a fill that is merely slow. */
const PREFILL_REPLY_CEILING_MS = 900000;

function handleFrameCommand(type) {
  if (type === "TOGGLE_VARIABLE_INSIGHT") {
    // Service Portal catalog forms live in the top frame; only it owns the icons.
    if (window === window.top) toggleVariableInsightIcons().catch(() => {});
    return null;
  }
  return null;
}

function broadcastFrameCommand(type) {
  chrome.runtime.sendMessage({ type });
}

window.addEventListener("message", (event) => {
  const msg = event.data;
  if (!msg) return;
  if (event.origin && event.origin !== location.origin) return;

  if (msg.source === SNH_FRAME_COMMAND_SOURCE) {
    handleFrameCommand(msg.type);
  }

  if (msg.source === SNH_PREFILL_PROGRESS_SOURCE) {
    const progress = msg.message || "Filling portal form…";
    if (window === window.top) showPrefillProgress(progress);
    /* The worker uses these as the liveness heartbeat for the fill it is
     * awaiting, so it has to hear from the top frame too — not only from a
     * sub-frame that needs its toast relayed. `relay` says which is which. */
    chrome.runtime.sendMessage({
      type: "PREFILL_PROGRESS",
      message: progress,
      relay: window !== window.top,
    }).catch(() => {});
  }
});

function decodedVariants(text) {
  const values = [];
  let value = String(text || "");
  for (let i = 0; i < 3 && value; i++) {
    values.push(value);
    try {
      const decoded = decodeURIComponent(value);
      if (decoded === value) break;
      value = decoded;
    } catch (e) {
      break;
    }
  }
  return values;
}

function recordContextFromText(text) {
  for (const value of decodedVariants(text)) {
    const workspace = value.match(
      /\/now\/(?:[^/?#]+\/)*record\/([^/?#]+)\/([0-9a-f]{32})(?:[/?#]|$)/i
    );
    if (workspace) return { table: workspace[1], sysId: workspace[2] };

    const classic = value.match(/\/([a-z][a-z0-9_]*)\.do(?:[?#]|$)/i);
    const sysId = sysIdFromText(value);
    if (classic) {
      const routeTable = classic[1];
      const table = routeTable.toLowerCase().endsWith("_list")
        ? routeTable.slice(0, -"_list".length)
        : routeTable;
      return { table, sysId };
    }
  }
  return { table: null, sysId: sysIdFromText(text) };
}

/*
 * A record opened as a SUB-TAB nests a second record inside the route of the
 * one that owns the tab:
 *
 *   /now/<experience>/record/<table>/<id>
 *   /now/<experience>/record/<owner>/<owner id>/params/.../sub/record/<table>/<id>
 *
 * The identity must be the record the form is showing, which is the innermost
 * one. Only a `sub/record/<table>/<id>` segment moves it: any other trailing
 * path leaves the tab's own record in place, and the live identity gate still
 * has to agree with whatever this returns before a single value is read.
 *
 * The owning record is deliberately not constrained. It is not part of either
 * half of the read -- the stored side queries the sub-record's own table and
 * the live side is pinned to the sub-record's form and every corroborating
 * ancestor -- so gating on it would refuse working surfaces to no benefit.
 */
const WORKSPACE_SUBRECORD_PATTERN = "/sub/record/([^/?#]+)/([0-9a-f]{32})(?:[/?#]|$)";

function workspaceSubRecordFromText(value) {
  // A fresh regex per call: a shared global one carries `lastIndex` between
  // calls and would skip matches. The LAST match wins, so deeper nesting still
  // resolves to the record actually on screen.
  const pattern = new RegExp(WORKSPACE_SUBRECORD_PATTERN, "gi");
  let table = "";
  let sysId = "";
  let match = pattern.exec(value);
  while (match) {
    table = String(match[1] || "").toLowerCase();
    sysId = String(match[2] || "").toLowerCase();
    match = pattern.exec(value);
  }
  return table && sysId ? { table, sysId } : null;
}

// Preserve the complete Workspace experience path. recordContextFromText is
// intentionally lossy because its other callers need only table/sys_id; the
// Variable Values router must distinguish the single `sow` segment from other
// and multi-segment experiences before it decides which form reader may run.
function workspaceRecordContextFromText(text) {
  for (const value of decodedVariants(text)) {
    /*
     * The experience group is LAZY so it stops at the FIRST `record/`. Greedy
     * was wrong on a sub-tab: it resolved the right record but let the
     * experience path swallow the whole trail
     * ("psm/workspace/record/<owner table>/<id>/params/selected-tab-index/6/sub"),
     * which matches no allowlisted pair, so every sub-tab refused. On a route
     * with one `record/` the two are identical.
     */
    const match = value.match(
      /\/now\/((?:[^/?#]+\/)*?)record\/([^/?#]+)\/([0-9a-f]{32})(?:[/?#]|$)/i
    );
    if (!match) continue;
    const experiencePath = match[1]
      .split("/")
      .filter(Boolean)
      .map((part) => part.toLowerCase());
    const sub = workspaceSubRecordFromText(value);
    return {
      experiencePath,
      table: sub ? sub.table : String(match[2] || "").toLowerCase(),
      sysId: sub ? sub.sysId : String(match[3] || "").toLowerCase(),
    };
  }
  return null;
}

/*
 * Translation Lens refuses every Workspace record route, saved or not, while
 * the classic-form link it offers instead needs a saved record's sys_id.
 * workspaceRecordContextFromText answers only the second question: its id
 * group is 32-hex, so a new record's route (`record/<table>/-1`) returns null
 * there and would otherwise fall through to the classic-frame probe, where an
 * embedded marker-matched classic frame could be accepted as the form.
 */
function isWorkspaceRecordRoute(text) {
  return decodedVariants(text).some((value) =>
    /\/now\/(?:[^/?#]+\/)*?record\/[^/?#]+\/[^/?#]+(?:[/?#]|$)/i.test(value)
  );
}

/*
 * Workspace Variable Values is allowlisted per (experience path, table) PAIR,
 * never by either half alone. Widening this list is a deliberate act: each
 * entry means that surface's live rendering and its stored-side routing were
 * both verified, and a pair that is absent is refused with the truthful
 * unsupported message rather than guessed at.
 *
 * Matching the pair matters. `psm/workspace` may not borrow the RITM reader
 * because it is a Workspace route, and `sow` may not borrow the producer
 * reader because the table happens to be producer-backed. Segment count is not
 * the rule and never was the point: `sow` is one segment and `psm/workspace`
 * is two, and both are refused for any table not named beside them.
 *
 * `kind` selects the stored reader, not the panel wording: `ritm` reads
 * sc_item_option through the RITM's catalog item, `producer` reads the
 * record's own question_answer rows.
 */
const WORKSPACE_SUPPORTED_SURFACES = [
  { experiencePath: ["sow"], table: "sc_req_item", kind: "ritm" },
  { experiencePath: ["psm", "workspace"], table: "sn_slm_case", kind: "producer" },
  { experiencePath: ["psm", "workspace"], table: "sn_slm_task", kind: "producer" },
];

function workspaceSurfaceKey(experiencePath, table) {
  return (Array.isArray(experiencePath) ? experiencePath.join("/") : "") + ":" + table;
}

// The route's surface, or null when this exact pair is not supported.
function workspaceSupportedSurface(route) {
  if (!route || !Array.isArray(route.experiencePath)) return null;
  const path = route.experiencePath.join("/");
  const match = WORKSPACE_SUPPORTED_SURFACES.find(
    (surface) =>
      surface.experiencePath.join("/") === path && surface.table === route.table
  );
  // Shape-checked here rather than through isSysId so this gate stays with the
  // other route helpers and depends on nothing defined further down the file.
  if (!match || !/^[0-9a-f]{32}$/i.test(String(route.sysId || ""))) return null;
  return { kind: match.kind, key: workspaceSurfaceKey(match.experiencePath, match.table) };
}

function workspaceRecordContextMatches(left, right) {
  if (!left || !right) return false;
  return (
    Array.isArray(left.experiencePath) &&
    Array.isArray(right.experiencePath) &&
    left.experiencePath.join("/") === right.experiencePath.join("/") &&
    left.table === right.table &&
    left.sysId === right.sysId
  );
}

function parseClassicLabel(labelEl) {
  const parts = labelEl.id.split(".");
  if (parts.length < 3) return null;
  return {
    table: parts[1],
    field: parts.slice(2).join("."),
    target: labelEl,
  };
}

function walkRoots(root, visit) {
  if (!root || !root.querySelectorAll) return;
  visit(root);
  root.querySelectorAll("*").forEach((el) => {
    if (el.shadowRoot) walkRoots(el.shadowRoot, visit);
  });
}

function getClassicFields() {
  return Array.from(document.querySelectorAll('[id^="label."]'))
    .map(parseClassicLabel)
    .filter(Boolean);
}

function removeSnhElements(selector) {
  document.querySelectorAll(selector).forEach((n) => n.remove());
  walkRoots(document, (root) => {
    if (root === document) return;
    root.querySelectorAll(selector).forEach((n) => n.remove());
  });
}

/*
 * Single-row Table API read.
 *
 * This used to fetch directly from the isolated world. That carries the session
 * cookie but NOT the CSRF token, and an instance that enforces the token on REST
 * GETs answers 401 — observed on a real instance for every call. The failure was
 * silent: the caller of the day caught it and fell back to the form table, so
 * inherited fields resolved to the wrong table and their translations looked
 * absent rather than misfiled.
 *
 * Delegating to snGetMany routes the read through the MAIN-world helper, which
 * attaches X-UserToken from g_ck. Slower than a direct fetch by a message hop,
 * and correct on instances a direct fetch cannot read at all.
 */
async function snGet(table, query, fields) {
  return snGetMany(table, query, fields, 1);
}

async function snGetMany(table, query, fields, limit, options) {
  let resp;
  try {
    resp = await chrome.runtime.sendMessage({
      type: "SN_TABLE_GET",
      table,
      query,
      fields,
      limit: limit || 200,
      options: options || {},
    });
  } finally {
    snGetManyListeners.forEach((listener) => {
      try {
        listener(table);
      } catch (e) {}
    });
  }
  if (!resp || !resp.ok) {
    const error = new Error((resp && resp.error) || "Couldn't read " + table);
    // The HTTP status, when there was one: a 403 is a refusal, not a fault.
    if (resp && typeof resp.status === "number") error.status = resp.status;
    throw error;
  }
  return resp.result || [];
}

/*
 * Told each time a read finishes, whatever its answer. Prefill's export uses
 * this as the heartbeat for a read another tab is waiting on, so no reader has
 * to be threaded with a callback. An unrelated read finishing meanwhile only
 * extends that wait, which its own ceiling still bounds; nothing is routed by
 * it.
 */
const snGetManyListeners = new Set();

function snFieldValue(row, field) {
  const raw = row && row[field];
  if (raw == null) return "";
  if (typeof raw === "object" && !Array.isArray(raw)) {
    if (raw.value != null) return String(raw.value);
    if (raw.display_value != null) return String(raw.display_value);
    return "";
  }
  return String(raw);
}

function snFieldDisplay(row, field) {
  const raw = row && row[field];
  if (raw == null) return "";
  if (typeof raw === "object" && !Array.isArray(raw)) {
    if (raw.display_value != null) return String(raw.display_value);
    if (raw.value != null) return String(raw.value);
    return "";
  }
  return String(raw);
}

function isEmptyPrefillValue(value) {
  return value == null || String(value).trim() === "";
}

function isSysId(value) {
  return /^[0-9a-f]{32}$/i.test(String(value || ""));
}

function normalizeSourceInput(input) {
  const text = String(input || "").trim();
  const sysId = sysIdFromText(text) || (/^[0-9a-f]{32}$/i.test(text) ? text : null);
  if (sysId) return { kind: "sys_id", value: sysId.toLowerCase() };

  const ticketMatch = text.match(/[A-Za-z][A-Za-z0-9_-]*\d[A-Za-z0-9_-]*/);
  const value = (ticketMatch ? ticketMatch[0] : text).replace(/\^/g, "").trim();
  return { kind: "number", value };
}

/*
 * Which instance a Prefill run reads, and what it asks that instance for.
 *
 * A link names its own instance and always wins over the Read from choice. A
 * pasted link used to keep only its sys_id and read THIS instance's record
 * with that id: after a clone, a copy that may have changed since, and
 * otherwise a misleading "No copyable variables found". Anything else is read
 * where Read from says, which is this instance unless the person chose
 * another. A ticket not found here never falls back to another instance:
 * after a clone both continue the same number counter, so one number names a
 * different ticket on each.
 *
 * The rule for a ServiceNow origin is the worker's own: https, a
 * *.service-now.com host, no credentials. Custom domains are outside the
 * extension's host permissions.
 */
const PREFILL_SN_HOST = /^[a-z0-9-]+(\.[a-z0-9-]+)*\.service-now\.com$/i;
const PREFILL_ONLY_SERVICENOW = "GlideLens can only read from *.service-now.com instances.";

// The first absolute link in the text: { origin, href }, { refused } for one
// GlideLens may not read, or null when there is none.
function prefillLinkIn(text) {
  const match = String(text || "").match(/https?:\/\/[^\s"'<>]+/i);
  if (!match) return null;
  try {
    const url = new URL(match[0]);
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      !PREFILL_SN_HOST.test(url.hostname)
    ) {
      return { refused: true };
    }
    return { origin: url.origin, href: match[0] };
  } catch (e) {
    return { refused: true };
  }
}

/*
 * Returns { origin, remote, input, label } or { origin, error }. `input` is
 * what the instance that reads is sent: on this instance, exactly what was
 * typed, as before; elsewhere, a link's sys_id or the typed text. `label`
 * names a remote ticket in messages before the read answers: never a sys_id.
 */
function parsePrefillSource(input, chosenOrigin) {
  const text = String(input || "").trim();
  const here = location.origin;
  const link = prefillLinkIn(text);
  if (link && link.refused) return { origin: "", error: PREFILL_ONLY_SERVICENOW };
  if (link) {
    if (link.origin === here) return { origin: here, remote: false, input: text };
    const sysId = sysIdFromText(link.href);
    if (!sysId) {
      return {
        origin: link.origin,
        error: "That link doesn't open a ticket. Paste the ticket's own link, or type its number.",
      };
    }
    return { origin: link.origin, remote: true, input: sysId.toLowerCase(), label: "the linked ticket" };
  }
  const origin = chosenOrigin && chosenOrigin !== here ? chosenOrigin : here;
  if (origin === here) return { origin: here, remote: false, input: text };
  const typed = normalizeSourceInput(text);
  return {
    origin,
    remote: true,
    input: text,
    label: typed.kind === "sys_id" ? "that record" : typed.value,
  };
}

/*
 * Whether a failed or empty read may be down to this account's access rather
 * than the ticket, which is the only case switching the session could help.
 * "refused": the Table API answered 403. "hidden": a lookup came back empty,
 * because ACLs hide a row rather than refuse it, so a ticket that does not
 * exist looks the same. Anything else -- a timeout, a server error, a mistake
 * in what was typed -- is reported as itself.
 */
function prefillAccessError(message, access) {
  const error = new Error(message);
  error.access = access;
  return error;
}

function prefillReadAccess(error) {
  if (!error) return "";
  if (error.access) return error.access;
  return error.status === 403 ? "refused" : "";
}

/*
 * A refusal that arrives as a 200: the answer rows are readable but every
 * question they point at comes back nameless, because the account may read
 * the answers and not the question definitions. Measured on a configured
 * customer instance: variable_reader alone reads all of a case's
 * question_answer rows and values, and gets a blank question.name on every
 * one. Prefill matches by name, so those rows would otherwise vanish into "No
 * copyable variables found". Only when every row is nameless: a few blank
 * names are deleted questions, not access.
 */
function definitionsHidden(rows, idField, nameField) {
  const linked = (rows || []).filter((row) => snFieldValue(row, idField));
  return linked.length > 0 && linked.every((row) => !snFieldValue(row, nameField).trim());
}

/*
 * The options every read of one Prefill source carries. Empty for a read in
 * the tab the person is using; a read exported to another instance's tab adds
 * expectedOrigin and requireToken (see exportPrefillSource). `base` is the
 * read's own options, such as displayAll.
 */
function prefillReadOptions(readOptions, base) {
  return Object.assign({}, base || {}, readOptions || {});
}

// The instance's short name for messages: its subdomain, never a full URL.
function prefillInstanceLabel(origin) {
  try {
    return new URL(origin).hostname.split(".")[0] || "";
  } catch (e) {
    return "";
  }
}

async function resolveVariableSource(input, readOptions) {
  const parsed = normalizeSourceInput(input);
  if (!parsed.value) throw new Error("Enter a ticket number or sys_id.");

  const taskQuery =
    parsed.kind === "sys_id"
      ? "sys_id=" + parsed.value
      : "number=" + parsed.value;
  const taskRows = await snGetMany(
    "task",
    taskQuery,
    "sys_id,number,sys_class_name",
    2,
    prefillReadOptions(readOptions)
  );
  /*
   * A row is used only once it is shown to be the one asked for: the platform
   * silently ignores a query on a field it doesn't know, and answers with any
   * rows at all. Two different records with one number are refused rather
   * than settled by taking the first, which used to fill from whichever the
   * instance happened to list first.
   */
  const matching = taskRows.filter((row) =>
    parsed.kind === "sys_id"
      ? snFieldValue(row, "sys_id").toLowerCase() === parsed.value
      : snFieldValue(row, "number").trim().toLowerCase() === parsed.value.toLowerCase()
  );
  if (new Set(matching.map((row) => snFieldValue(row, "sys_id").toLowerCase())).size > 1) {
    const error = new Error(
      "Two records have number " + parsed.value + " on " +
        prefillInstanceLabel(location.origin) + ". Paste the ticket's link instead."
    );
    error.code = "ambiguous";
    throw error;
  }
  const task = matching[0];

  if (!task) {
    if (parsed.kind === "sys_id") {
      const catalogItem = await resolveCatalogItemDefinition(parsed.value, readOptions);
      if (catalogItem) {
        const itemName = catalogItem.name ? " (" + catalogItem.name + ")" : "";
        throw new Error(
          "That sys_id is the catalog item/record producer definition" +
            itemName +
            ". Paste a submitted ticket/record number or sys_id instead."
        );
      }
      return {
        mode: "producer",
        sysId: parsed.value,
        table: null,
        number: null,
        requestItemId: null,
      };
    }
    // ACLs hide a row rather than refusing it, so "missing" and "not yours to
    // read" are the same empty answer here.
    const notFound = prefillAccessError(
      "No task found for " + parsed.value + " that this account can read.",
      "hidden"
    );
    notFound.notFound = true;
    throw notFound;
  }

  const sysId = snFieldValue(task, "sys_id");
  const table = snFieldValue(task, "sys_class_name");
  const number = snFieldValue(task, "number");

  if (table === "sc_req_item") {
    return { mode: "catalog", sysId, table, number, requestItemId: sysId };
  }

  if (table === "sc_task") {
    const taskDetails = await snGetMany(
      "sc_task",
      "sys_id=" + sysId,
      "request_item",
      1,
      prefillReadOptions(readOptions)
    );
    const requestItemId = snFieldValue(taskDetails[0], "request_item");
    // A field this account may not read comes back blank, like an empty one.
    if (!requestItemId) throw prefillAccessError("Catalog task has no request item.", "hidden");
    return { mode: "catalog", sysId, table, number, requestItemId };
  }

  if (table === "sc_request") {
    const ritms = await snGetMany(
      "sc_req_item",
      "request=" + sysId,
      "sys_id,number",
      10,
      prefillReadOptions(readOptions)
    );
    if (ritms.length === 1) {
      return {
        mode: "catalog",
        sysId,
        table,
        number,
        requestItemId: snFieldValue(ritms[0], "sys_id"),
      };
    }
    if (ritms.length > 1) {
      throw new Error("REQ has " + ritms.length + " items. Paste a specific RITM.");
    }
    throw prefillAccessError("REQ has no requested items.", "hidden");
  }

  return { mode: "producer", sysId, table, number, requestItemId: null };
}

async function resolveCatalogItemDefinition(sysId, readOptions) {
  const tables = ["sc_cat_item_producer", "sc_cat_item"];
  for (const table of tables) {
    try {
      const rows = await snGetMany(
        table,
        "sys_id=" + sysId,
        "sys_id,name,sys_class_name",
        1,
        prefillReadOptions(readOptions, { displayAll: true, excludeRefLinks: true })
      );
      if (rows.length) {
        return {
          table,
          name: snFieldDisplay(rows[0], "name"),
          className: snFieldValue(rows[0], "sys_class_name"),
        };
      }
    } catch (e) {}
  }
  return null;
}

const UNSUPPORTED_VARIABLE_TYPES = new Set([
  "11",
  "12",
  "14",
  "15",
  "17",
  "19",
  "20",
  "24",
  "25",
  "31",
  "32",
  "container",
  "container_end",
  "container_start",
  "encrypted",
  "label",
  "macro",
  "password",
  "rich_text_label",
]);

function normalizeVariableType(type) {
  return String(type || "").trim().toLowerCase().replace(/\s+/g, "_");
}

function isAttachmentVariableType(type) {
  const normalized = normalizeVariableType(type);
  return normalized === "33" || normalized === "attachment";
}

// Page furniture: layout dividers, instructional HTML, captions, the container
// boundaries, and the embedded-widget types. None of them has a value on either
// side, so the panel drops them outright rather than listing them as
// permanently uncomparable noise. Their policy entries stay structural so a row
// that somehow reaches the comparison is still never fetched. Type labels are
// matched alongside the numbers because a definition may carry either: types 14
// and 17 read "Custom"/"Custom with Label" on current releases and "Macro"/
// "Macro with Label" on older ones. No structural type reaches the panel now.
const PANEL_OMITTED_VARIABLE_TYPES = new Set([
  "11",
  "12",
  "14",
  "15",
  "17",
  "19",
  "20",
  "24",
  "32",
  "break",
  "container_end",
  "container_split",
  "container_start",
  "custom",
  "custom_with_label",
  "label",
  "macro",
  "macro_with_label",
  "rich_text_label",
  "ui_page",
]);

function isPanelOmittedVariableType(type, typeDisplay) {
  return [normalizeVariableType(type), normalizeVariableType(typeDisplay)].some(
    (candidate) => PANEL_OMITTED_VARIABLE_TYPES.has(candidate)
  );
}

function isMultiRowVariableSetType(type) {
  const normalized = normalizeVariableType(type);
  return (
    normalized === "34" ||
    normalized === "multi_row" ||
    normalized === "multi_row_variable_set" ||
    normalized === "multi-row_variable_set"
  );
}

function isUnsupportedVariableType(type) {
  const normalized = normalizeVariableType(type);
  return normalized && UNSUPPORTED_VARIABLE_TYPES.has(normalized);
}

// Detects a multi-row variable set from an item_option_new_set record, whose
// own `type` reads "one_to_many"/"Multiple Rows" rather than the variable-level
// codes handled by isMultiRowVariableSetType.
function isMultiRowSetType(typeValue, typeDisplay) {
  const value = normalizeVariableType(typeValue);
  const display = normalizeVariableType(typeDisplay);
  return (
    value === "one_to_many" ||
    display.indexOf("multi") >= 0 ||
    isMultiRowVariableSetType(typeValue)
  );
}

// Numeric question-type codes are not stable enough to infer visibility here.
// In particular, 18 is Lookup Select Box on the verified developer instance,
// so treating it as Hidden mislabels ordinary variables. Only an explicit type
// label is accepted; the native path also uses the form's own visibility report.
function isHiddenVariableType(type, typeDisplay) {
  return (
    normalizeVariableType(type) === "hidden" ||
    normalizeVariableType(typeDisplay) === "hidden"
  );
}

function isSecretVariableType(type) {
  const normalized = normalizeVariableType(type);
  return (
    normalized === "25" ||
    normalized === "masked" ||
    normalized === "password" ||
    normalized === "encrypted"
  );
}

function parseVariableOrder(value) {
  const text = String(value == null ? "" : value).trim();
  if (!text) return { known: false, value: 0 };
  const order = Number(text);
  return Number.isFinite(order)
    ? { known: true, value: order }
    : { known: false, value: 0 };
}

function normalizeSourceVariable(row, mapping) {
  const name = snFieldValue(row, mapping.name).trim();
  const value = snFieldValue(row, mapping.value);
  const type = snFieldValue(row, mapping.type);
  if (!name) return { variable: null, skipped: 0 };
  if (isEmptyPrefillValue(value) && !isMultiRowVariableSetType(type)) {
    return { variable: null, skipped: 0 };
  }
  if (isUnsupportedVariableType(type)) return { variable: null, skipped: 1 };
  const order = parseVariableOrder(mapping.order ? snFieldValue(row, mapping.order) : "");

  return {
    variable: {
      name,
      label: snFieldDisplay(row, mapping.label),
      type,
      value,
      displayValue: snFieldDisplay(row, mapping.value),
      order: order.value,
      orderKnown: order.known,
      sourceSysId: mapping.sysId ? snFieldValue(row, mapping.sysId) : "",
      questionId: mapping.questionId ? snFieldValue(row, mapping.questionId) : "",
      variableSet: mapping.variableSet ? snFieldValue(row, mapping.variableSet) : "",
      referenceTable:
        (mapping.referenceTable ? snFieldValue(row, mapping.referenceTable) : "") ||
        (mapping.lookupTable ? snFieldValue(row, mapping.lookupTable) : "") ||
        (mapping.listTable ? snFieldValue(row, mapping.listTable) : ""),
    },
    skipped: 0,
  };
}

function addVariablesFromRows(target, rows, mapping) {
  let skipped = 0;
  rows.forEach((row, index) => {
    const normalized = normalizeSourceVariable(row, mapping);
    skipped += normalized.skipped;
    if (!normalized.variable) return;
    if (!target.has(normalized.variable.name)) {
      normalized.variable.sourceIndex = target.size + index / 100000;
      target.set(normalized.variable.name, normalized.variable);
    }
  });
  return skipped;
}

async function fetchCatalogVariables(requestItemId, readOptions) {
  const rows = await snGetMany(
    "sc_item_option_mtom",
    "request_item=" + requestItemId,
    [
      "sc_item_option.sys_id",
      "sc_item_option.value",
      "sc_item_option.item_option_new",
      "sc_item_option.item_option_new.name",
      "sc_item_option.item_option_new.question_text",
      "sc_item_option.item_option_new.type",
      "sc_item_option.item_option_new.order",
      "sc_item_option.item_option_new.variable_set",
      "sc_item_option.item_option_new.reference",
      "sc_item_option.item_option_new.lookup_table",
      "sc_item_option.item_option_new.list_table",
    ].join(","),
    300,
    prefillReadOptions(readOptions, { displayAll: true, excludeRefLinks: true })
  );
  const variables = new Map();
  const skipped = addVariablesFromRows(variables, rows, {
    name: "sc_item_option.item_option_new.name",
    label: "sc_item_option.item_option_new.question_text",
    type: "sc_item_option.item_option_new.type",
    order: "sc_item_option.item_option_new.order",
    value: "sc_item_option.value",
    sysId: "sc_item_option.sys_id",
    questionId: "sc_item_option.item_option_new",
    variableSet: "sc_item_option.item_option_new.variable_set",
    referenceTable: "sc_item_option.item_option_new.reference",
    lookupTable: "sc_item_option.item_option_new.lookup_table",
    listTable: "sc_item_option.item_option_new.list_table",
  });
  const refused = definitionsHidden(
    rows,
    "sc_item_option.item_option_new",
    "sc_item_option.item_option_new.name"
  );
  return { variables, skipped, refused };
}

async function fetchProducerVariables(source, readOptions) {
  const sysId = typeof source === "string" ? source : source && source.sysId;
  const table = typeof source === "object" && source ? source.table : "";
  const fields = [
    "sys_id",
    "value",
    "table_name",
    "table_sys_id",
    "document",
    "question",
    "question.active",
    "question.name",
    "question.question_text",
    "question.type",
    "question.order",
    "question.variable_set",
    "question.reference",
    "question.lookup_table",
    "question.list_table",
  ].join(",");
  const queries = table && sysId
    ? ["table_sys_id=" + sysId + "^table_name=" + table]
    : [];
  const variables = new Map();
  let skipped = 0;
  let readAny = false;
  let refused = false;
  let failure = null;
  const queriesUsed = [];

  for (const query of queries) {
    try {
      const rows = await snGetMany(
        "question_answer",
        query,
        fields,
        300,
        prefillReadOptions(readOptions, { displayAll: true, excludeRefLinks: true })
      );
      if (!rows.length) continue;
      if (definitionsHidden(rows, "question", "question.name")) refused = true;
      readAny = true;
      queriesUsed.push(query);
      skipped += addVariablesFromRows(variables, rows, {
        name: "question.name",
        label: "question.question_text",
        type: "question.type",
        order: "question.order",
        value: "value",
        sysId: "sys_id",
        questionId: "question",
        variableSet: "question.variable_set",
        referenceTable: "question.reference",
        lookupTable: "question.lookup_table",
        listTable: "question.list_table",
      });
    } catch (e) {
      // An impersonated requester is refused this table outright, which used
      // to read as "No copyable variables found". Any other error is a read
      // that failed, and is reported as one.
      if (prefillReadAccess(e) === "refused") refused = true;
      else if (!failure) failure = e;
    }
  }

  return { variables, skipped, readAny, refused, failure, queryUsed: queriesUsed.join(" | ") };
}

function isAttachmentVariable(variable) {
  return isAttachmentVariableType((variable && variable.type) || "");
}

function isMultiRowVariableSet(variable) {
  return isMultiRowVariableSetType((variable && variable.type) || "");
}

/*
 * Prefill copies values across unchanged.
 *
 * It used to mutate a few of them on the way past, appending random letters to
 * four variables matched by name so a copied record would clear a uniqueness
 * constraint on one instance's catalog. Same mistake as the hardcoded
 * prefill-timing Set — one tenant's vocabulary deciding behaviour for everyone
 * — but worse, because it silently CORRUPTED the copied value for anybody else
 * whose variables happened to share those names, with nothing in the UI saying
 * it had happened. The names are deliberately not repeated here; they were
 * somebody's internal catalog and this repo is public.
 *
 * Do not reintroduce name matching. If clearing a uniqueness constraint is
 * worth solving, it is a visible, opt-in transform the user asks for and can
 * see in the result, not a rule keyed off variable names.
 */

function splitSysIdList(value) {
  return String(value == null ? "" : value)
    .split(",")
    .map((item) => item.trim())
    .filter(isSysId);
}

function splitMaybeSysIdList(value) {
  return String(value == null ? "" : value)
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

async function resolveAttachmentDisplayValues(variables, onProgress, readOptions) {
  const attachmentVariables = Array.from(variables.values()).filter(
    (variable) => isAttachmentVariable(variable) && splitSysIdList(variable.value).length > 0
  );
  if (!attachmentVariables.length) return;

  const ids = [];
  attachmentVariables.forEach((variable) => {
    splitSysIdList(variable.value).forEach((id) => {
      if (ids.indexOf(id) < 0) ids.push(id);
    });
  });
  if (!ids.length) return;

  if (onProgress) onProgress("Resolving attachment names…");

  try {
    const rows = await snGetMany(
      "sys_attachment",
      ids.length === 1 ? "sys_id=" + ids[0] : "sys_idIN" + ids.join(","),
      "sys_id,file_name,content_type,size_bytes,table_name,table_sys_id",
      ids.length,
      prefillReadOptions(readOptions, { displayAll: true, excludeRefLinks: true })
    );
    const byId = {};
    rows.forEach((row) => {
      const id = snFieldValue(row, "sys_id");
      if (!id) return;
      byId[id] = {
        sysId: id,
        fileName: snFieldDisplay(row, "file_name") || id,
        contentType: snFieldValue(row, "content_type"),
        sizeBytes: snFieldValue(row, "size_bytes"),
        tableName: snFieldValue(row, "table_name"),
        tableSysId: snFieldValue(row, "table_sys_id"),
      };
    });

    attachmentVariables.forEach((variable) => {
      const variableIds = splitMaybeSysIdList(variable.value);
      const attachments = variableIds.map((id) => byId[id]).filter(Boolean);
      if (!attachments.length) return;
      variable.attachments = attachments;
      variable.displayValue = attachments.map((attachment) => attachment.fileName).join(",");
    });
  } catch (e) {
    /* Keep the raw attachment sys_id if metadata lookup is blocked. */
  }
}

function candidateMultiRowParents(source, variables) {
  const ids = [];
  const parentById = {};
  const add = (value, parent) => {
    if (!isSysId(value)) return;
    if (ids.indexOf(value) < 0) ids.push(value);
    if (parent && !parentById[value]) parentById[value] = parent;
  };
  add(source && source.requestItemId);
  add(source && source.sysId);
  variables.forEach((variable) => {
    if (!isMultiRowVariableSet(variable)) return;
    add(variable.sourceSysId, variable);
    add(variable.questionId, variable);
    add(variable.variableSet, variable);
  });
  return { ids, parentById };
}

async function fetchMultiRowAnswerRows(parentIds, readOptions) {
  const rows = [];
  const seen = new Set();
  const queries = [];
  let refused = false;
  let failure = null;
  const fields = [
    "sys_id",
    "parent_id",
    "row_index",
    "variable_set",
    "variable_set.name",
    "variable_set.internal_name",
    "variable_set.title",
    "item_option_new",
    "item_option_new.name",
    "item_option_new.question_text",
    "item_option_new.type",
    "item_option_new.order",
    "item_option_new.reference",
    "item_option_new.lookup_table",
    "item_option_new.list_table",
    "value",
  ].join(",");

  for (const parentId of parentIds) {
    const query = "parent_id=" + parentId;
    try {
      const result = await snGetMany(
        "sc_multi_row_question_answer",
        query,
        fields,
        1000,
        prefillReadOptions(readOptions, { displayAll: true, excludeRefLinks: true })
      );
      if (result.length) queries.push(query);
      if (definitionsHidden(result, "item_option_new", "item_option_new.name")) refused = true;
      result.forEach((row) => {
        row.__queryParentId = parentId;
        const key =
          snFieldValue(row, "sys_id") ||
          [
            snFieldValue(row, "parent_id"),
            snFieldValue(row, "variable_set"),
            snFieldValue(row, "row_index"),
            snFieldValue(row, "item_option_new"),
            snFieldValue(row, "value"),
          ].join(":");
        if (seen.has(key)) return;
        seen.add(key);
        rows.push(row);
      });
    } catch (e) {
      if (prefillReadAccess(e) === "refused") refused = true;
      else if (!failure) failure = e;
    }
  }

  return { rows, refused, failure, queryUsed: queries.join(" | ") };
}

function addMultiRowVariablesFromAnswerRows(target, rows, parentById) {
  if (!rows.length) return 0;

  const parentVariables = Array.from(target.values()).filter(isMultiRowVariableSet);
  const bySet = {};
  rows.forEach((row) => {
    const setId = snFieldValue(row, "variable_set") || "unknown";
    const queryParent = row.__queryParentId && parentById && parentById[row.__queryParentId];
    const groupKey = queryParent ? "parent:" + row.__queryParentId : "set:" + setId;
    if (!bySet[groupKey]) bySet[groupKey] = [];
    bySet[groupKey].push(row);
  });

  Object.keys(bySet).forEach((groupKey) => {
    const answerRows = bySet[groupKey];
    const first = answerRows[0] || {};
    const setId = snFieldValue(first, "variable_set") || "unknown";
    const queryParent = first.__queryParentId && parentById && parentById[first.__queryParentId];
    const setName =
      snFieldValue(first, "variable_set.internal_name") ||
      snFieldValue(first, "variable_set.name") ||
      setId;
    const setLabel =
      snFieldDisplay(first, "variable_set.title") ||
      snFieldDisplay(first, "variable_set.name") ||
      setName;
    const parent =
      queryParent ||
      parentVariables.find((variable) => variable.variableSet === setId || variable.questionId === setId) ||
      parentVariables.find((variable) => variable.name === setName);
    const name = (parent && parent.name) || setName;
    if (!name || name === "unknown") return;

    const rowsByIndex = {};
    const displayRowsByIndex = {};
    answerRows.forEach((row, answerIndex) => {
      const rowIndex = snFieldValue(row, "row_index") || String(answerIndex + 1);
      const columnName =
        snFieldValue(row, "item_option_new.name") ||
        snFieldValue(row, "item_option_new") ||
        "column_" + answerIndex;
      if (!columnName) return;
      if (!rowsByIndex[rowIndex]) rowsByIndex[rowIndex] = {};
      if (!displayRowsByIndex[rowIndex]) displayRowsByIndex[rowIndex] = {};
      rowsByIndex[rowIndex][columnName] = snFieldValue(row, "value");
      displayRowsByIndex[rowIndex][columnName] = snFieldDisplay(row, "value");
    });

    const orderedIndexes = Object.keys(rowsByIndex).sort((a, b) => Number(a) - Number(b));
    const valueRows = orderedIndexes.map((rowIndex) => rowsByIndex[rowIndex]);
    const displayRows = orderedIndexes.map((rowIndex) => displayRowsByIndex[rowIndex]);
    if (!valueRows.length) return;

    // Each column's question type and referenced tables, so a copy to another
    // instance can check a reference cell by its column. Nothing new is read:
    // these fields were already requested with the answers.
    const columnMeta = {};
    answerRows.forEach((row) => {
      const column = snFieldValue(row, "item_option_new.name") || snFieldValue(row, "item_option_new");
      if (!column || Object.prototype.hasOwnProperty.call(columnMeta, column)) return;
      columnMeta[column] = {
        type: snFieldValue(row, "item_option_new.type"),
        reference: snFieldValue(row, "item_option_new.reference"),
        lookupTable: snFieldValue(row, "item_option_new.lookup_table"),
        listTable: snFieldValue(row, "item_option_new.list_table"),
      };
    });

    target.set(name, {
      name,
      label: (parent && parent.label) || setLabel,
      type: (parent && parent.type) || "multi_row_variable_set",
      value: JSON.stringify(valueRows),
      displayValue: JSON.stringify(displayRows),
      order: parent && Number.isFinite(parent.order) ? parent.order : 0,
      orderKnown: Boolean(parent && parent.orderKnown),
      sourceSysId: parent && parent.sourceSysId,
      questionId: parent && parent.questionId,
      variableSet: setId,
      rowCount: valueRows.length,
      columns: Array.from(
        new Set(
          answerRows
            .map((row) => snFieldValue(row, "item_option_new.name") || snFieldValue(row, "item_option_new"))
            .filter(Boolean)
        )
      ),
      columnMeta,
      sourceIndex: parent && Number.isFinite(parent.sourceIndex) ? parent.sourceIndex : target.size,
    });
  });

  return Object.keys(bySet).length;
}

function currentCatalogItemDefinitionSysId() {
  try {
    const url = new URL(location.href);
    const sysId = url.searchParams.get("sys_id");
    if (isSysId(sysId)) return sysId;
  } catch (e) {}

  try {
    const el = document.querySelector(
      "[cat-item-sys-id],[data-item-sys-id],[data-sys-id]"
    );
    const sysId =
      (el &&
        (el.getAttribute("cat-item-sys-id") ||
          el.getAttribute("data-item-sys-id") ||
          el.getAttribute("data-sys-id"))) ||
      "";
    if (isSysId(sysId)) return sysId;
  } catch (e) {}
  return "";
}

async function applyVariableSetPlacementOrder(variables, catalogItemSysId, onProgress) {
  variables.forEach((variable) => {
    variable.variableSetOrder = 0;
    variable.variableSetOrderKnown = false;
    variable.effectiveOrder = variable.order;
    variable.effectiveOrderKnown = variable.orderKnown;
  });

  if (!isSysId(catalogItemSysId)) return;
  const setIds = Array.from(
    new Set(
      Array.from(variables.values())
        .map((variable) => String(variable.variableSet || "").trim())
        .filter(isSysId)
    )
  );
  if (!setIds.length) return;
  if (onProgress) onProgress("Resolving variable set placement order…");

  try {
    const rows = await snGetMany(
      "io_set_item",
      "sc_cat_item=" + catalogItemSysId + "^variable_setIN" + setIds.join(","),
      "variable_set,order",
      setIds.length,
      { displayAll: true, excludeRefLinks: true }
    );
    const placementBySet = {};
    rows.forEach((row) => {
      const setId = snFieldValue(row, "variable_set");
      const placement = parseVariableOrder(snFieldValue(row, "order"));
      if (isSysId(setId) && placement.known) {
        placementBySet[setId] = placement.value;
      }
    });

    variables.forEach((variable) => {
      const setId = String(variable.variableSet || "").trim();
      if (!Object.prototype.hasOwnProperty.call(placementBySet, setId)) return;
      variable.variableSetOrder = placementBySet[setId];
      variable.variableSetOrderKnown = true;
      variable.effectiveOrder = placementBySet[setId];
      variable.effectiveOrderKnown = true;
    });
  } catch (e) {
    /* Fall back to each child variable's own order if io_set_item is unavailable. */
  }
}

function sortVariablesForFill(variables) {
  return Array.from(variables.values()).sort((a, b) => {
    const aIsMrvs = isMultiRowVariableSet(a);
    const bIsMrvs = isMultiRowVariableSet(b);
    if (aIsMrvs !== bIsMrvs) return aIsMrvs ? 1 : -1;
    if (a.effectiveOrderKnown !== b.effectiveOrderKnown) {
      return a.effectiveOrderKnown ? -1 : 1;
    }
    const orderA = Number.isFinite(a.effectiveOrder) ? a.effectiveOrder : 0;
    const orderB = Number.isFinite(b.effectiveOrder) ? b.effectiveOrder : 0;
    if (orderA !== orderB) return orderA - orderB;
    if (
      a.variableSet &&
      b.variableSet &&
      a.variableSet === b.variableSet
    ) {
      if (a.orderKnown !== b.orderKnown) return a.orderKnown ? -1 : 1;
      const innerOrderA = Number.isFinite(a.order) ? a.order : 0;
      const innerOrderB = Number.isFinite(b.order) ? b.order : 0;
      if (innerOrderA !== innerOrderB) return innerOrderA - innerOrderB;
    }
    const indexA = Number.isFinite(a.sourceIndex) ? a.sourceIndex : 999999;
    const indexB = Number.isFinite(b.sourceIndex) ? b.sourceIndex : 999999;
    if (indexA !== indexB) return indexA - indexB;
    return String(a.name || "").localeCompare(String(b.name || ""));
  }).map((variable, index) => {
    variable.fillOrder = index + 1;
    return variable;
  });
}

/*
 * Reads the ticket's variables, unordered. The order to fill them in belongs
 * to the form being filled (orderVariablesForFill), which may be on another
 * instance from this read.
 */
async function fetchSourceVariables(source, onProgress, readOptions) {
  const variables = new Map();
  let skipped = 0;
  let hadReadError = false;
  let readRefused = false;
  let readFailure = null;
  const noteReadError = (error) => {
    if (prefillReadAccess(error) === "refused") readRefused = true;
    else if (!readFailure) readFailure = error;
  };

  let catalogRead = false;
  if (source.mode === "catalog" && source.requestItemId) {
    try {
      if (onProgress) onProgress("Reading catalog variables…");
      const catalog = await fetchCatalogVariables(source.requestItemId, readOptions);
      skipped += catalog.skipped;
      if (catalog.refused) readRefused = true;
      else catalogRead = true;
      catalog.variables.forEach((variable, name) => variables.set(name, variable));
    } catch (e) {
      hadReadError = true;
      noteReadError(e);
    }
  }

  try {
    if (onProgress) onProgress("Reading producer variables…");
    const producer = await fetchProducerVariables(source, readOptions);
    skipped += producer.skipped;
    // A request item's answers are the catalog read above. Measured on a
    // configured customer instance, question_answer held no rows for request
    // items at all, yet refuses itil, so once that read worked this one's
    // refusal or failure says nothing about the ticket.
    if (!catalogRead) {
      if (producer.refused) readRefused = true;
      if (producer.failure) noteReadError(producer.failure);
    }
    if (producer.queryUsed) source.producerAnswerQuery = producer.queryUsed;
    producer.variables.forEach((variable, name) => {
      if (!variables.has(name)) variables.set(name, variable);
    });
  } catch (e) {
    if (source.mode === "producer") {
      hadReadError = true;
      noteReadError(e);
    }
  }

  try {
    const parents = candidateMultiRowParents(source, variables);
    if (parents.ids.length) {
      if (onProgress) onProgress("Reading multi-row variable sets…");
      const mrvs = await fetchMultiRowAnswerRows(parents.ids, readOptions);
      if (mrvs.refused) readRefused = true;
      if (mrvs.failure) noteReadError(mrvs.failure);
      if (mrvs.queryUsed) source.multiRowAnswerQuery = mrvs.queryUsed;
      addMultiRowVariablesFromAnswerRows(variables, mrvs.rows, parents.parentById);
    }
  } catch (e) {}

  if (!variables.size && hadReadError) {
    if (readRefused) {
      throw prefillAccessError(
        "Couldn't read variables. Check access to catalog variable tables.",
        "refused"
      );
    }
    throw new Error("Couldn't read variables: " + prefillErrorText(readFailure) + ". Try again.");
  }

  await resolveAttachmentDisplayValues(variables, onProgress, readOptions);

  // readRefused: some variable table answered 403, so an empty result may be
  // what this account is allowed to see rather than the ticket. readFailure:
  // the first read that failed for any other reason, such as a timeout.
  return { variables: Array.from(variables.values()), skipped, readRefused, readFailure };
}

/*
 * Fill order for THIS page's form: variable-set placement from this page's
 * catalog item, then each variable's own order. It runs where the form is,
 * after the read, because a read made in another instance's tab would
 * otherwise take its placement from whatever page that tab shows.
 */
async function orderVariablesForFill(variables, onProgress) {
  await applyVariableSetPlacementOrder(
    variables,
    currentCatalogItemDefinitionSysId(),
    onProgress
  );
  return sortVariablesForFill(variables);
}

// What the debug copy reports about the last read. `origin` says which
// instance it was read from.
function rememberPrefillSource(value, origin, source, variables) {
  SNH.lastPrefillVariables = variables;
  SNH.lastPrefillSource = {
    input: value,
    origin,
    mode: source.mode,
    sysId: source.sysId,
    table: source.table,
    number: source.number,
    requestItemId: source.requestItemId,
    producerAnswerQuery: source.producerAnswerQuery,
    multiRowAnswerQuery: source.multiRowAnswerQuery,
  };
}

async function readPrefillSource(value, onProgress) {
  const source = await resolveVariableSource(value);
  const sourceResult = await fetchSourceVariables(source, onProgress);
  sourceResult.variables = await orderVariablesForFill(sourceResult.variables, onProgress);
  rememberPrefillSource(value, location.origin, source, sourceResult.variables);
  return { source, sourceResult };
}

/*
 * Values that don't travel between instances, for a read from another one.
 *
 * The fill trusts sys_ids: a reference is set with g_form.setValue(key, id),
 * which takes any id and counts as filled, so a record missing here would be
 * submitted as a reference to nothing. Every sys_id-valued answer is therefore
 * looked up here first, as this tab's session -- impersonated or not -- and is
 * filled only when its record comes back. A clone shares sys_ids, so a record
 * found is the same logical record. One not found is left empty and named:
 * an ACL hides a row rather than refusing it, and the form would refuse it the
 * same way. A table that can't be read, or a reference with no table, is
 * left empty too, as "couldn't check": an unchecked id is exactly how a
 * dangling reference gets submitted.
 *
 * A text variable that happens to hold a sys_id is copied as it is: its type
 * says nothing, and guessing from the value would damage real text.
 */
const PREFILL_CHECK_CHUNK = 100; // About 400 ids in one GET answered 414.
const PREFILL_NOTE_NAMES = 5;
const PREFILL_TABLE_NAME = /^[a-z][a-z0-9_]*$/i;

function prefillReferenceKind(type) {
  const normalized = normalizeVariableType(type);
  if (normalized === "8" || normalized === "reference") return "reference";
  if (normalized === "21" || normalized === "list_collector" || normalized === "glide_list") return "list";
  if (
    normalized === "18" ||
    normalized === "22" ||
    normalized === "lookup_select_box" ||
    normalized === "lookup_multiple_choice"
  ) {
    return "lookup";
  }
  if (isAttachmentVariableType(normalized)) return "attachment";
  return "";
}

// A multi-row column's referenced table, which columnMeta keeps apart by kind.
function prefillColumnTable(meta, kind) {
  if (kind === "reference") return meta.reference;
  if (kind === "list") return meta.listTable;
  if (kind === "lookup") return meta.lookupTable;
  return "";
}

function parsePrefillRows(text) {
  try {
    const rows = JSON.parse(String(text || ""));
    return Array.isArray(rows) ? rows : null;
  } catch (e) {
    return null;
  }
}

// Every sys_id a cell names, with the table it must be found in. A lookup
// holds free text or a sys_id; only the latter is checked.
function prefillCellIds(kind, cell) {
  const value = String(cell == null ? "" : cell).trim();
  if (kind === "reference" || kind === "lookup") return isSysId(value) ? [value.toLowerCase()] : [];
  if (kind === "list") return splitSysIdList(value).map((id) => id.toLowerCase());
  return [];
}

// Every non-empty cell of a multi-row set whose column holds a reference, a
// list, a lookup or an attachment, by the column's own type.
function forEachMultiRowCell(rows, columnMeta, visit) {
  const meta = columnMeta || {};
  (rows || []).forEach((row, index) => {
    if (!row || typeof row !== "object") return;
    Object.keys(row).forEach((column) => {
      if (!Object.prototype.hasOwnProperty.call(meta, column)) return;
      const columnInfo = meta[column] || {};
      const kind = prefillReferenceKind(columnInfo.type);
      if (!kind || String(row[column] == null ? "" : row[column]).trim() === "") return;
      visit(row, index, column, kind, prefillColumnTable(columnInfo, kind) || "");
    });
  });
}

async function checkPrefillRecordsHere(idsByTable) {
  const found = new Map();
  for (const [table, ids] of idsByTable) {
    if (!PREFILL_TABLE_NAME.test(table)) continue;
    const list = Array.from(ids);
    const hits = new Set();
    try {
      for (let start = 0; start < list.length; start += PREFILL_CHECK_CHUNK) {
        const chunk = list.slice(start, start + PREFILL_CHECK_CHUNK);
        // This instance's frames only: a frame embedded from another
        // instance would answer "found" for a record that isn't here.
        const rows = await snGetMany(table, "sys_idIN" + chunk.join(","), "sys_id", chunk.length, {
          expectedOrigin: location.origin,
        });
        rows.forEach((row) => {
          const id = snFieldValue(row, "sys_id").toLowerCase();
          if (chunk.indexOf(id) >= 0) hits.add(id);
        });
      }
      found.set(table, hits);
    } catch (e) {
      /* A 403 or a timeout: every id in this table stays unchecked. */
    }
  }
  // "found", "missing", or "unchecked" when the table couldn't be read.
  return (table, id) => {
    const hits = found.get(String(table || "").trim());
    if (!hits) return "unchecked";
    return hits.has(id) ? "found" : "missing";
  };
}

function prefillNameList(names) {
  const shown = names.slice(0, PREFILL_NOTE_NAMES).join(", ");
  const more = names.length - PREFILL_NOTE_NAMES;
  return shown + (more > 0 ? " (+" + more + " more)" : "");
}

function prefillCellCount(count) {
  return count + (count === 1 ? " cell" : " cells");
}

/*
 * Returns { variables, withheld, notes }: what may be filled, how many
 * variables were held back whole, and one line per kind of thing held back,
 * naming variables by label only -- never a value or a sys_id, so a palette
 * screenshot pasted into a ticket carries no record data.
 */
async function prepareCrossInstanceVariables(variables, onProgress) {
  const idsByTable = new Map();
  const want = (table, ids) => {
    const key = String(table || "").trim();
    if (!ids.length) return;
    if (!idsByTable.has(key)) idsByTable.set(key, new Set());
    ids.forEach((id) => idsByTable.get(key).add(id));
  };
  variables.forEach((variable) => {
    if (isMultiRowVariableSet(variable)) {
      forEachMultiRowCell(
        parsePrefillRows(variable.value),
        variable.columnMeta,
        (row, index, column, kind, table) => want(table, prefillCellIds(kind, row[column]))
      );
      return;
    }
    const kind = prefillReferenceKind(variable.type);
    if (kind && kind !== "attachment") want(variable.referenceTable, prefillCellIds(kind, variable.value));
  });

  let verdict = () => "unchecked";
  if (idsByTable.size) {
    if (onProgress) onProgress("Checking referenced records on this instance…");
    verdict = await checkPrefillRecordsHere(idsByTable);
  }

  const kept = [];
  const missing = [];
  const unchecked = [];
  const attachments = [];
  const partialLists = [];
  const cellNotes = [];
  variables.forEach((variable) => {
    const name = variable.label || variable.name;
    if (isMultiRowVariableSet(variable)) {
      const rows = parsePrefillRows(variable.value);
      const displayRows = parsePrefillRows(variable.displayValue);
      let missingCells = 0;
      let uncheckedCells = 0;
      let attachmentCells = 0;
      const clearCell = (row, index, column) => {
        row[column] = "";
        if (displayRows && displayRows[index] && typeof displayRows[index] === "object") {
          displayRows[index][column] = "";
        }
      };
      forEachMultiRowCell(rows, variable.columnMeta, (row, index, column, kind, table) => {
        /* A multi-row set can hold attachment questions (measured: a bank
         * account set with two of them), and attachments are never copied. A
         * list cell with any id missing is cleared whole, so that "left
         * empty" stays true of every cell it counts. */
        if (kind === "attachment") {
          attachmentCells += 1;
          clearCell(row, index, column);
          return;
        }
        const outcomes = prefillCellIds(kind, row[column]).map((id) => verdict(table, id));
        if (outcomes.every((outcome) => outcome === "found")) return;
        if (outcomes.indexOf("unchecked") >= 0) uncheckedCells += 1;
        else missingCells += 1;
        clearCell(row, index, column);
      });
      if (!missingCells && !uncheckedCells && !attachmentCells) {
        kept.push(variable);
        return;
      }
      kept.push(Object.assign({}, variable, {
        value: JSON.stringify(rows),
        displayValue: displayRows ? JSON.stringify(displayRows) : variable.displayValue,
      }));
      if (missingCells) {
        cellNotes.push(
          name + ": " + prefillCellCount(missingCells) + " left empty, because " +
            (missingCells === 1 ? "its record isn't" : "their records aren't") + " on this instance."
        );
      }
      if (uncheckedCells) {
        cellNotes.push(
          name + ": " + prefillCellCount(uncheckedCells) + " left empty, because GlideLens couldn't check " +
            (uncheckedCells === 1 ? "its record" : "their records") + " here."
        );
      }
      if (attachmentCells) {
        cellNotes.push(
          name + ": " + attachmentCells + (attachmentCells === 1 ? " attachment" : " attachments") +
            " left empty, because attachments aren't copied between instances."
        );
      }
      return;
    }

    const kind = prefillReferenceKind(variable.type);
    if (kind === "attachment") {
      attachments.push(name);
      return;
    }
    if (kind === "list") {
      const items = splitMaybeSysIdList(variable.value);
      const outcomes = items.map((item) =>
        isSysId(item) ? verdict(variable.referenceTable, item.toLowerCase()) : "found"
      );
      if (outcomes.indexOf("unchecked") >= 0) {
        unchecked.push(name);
        return;
      }
      const keptItems = items.filter((item, index) => outcomes[index] === "found");
      if (!keptItems.length) {
        missing.push(name);
        return;
      }
      if (keptItems.length === items.length) {
        kept.push(variable);
        return;
      }
      // The fill pairs list items with display items by position, so both
      // carry the kept ids: a stored list's display value is the ids anyway.
      const value = keptItems.join(",");
      kept.push(Object.assign({}, variable, { value, displayValue: value }));
      partialLists.push(
        name + ": kept " + keptItems.length + " of " + items.length + "; the rest aren't on this instance."
      );
      return;
    }
    const ids = kind ? prefillCellIds(kind, variable.value) : [];
    if (ids.length) {
      const outcome = verdict(variable.referenceTable, ids[0]);
      if (outcome === "found") kept.push(variable);
      else (outcome === "missing" ? missing : unchecked).push(name);
      return;
    }
    kept.push(variable);
  });

  const notes = [];
  if (missing.length) {
    notes.push(
      "Held back, because the record isn't on this instance or this account can't see it: " +
        prefillNameList(missing) + "."
    );
  }
  if (unchecked.length) {
    notes.push(
      "Held back, because GlideLens couldn't check the record here: " + prefillNameList(unchecked) + "."
    );
  }
  partialLists.forEach((note) => notes.push(note));
  if (attachments.length) {
    notes.push("Attachments aren't copied between instances: " + prefillNameList(attachments) + ".");
  }
  cellNotes.forEach((note) => notes.push(note));
  return {
    variables: kept,
    withheld: missing.length + unchecked.length + attachments.length,
    notes,
  };
}

function prefillTicketLabel(value) {
  return normalizeSourceInput(value).value || String(value || "").trim();
}

function noCopyableVariablesMessage(skipped) {
  return "No copyable variables found" + (skipped ? " (" + skipped + " unsupported)" : "") + ".";
}

// Why a read that finished found nothing to copy.
function emptyPrefillReadMessage(sourceResult, ticket) {
  if (sourceResult.readRefused) return "This account can't read " + ticket + "'s variables.";
  if (sourceResult.readFailure) {
    return "Couldn't read " + ticket + "'s variables: " +
      prefillErrorText(sourceResult.readFailure) + ". Try again.";
  }
  return noCopyableVariablesMessage(sourceResult.skipped);
}

function prefillErrorText(error) {
  return String(error && error.message ? error.message : error);
}

/*
 * The step a run is on. Every progress message carries it, including the
 * fill's own messages relayed from the page, so a slow step still says where
 * the run has got to.
 */
let prefillStep = "";

/*
 * One run at a time. The palette keeps its input open, so Enter can arrive
 * mid-run, and a second run started during a session switch would read and
 * fill as your own account.
 */
let prefillRunning = false;

function refusePrefillWhileRunning() {
  if (!prefillRunning) return false;
  showPrefillProgress("Prefill is already running. Wait for it to finish.", { aside: true });
  return true;
}

/*
 * The four steps of a run that switches the session, while one is on screen,
 * and null otherwise. They stay listed and tick off, so where a failure left
 * the session is shown by where the list stopped as well as said. Each step
 * is { state: "pending" | "current" | "done" | "failed", text, message,
 * words }, where words holds what the step says pending, done and failed.
 * Display only: the switch itself never reads this.
 */
let prefillSwitchSteps = null;

function beginPrefillSwitchSteps(ticket, target) {
  prefillSwitchSteps = [
    {
      pending: "Switch back to your own account",
      done: "Switched back to your own account",
      failed: "Switching back to your own account did not finish",
    },
    {
      pending: "Read " + ticket + " as you",
      done: "Read " + ticket + " as you",
      failed: "Reading " + ticket + " as you did not finish",
      empty: "Read " + ticket + " as you: nothing to fill",
    },
    {
      pending: "Impersonate " + target + " again",
      done: "Impersonating " + target + " again",
      failed: "Impersonating " + target + " again did not finish",
    },
    {
      pending: "Fill this form as " + target,
      done: "Filled this form as " + target,
      failed: "Filling this form as " + target + " did not finish",
    },
  ].map((words) => ({ state: "pending", text: words.pending, message: "", words }));
}

// Step n (1-4) becomes current; its text is then each progress message. With
// no message, the step's first progress comes from the work it starts.
function startPrefillSwitchStep(n, message) {
  prefillStep = "Step " + n + " of 4";
  const step = prefillSwitchSteps && prefillSwitchSteps[n - 1];
  if (step) step.state = "current";
  if (message) showPrefillProgress(message);
}

function settlePrefillSwitchStep(n, state, text, message) {
  const step = prefillSwitchSteps && prefillSwitchSteps[n - 1];
  if (!step) return;
  step.state = state;
  step.text = text || step.words[state] || step.text;
  step.message = message || "";
}

// What showToast draws: plain copies, so a later change cannot reach a list
// already handed over.
function prefillSwitchStepsShown() {
  return prefillSwitchSteps
    ? prefillSwitchSteps.map(({ state, text, message }) => ({ state, text, message }))
    : null;
}

/*
 * options.aside: a word about the run that is not the step's own progress,
 * shown under the list rather than in place of the current step.
 */
function showPrefillProgress(message, options) {
  // A fill the worker stopped waiting for can still be typing into the page,
  // and its late progress must not replace the message that ended the run.
  if (!prefillRunning) return;
  const said = (prefillStep ? prefillStep + " · " : "") + message;
  if (!prefillSwitchSteps) {
    showToast(said, false, 0, { busy: true });
    return;
  }
  const aside = Boolean(options && options.aside);
  const current = prefillSwitchSteps.find((step) => step.state === "current");
  if (current && !aside) current.text = message;
  showToast(said, false, 0, {
    busy: true,
    steps: prefillSwitchStepsShown(),
    lines: aside ? [prefillNote(message)] : null,
  });
}

/*
 * A run's last word. It stays until the palette is closed or used again, so
 * the person can tell the run is over and it is safe to close.
 *
 * A finished run's lines are drawn by kind: the headline keeps the success
 * colour and its tick, a fact is a label and its value, a note is plain text,
 * and the close hint is muted, so "Held back" never reads as a success. A
 * line is a string, or one of prefillHead/prefillFact/prefillNote/
 * prefillBack/prefillHint. An error is one colour throughout, as ever.
 *
 * After a session switch the four steps stay on screen above the report. A
 * failure is put under the step it stopped on -- the one still running, or
 * the one that already holds it -- and the line saying the session is back
 * is left to the list, whose ticks say the same. The message text still
 * carries every line, for the status region and for the tests.
 */
function finishPrefill(lines, isErr) {
  prefillStep = "";
  const shown = lines
    .filter(Boolean)
    .map((line) => (typeof line === "string" ? { text: line, kind: "" } : line))
    .filter((line) => line.text);
  const said = shown
    .map((line) => (line.kind === "fact" ? line.label + ": " + line.text : line.text))
    .join("\n");
  if (!prefillSwitchSteps) {
    showToast(said, Boolean(isErr), 0, isErr ? { sticky: true } : { done: true, lines: shown });
    return;
  }

  let visible = shown.filter((line) => line.kind !== "back");
  const current = prefillSwitchSteps.find((step) => step.state === "current");
  if (isErr) {
    const placed = prefillSwitchSteps.map((step) => step.message).filter(Boolean);
    visible = visible.filter((line) => !placed.includes(line.text));
    if (current) {
      settlePrefillSwitchStep(prefillSwitchSteps.indexOf(current) + 1, "failed", "",
        visible.length ? visible[0].text : "");
      visible = visible.slice(1);
    }
  } else if (current) {
    settlePrefillSwitchStep(prefillSwitchSteps.indexOf(current) + 1, "done");
  }
  const steps = prefillSwitchStepsShown();
  prefillSwitchSteps = null;
  showToast(said, Boolean(isErr), 0, Object.assign(
    isErr ? { sticky: true } : { done: true },
    { steps, lines: visible.length ? visible : null }
  ));
}

function prefillHead(text) {
  return text ? { text, kind: "head" } : null;
}

function prefillFact(label, value) {
  return value ? { label, text: String(value), kind: "fact" } : null;
}

function prefillNote(text) {
  return text ? { text, kind: "note" } : null;
}

// Says the session is back as the impersonated account: shown only when no
// step list says it already.
function prefillBack(text) {
  return text ? { text, kind: "back" } : null;
}

function prefillHint(text) {
  return text ? { text, kind: "hint" } : null;
}

const PREFILL_CLOSE_HINT = "You can close this (Esc) and review the form.";
const PREFILL_OTHER_INSTANCE_HINT = "Is it on another instance? Choose it under Read from.";

/*
 * `picker` is the Read from control, or null where there is none:
 * { chosenOrigin(), show(origin), othersOpen() }.
 */
async function prefillPortalVariablesFromTicket(input, picker) {
  if (refusePrefillWhileRunning()) return;
  const value = String(input || "").trim();
  clearPaletteConfirmation();
  prefillStep = "";
  if (!value) {
    showToast("Enter a ticket number or sys_id", true);
    return;
  }

  const where = parsePrefillSource(value, picker ? picker.chosenOrigin() : "");
  // The screen never contradicts the run: a link moves Read from to its own
  // instance, whatever was chosen there.
  if (picker && where.origin) picker.show(where.origin);
  if (where.error) {
    finishPrefill([where.error], true);
    return;
  }
  if (where.remote) {
    await prefillFromOtherInstance(value, where);
    return;
  }

  prefillRunning = true;
  try {
    showPrefillProgress("Reading variables…");
    let read = null;
    let readError = null;
    try {
      read = await readPrefillSource(value, showPrefillProgress);
    } catch (error) {
      readError = error;
    }
    if (read && read.sourceResult.variables.length) {
      // Part of the ticket was refused. While impersonating, the switch reads
      // all of it, which beats filling a part: measured, an itil requester
      // was refused every answer but the two multi-row sets, and got "Done.
      // Filled 2 of 2". Otherwise fill what was read, with a note.
      if (read.sourceResult.readRefused && (await offerPrefillSessionSwitch(value, "partial"))) return;
      await fillPrefillForm(read, {});
      return;
    }

    // Nothing to copy. Only an answer about access is offered the switch: not
    // a mistake in what was typed, a timeout or a server error, and not a read
    // that was allowed and empty.
    const access = readError
      ? prefillReadAccess(readError)
      : read.sourceResult.readRefused ? "refused" : "";
    if (access && (await offerPrefillSessionSwitch(value, access))) return;
    if (readError) throw readError;
    finishPrefill([emptyPrefillReadMessage(read.sourceResult, prefillTicketLabel(value))], true);
  } catch (error) {
    // Never a fallback to another instance, only a pointer to the choice.
    const elsewhere = error && error.notFound && picker && picker.othersOpen();
    finishPrefill([prefillErrorText(error), elsewhere ? PREFILL_OTHER_INSTANCE_HINT : ""], true);
  } finally {
    prefillRunning = false;
  }
}

/*
 * Reads the ticket through a tab open on another instance (the worker's
 * PREFILL_REMOTE_READ), checks what it read against this instance, and fills.
 * The session switch is never offered here: the read runs on the other tab's
 * own session, and switching a session the person isn't looking at is not
 * GlideLens's to do.
 */
const PREFILL_REMOTE_REPLY_CEILING_MS = 240000;

function prefillCapitalise(text) {
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : text;
}

function remotePrefillAccessLine(reply) {
  return reply && reply.sourceImpersonating
    ? "You're impersonating someone there: stop that in its tab, then try again."
    : "";
}

// Why a read from another instance came back with nothing to fill.
function remotePrefillProblem(reply, origin, ticket) {
  const instance = prefillInstanceLabel(origin);
  const code = reply && reply.code;
  const join = (first, second) => (second ? first + " " + second : first);
  if (code === "not-open") {
    let host = origin;
    try {
      host = new URL(origin).hostname;
    } catch (e) {}
    return host + " isn't open in this browser. Open it in a tab, sign in, then try again.";
  }
  if (code === "asleep") return "Your " + instance + " tab is asleep. Click it once, then try again.";
  if (code === "no-receiver") {
    return "GlideLens isn't running in your " + instance + " tab yet. Reload that tab, then try again.";
  }
  if (code === "signed-out") return "You're not signed in to " + instance + ". Sign in there, then try again.";
  if (code === "switching") {
    return "Prefill is switching your session on " + instance + " in another tab. Wait for it to finish.";
  }
  if (code === "hidden") {
    return join(
      prefillCapitalise(ticket) + " wasn't found on " + instance + ", or your session there can't see it.",
      remotePrefillAccessLine(reply)
    );
  }
  if (code === "refused") {
    return join(
      "Your session on " + instance + " can't read " + ticket + "'s variables.",
      remotePrefillAccessLine(reply)
    );
  }
  if (code === "ambiguous") {
    return "Two records have number " + ticket + " on " + instance + ". Paste the ticket's link instead.";
  }
  if (code === "timeout") return "Reading from " + instance + " timed out. Try again.";
  if (code === "source-changed") {
    return "Your " + instance + " tab changed while GlideLens was reading it. Try again.";
  }
  if (code === "busy") return "Prefill is already running. Wait for it to finish.";
  if (code === "read-error" && reply.message) return reply.message;
  return "GlideLens couldn't read " + ticket + " from " + instance + ". Try again.";
}

async function prefillFromOtherInstance(value, where) {
  const instance = prefillInstanceLabel(where.origin);
  let ticket = where.label;
  prefillRunning = true;
  try {
    showPrefillProgress("Reading " + ticket + " from " + instance + "…");
    // The other tab's own progress arrives under this, relayed by the worker.
    prefillStep = "From " + instance;
    /* The worker bounds the read itself. This only catches a reply that
     * never arrives, if the worker is torn down mid-read. */
    let backstop = null;
    const reply = await Promise.race([
      chrome.runtime.sendMessage({ type: "PREFILL_REMOTE_READ", origin: where.origin, input: where.input }),
      new Promise((resolve) => {
        backstop = setTimeout(() => resolve({ ok: false, code: "timeout" }), PREFILL_REMOTE_REPLY_CEILING_MS);
      }),
    ]).finally(() => clearTimeout(backstop));
    prefillStep = "";
    if (!reply || reply.ok !== true || !Array.isArray(reply.variables)) {
      finishPrefill([remotePrefillProblem(reply, where.origin, ticket)], true);
      return;
    }
    const source = reply.source || {};
    if (source.number) ticket = source.number;
    const read = {
      source,
      sourceResult: {
        variables: reply.variables,
        skipped: reply.skipped || 0,
        readRefused: Boolean(reply.readRefused),
        readFailure: reply.readFailure || null,
      },
    };
    if (!reply.variables.length) {
      const problem = read.sourceResult.readRefused
        ? remotePrefillProblem(Object.assign({}, reply, { code: "refused" }), where.origin, ticket)
        : read.sourceResult.readFailure
          ? "Couldn't read " + ticket + "'s variables on " + instance + ": " +
            prefillErrorText(read.sourceResult.readFailure) + ". Try again."
          : noCopyableVariablesMessage(read.sourceResult.skipped);
      finishPrefill([problem], true);
      return;
    }

    const prepared = await prepareCrossInstanceVariables(reply.variables, showPrefillProgress);
    const variables = await orderVariablesForFill(prepared.variables, showPrefillProgress);
    rememberPrefillSource(value, where.origin, source, variables);
    if (!variables.length) {
      finishPrefill(
        ["Nothing from " + ticket + " can be filled on this instance."].concat(prepared.notes),
        true
      );
      return;
    }
    read.sourceResult.variables = variables;
    await fillPrefillForm(read, {
      from: ticket + " on " + instance,
      totalRead: reply.variables.length,
      withheld: prepared.withheld,
      withheldNotes: prepared.notes,
      notes: read.sourceResult.readRefused
        ? [remotePrefillAccessLine(reply)].concat(prepared.notes)
        : prepared.notes,
      /* Measured: a sandbox session impersonating a requester read only the
       * multi-row sets, under names the form doesn't use, and the run said
       * just "No matching variables on this form". */
      partialRefusal: [
        "Your session on " + instance + " can't read all of " + ticket +
          "'s variables, and what it read isn't on this form.",
        remotePrefillAccessLine(reply),
      ].filter(Boolean).join(" "),
    });
  } catch (error) {
    finishPrefill([prefillErrorText(error)], true);
  } finally {
    prefillStep = "";
    prefillRunning = false;
  }
}

/*
 * An impersonated requester is usually refused every catalog-variable table,
 * so the read has to be made as the real account. Prefill can do that by
 * ending the impersonation, reading, and impersonating the same account again
 * -- but that changes the session and writes to the instance's audit log, so
 * it is only ever offered, and runs only from an explicit click.
 *
 * access is prefillReadAccess's answer: "refused" when a read was refused,
 * "hidden" when the ticket did not come back, which may mean it does not exist,
 * or "partial" when some variables were read and others refused.
 *
 * Returns true when the person has been told something: the offer, or why
 * there can be none. False when the session is not impersonating, and for a
 * partial read with no way home, which then fills what it could.
 */
async function offerPrefillSessionSwitch(value, access) {
  let state = null;
  try {
    state = await chrome.runtime.sendMessage({ type: "SN_IMPERSONATE_STATE" });
  } catch (e) {}
  if (!state || !state.ok || state.isImpersonating !== true) return false;

  const ticket = prefillTicketLabel(value);
  const target = state.currentUserName || "";
  const cannot = (who) =>
    access === "hidden"
      ? who + " can't see " + ticket + ", which may be hidden from them or may not exist"
      : access === "partial"
        ? who + " can't read all of " + ticket + "'s variables"
        : who + " can't read " + ticket + "'s variables";
  if (!target || !state.hasStopTarget) {
    if (access === "partial") return false;
    finishPrefill(
      [
        cannot(target || "The account you are impersonating") +
          ", and GlideLens doesn't know which account to return you to.",
        "Stop impersonating from the ServiceNow user menu to prefill from it.",
      ],
      true
    );
    return true;
  }
  // The reason is the heading, the consequence comes next in the amber that
  // says "this changes your session", and the steps follow their lead-in.
  return showPaletteConfirmation({
    title: cannot(target) + ".",
    note:
      "ServiceNow records both switches in its audit log, and other tabs on this " +
      "instance act as you for a moment.",
    lead: "To prefill, GlideLens will:",
    steps: [
      "switch your session back to your own account",
      "read " + ticket,
      "impersonate " + target + " again",
      "fill this form as " + target,
    ],
    confirmLabel: "Switch, read and fill",
    onConfirm: () => prefillWithSessionSwitch(value, ticket, target),
    onCancel: () => showToast("Nothing was switched.", false, 4000),
  });
}

// A switch that went wrong leaves the session somewhere the person did not
// choose, so its message must be seen even if the palette was closed meanwhile.
function showSwitchFailure(text) {
  if (!paletteToast) openPalette();
  finishPrefill([text], true);
}

async function sendPrefillSwitch(message) {
  try {
    const resp = await chrome.runtime.sendMessage(message);
    if (resp && resp.ok === true) return { ok: true };
    if (resp && typeof resp.message === "string" && resp.message) {
      return { ok: false, message: resp.message };
    }
  } catch (e) {}
  return {
    ok: false,
    message:
      "GlideLens could not confirm who you are now. Check the ServiceNow user menu. " +
      "Nothing was filled.",
  };
}

/*
 * How the read as you went, on its step: ticked with what it found, or marked
 * with why there is nothing to fill. Display only, and it can never throw,
 * because it runs on the way to switching back.
 */
function settlePrefillReadStep(read, readError, ticket) {
  try {
    if (readError) {
      settlePrefillSwitchStep(2, "failed", "", prefillErrorText(readError));
      return;
    }
    const count = read.sourceResult.variables.length;
    if (!count) {
      const step = prefillSwitchSteps && prefillSwitchSteps[1];
      settlePrefillSwitchStep(2, "failed", step && step.words.empty,
        emptyPrefillReadMessage(read.sourceResult, ticket));
      return;
    }
    settlePrefillSwitchStep(2, "done",
      "Read " + ticket + " as you: " + count + (count === 1 ? " variable" : " variables"));
  } catch (e) {}
}

// Runs only from the confirmation's button. The fill happens after the second
// switch, so the form's own scripts run as the impersonated account.
async function prefillWithSessionSwitch(value, ticket, target) {
  if (refusePrefillWhileRunning()) return;
  prefillRunning = true;
  beginPrefillSwitchSteps(ticket, target);
  try {
    startPrefillSwitchStep(1, "Switching back to your own account…");
    const begin = await sendPrefillSwitch({ type: "PREFILL_SWAP_BEGIN", expectedTarget: target });
    if (!begin.ok) {
      showSwitchFailure(begin.message);
      return;
    }
    settlePrefillSwitchStep(1, "done");

    let read = null;
    let readError = null;
    let end = null;
    try {
      startPrefillSwitchStep(2, "Reading " + ticket + " as you…");
      read = await readPrefillSource(value, showPrefillProgress);
    } catch (error) {
      readError = error;
    } finally {
      // Always switch back once the first switch has succeeded, whatever the
      // read did. sendPrefillSwitch never throws, and nothing before it here can.
      settlePrefillReadStep(read, readError, ticket);
      try {
        startPrefillSwitchStep(3, "Impersonating " + target + " again…");
      } catch (e) {}
      end = await sendPrefillSwitch({ type: "PREFILL_SWAP_END" });
    }
    if (!end.ok) {
      showSwitchFailure(end.message);
      return;
    }
    settlePrefillSwitchStep(3, "done");

    const back = prefillBack("Read " + ticket + " as you; you're impersonating " + target + " again.");
    if (readError) {
      finishPrefill([prefillErrorText(readError), back], true);
      return;
    }
    if (!read.sourceResult.variables.length) {
      finishPrefill([emptyPrefillReadMessage(read.sourceResult, ticket), back], true);
      return;
    }
    startPrefillSwitchStep(4);
    await fillPrefillForm(read, { filledAs: target, back });
  } catch (error) {
    showSwitchFailure(prefillErrorText(error));
  } finally {
    prefillRunning = false;
    prefillSwitchSteps = null;
  }
}

/*
 * Fills the form from a read that found variables, then reports.
 * context.filledAs names the impersonated account the form is filled as, and
 * context.back says how the session got back to it. From another instance:
 * context.from names the source ("<ticket> on <instance>"), totalRead is how
 * many variables were read, withheld how many of those were held back,
 * withheldNotes say what was held back and why, notes are every note for the
 * Done message, and partialRefusal is what to say instead of "No matching
 * variables" when a part-refused read matched nothing.
 */
async function fillPrefillForm(read, context) {
  const ctx = context || {};
  const variables = read.sourceResult.variables;
  const sourceSkipped = read.sourceResult.skipped || 0;
  try {
    showPrefillProgress(
      "Found " + variables.length + " variables. Filling " +
        (ctx.filledAs ? "the form as " + ctx.filledAs : "the portal form") + "…"
    );
    await new Promise((resolve) => setTimeout(resolve, 75));
    /*
     * The worker bounds the fill by inactivity, but nothing bounds this await
     * if the worker itself is torn down mid-operation and the reply never
     * arrives. A backstop well above any honest fill turns that into an error
     * rather than a palette that never comes back.
     */
    const resp = await Promise.race([
      chrome.runtime.sendMessage({ type: "FILL_PORTAL_VARIABLES", variables }),
      new Promise((resolve) =>
        setTimeout(
          () =>
            resolve({
              ok: false,
              error:
                "Prefill did not report back. It may still be running — " +
                "reload the form before trying again.",
            }),
          PREFILL_REPLY_CEILING_MS
        )
      ),
    ]);
    SNH.lastPrefillResult = resp || null;

    if (!resp || !resp.ok) {
      throw new Error((resp && resp.error) || "Couldn't fill portal variables.");
    }
    if (!resp.foundForm) {
      finishPrefill(["Open a catalog order form first.", ctx.back], true);
      return;
    }

    const fillSkipped = resp.skipped || 0;
    const already = resp.alreadySet || 0;
    const unmatched = resp.unmatched || 0;
    if (!resp.filled && unmatched === variables.length) {
      // Part of the ticket was refused and none of the rest is on this form:
      // the refusal is the likelier reason, so it is what the person is told.
      // What was held back before the fill is said either way: otherwise "1 not
      // found" would hide that others were never sent.
      if (read.sourceResult.readRefused && ctx.partialRefusal) {
        finishPrefill([ctx.partialRefusal, ctx.back].concat(ctx.withheldNotes || []), true);
        return;
      }
      finishPrefill(
        ["No matching variables on this form (" + unmatched + " not found).", ctx.back]
          .concat(ctx.withheldNotes || []),
        true
      );
      return;
    }
    // The denominator is what was read. Variables held back never reach the
    // fill, and counting only what was sent would quietly shrink it.
    const total = Number.isFinite(ctx.totalRead) ? ctx.totalRead : variables.length;
    const headline =
      "Filled " + (resp.filled || 0) + " of " + total + (total === 1 ? " variable" : " variables");
    /*
     * Where it came from and what was left, as labelled facts, each reason
     * said once and a zero left out. "Can't be copied" is a type Prefill
     * never copies, known before the fill; the page's own skips are fills
     * that failed after every retry, so they are not called a type.
     * "Held back" is a count only: the notes below name each one and why.
     */
    const facts = [
      prefillFact("Read from", ctx.from),
      prefillFact("Filled as", ctx.filledAs),
      already ? prefillFact("Already set", already + (already === 1 ? ", left as it was" : ", left as they were")) : null,
      unmatched ? prefillFact("Not on this form", unmatched) : null,
      sourceSkipped
        ? prefillFact("Can't be copied", sourceSkipped +
          (sourceSkipped === 1 ? ", a type Prefill doesn't copy" : ", of types Prefill doesn't copy"))
        : null,
      fillSkipped ? prefillFact("Couldn't be filled", fillSkipped) : null,
      ctx.withheld ? prefillFact("Held back", ctx.withheld) : null,
    ];
    // Some tables answered and others did not: what was read is filled, but
    // the form may lack values the ticket has.
    const partial =
      read.sourceResult.readRefused || read.sourceResult.readFailure
        ? "Some of the ticket's variables couldn't be read, so check the form for gaps."
        : "";
    finishPrefill(
      [prefillHead(headline)]
        .concat(facts)
        .concat([prefillNote(partial), ctx.back])
        .concat((ctx.notes || []).map(prefillNote))
        .concat(prefillHint(PREFILL_CLOSE_HINT)),
      false
    );
  } catch (error) {
    finishPrefill([prefillErrorText(error), ctx.back], true);
  }
}

/*
 * The source tab's half of a read from another instance. The worker asks this
 * tab's top frame, because only a page of this instance holds its token; the
 * read is the one Prefill makes at home, on this tab's session.
 *
 * It calls the readers directly rather than readPrefillSource, and touches no
 * Prefill state, palette or toast here, so a Prefill the person is running in
 * this tab is unaffected. Every read must stay on this instance and must carry
 * a token: a token-less request raises the browser's own sign-in dialog.
 */
const PREFILL_EXPORT_PROGRESS_MS = 250;

// An Error does not survive messaging; these four fields drive every message.
function serialisePrefillError(error) {
  if (!error) return null;
  const out = { message: prefillErrorText(error) };
  if (error.access) out.access = String(error.access);
  if (typeof error.status === "number") out.status = error.status;
  if (error.code) out.code = String(error.code);
  return out;
}

async function exportPrefillSource(msg) {
  const requestId = typeof msg.requestId === "string" ? msg.requestId : "";
  const input = typeof msg.input === "string" ? msg.input : "";
  let lastSentAt = 0;
  let pendingText = "";
  let timer = null;
  const send = () => {
    const payload = { type: "REMOTE_READ_PROGRESS", requestId };
    if (pendingText) payload.message = pendingText;
    pendingText = "";
    lastSentAt = Date.now();
    chrome.runtime.sendMessage(payload).catch(() => {});
  };
  /* At most one message per 250 ms. A step's text waits its turn rather than
   * being dropped, and a heartbeat with no text rides on the same message: the
   * worker counts any of them as the read being alive. */
  const report = (text) => {
    if (text) pendingText = text;
    if (timer) return;
    const wait = lastSentAt + PREFILL_EXPORT_PROGRESS_MS - Date.now();
    if (wait <= 0) {
      send();
      return;
    }
    timer = setTimeout(() => {
      timer = null;
      send();
    }, wait);
  };
  const heartbeat = () => report("");

  // Started, before the first read: the worker tells "nothing was listening"
  // from "the tab changed under the read" by whether this arrived.
  send();
  snGetManyListeners.add(heartbeat);
  const readOptions = { expectedOrigin: location.origin, requireToken: true };
  try {
    const source = await resolveVariableSource(input, readOptions);
    const result = await fetchSourceVariables(source, report, readOptions);
    if (!result.variables.length && result.readFailure && result.readFailure.status === 401) {
      return { ok: false, error: { message: "Not signed in", status: 401, code: "signed-out" } };
    }
    return {
      ok: true,
      variables: result.variables,
      skipped: result.skipped,
      readRefused: result.readRefused,
      readFailure: serialisePrefillError(result.readFailure),
      source: { mode: source.mode || "", number: source.number || "", table: source.table || "" },
    };
  } catch (error) {
    const out = serialisePrefillError(error);
    // Every read here carried a token, so a 401 is the session, not the token:
    // measured, a signed-out tab answers 401 with JSON, never a login page.
    if (error && error.status === 401) out.code = "signed-out";
    return { ok: false, error: out };
  } finally {
    snGetManyListeners.delete(heartbeat);
    clearTimeout(timer);
  }
}

async function copyPortalVariableDebugInfo() {
  try {
    const resp = await chrome.runtime.sendMessage({ type: "GET_PORTAL_VARIABLE_DEBUG" });
    if (!resp || !resp.ok) {
      throw new Error((resp && resp.error) || "Couldn't inspect portal form.");
    }
    const report = {
      url: location.href,
      sourceInfo: SNH.lastPrefillSource,
      fillResult: SNH.lastPrefillResult,
      sourceVariables: SNH.lastPrefillVariables.map((variable) => ({
        fillOrder: variable.fillOrder,
        name: variable.name,
        label: variable.label,
        type: variable.type,
        questionOrder: variable.order,
        orderKnown: variable.orderKnown,
        effectiveOrder: variable.effectiveOrder,
        effectiveOrderKnown: variable.effectiveOrderKnown,
        questionId: variable.questionId,
        variableSet: variable.variableSet,
        variableSetOrder: variable.variableSetOrder,
        variableSetOrderKnown: variable.variableSetOrderKnown,
        referenceTable: variable.referenceTable,
        referenceDisplayField: variable.referenceDisplayField,
        valueLength: variable.value ? String(variable.value).length : 0,
        displayValue: variable.displayValue,
        rowCount: variable.rowCount,
        attachmentNames: Array.isArray(variable.attachments)
          ? variable.attachments.map((attachment) => attachment.fileName)
          : undefined,
      })),
      frames: resp.frames || [],
    };
    await copyText(JSON.stringify(report, null, 2));
    showToast("Copied portal variable debug info");
  } catch (error) {
    showToast(String(error && error.message ? error.message : error), true);
  }
}

/*
 * Hidden portal variables: for a catalog item currently being filled out,
 * find variables that are permanently "Hidden" type, or currently switched
 * off by a UI Policy/catalog client script. Read-only inspector — never
 * forces the live Angular form to reveal real editable fields.
 */

const SENSITIVE_VARIABLE_NAME_PATTERN =
  /(password|passwd|secret|token|credential|api[_-]?key|private[_-]?key|authorization)/i;

function isSensitiveVariableName(name, label) {
  return (
    SENSITIVE_VARIABLE_NAME_PATTERN.test(String(name || "")) ||
    SENSITIVE_VARIABLE_NAME_PATTERN.test(String(label || ""))
  );
}

/*
 * Native RITM comparison policy. This is deliberately a positive allowlist:
 * only explicitly approved types may enter the stored-value request.
 * Every other observed type has an explicit non-fetching disposition, and a
 * type missing from the map is denied by default.
 */
const NATIVE_INTERNAL_DATE_TIME_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})$/;

const NATIVE_VARIABLE_TYPE_POLICIES = new Map([
  ["1", { disposition: "comparable", comparisonMode: "boolean" }],
  ["2", { disposition: "comparable", comparisonMode: "scalar" }],
  ["3", { disposition: "comparable", comparisonMode: "scalar" }],
  ["4", { disposition: "denied" }],
  ["5", { disposition: "comparable", comparisonMode: "scalar" }],
  ["6", { disposition: "comparable", comparisonMode: "scalar" }],
  ["7", { disposition: "comparable", comparisonMode: "boolean" }],
  ["8", { disposition: "comparable", comparisonMode: "scalar" }],
  ["9", { disposition: "comparable", comparisonMode: "date" }],
  ["10", { disposition: "comparable", comparisonMode: "datetime" }],
  ["11", { disposition: "structural" }],
  ["12", { disposition: "structural" }],
  ["14", { disposition: "structural" }],
  ["15", { disposition: "structural" }],
  ["16", { disposition: "comparable", comparisonMode: "scalar" }],
  ["17", { disposition: "structural" }],
  ["18", { disposition: "comparable", comparisonMode: "scalar" }],
  ["19", { disposition: "structural" }],
  ["20", { disposition: "structural" }],
  ["21", { disposition: "comparable", comparisonMode: "set" }],
  ["22", { disposition: "comparable", comparisonMode: "scalar" }],
  ["23", { disposition: "denied" }],
  ["24", { disposition: "structural" }],
  ["25", { disposition: "secret" }],
  ["26", { disposition: "comparable", comparisonMode: "scalar" }],
  ["27", { disposition: "comparable", comparisonMode: "scalar" }],
  ["28", { disposition: "comparable", comparisonMode: "scalar" }],
  ["29", { disposition: "denied" }],
  ["31", { disposition: "comparable", comparisonMode: "scalar" }],
  ["32", { disposition: "structural" }],
  ["33", { disposition: "comparable", comparisonMode: "scalar" }],
  ["34", { disposition: "mrvs" }],
  ["40", { disposition: "denied" }],
  ["masked", { disposition: "secret" }],
  ["password", { disposition: "secret" }],
  ["encrypted", { disposition: "secret" }],
  ["multi_row", { disposition: "mrvs" }],
  ["multi_row_variable_set", { disposition: "mrvs" }],
  ["multi-row_variable_set", { disposition: "mrvs" }],
]);

/*
 * A multi-row variable set is exposed as ONE value holding every column of
 * every row, and the columns inside that value are not represented the way the
 * same type is represented as a standalone variable. So the type allowlist a
 * surface proves for its ordinary variables says nothing about what is safe
 * inside a set, and these are separate, per-surface lists.
 *
 * The distinction is not theoretical. A Date/Time column inside a set came
 * back as "21-04-2026 07:13:37" while storage held "2026-04-21 14:13:37" —
 * formatted to the user's date format and shifted into the session timezone,
 * where the same type read as a standalone variable is raw canonical UTC.
 * Comparing that set would have reported a difference in a record where none
 * exists. Date and Date/Time columns are therefore excluded on every surface;
 * a set containing one is listed with its stored rows and never compared.
 *
 * Everything listed below was observed raw inside the container, with the
 * display labels appearing in the entry's parallel displayValue array instead:
 * references as sys_ids against display names, choices as stored values
 * against labels, attachments as attachment sys_ids against file names.
 */
/*
 * SOW's list is short because that is all its sets have been seen to hold, and
 * a deliberate attempt to widen it found nothing to widen it with: of the sets
 * on that instance holding another type, every candidate request item rendered
 * no catalog form at all on the Workspace route -- no form component, no
 * Variables tab, nothing in the fields map -- while a control record mounted
 * normally in the same session. Multi Line Text, Checkbox, Email and Duration
 * are each waiting on a record that both holds one and renders its form.
 * Duration is worth suspecting when it does: it is a formatted type, so expect
 * it to behave like a date inside a container rather than like raw text.
 */
const WORKSPACE_SOW_MRVS_COLUMN_TYPES = new Set(["5", "6", "8"]);
const WORKSPACE_SUPPLIER_MRVS_COLUMN_TYPES = new Set([
  "1", "2", "5", "6", "7", "8", "33",
]);

// Workspace values come from undocumented component state, so comparison is
// independently positive-allowlisted per verified layer. Never inherit a
// classic-comparable type merely because its stored representation is known.
//
// Type 1 (Yes/No) does not have one stored spelling. It holds "Yes"/"No" on
// the configured instance, and the stock one holds BOTH — "Yes" from an
// order placed through the portal and "true" from one placed through the
// catalog API, which stored verbatim what it was handed. The spelling
// follows the write path rather than the platform, which is exactly why it
// is compared by boolean meaning rather than as a raw string:
// that mode folds yes/no, true/false and 1/0 into the same two buckets on both
// sides, and an empty value stays its own state. A raw comparison would report
// a difference between spellings that mean the same thing.
//
// Type 18 (Lookup Select Box) is a choice pair, not a reference: its raw value
// is the lookup table's value column, which was free text in 256 of 293 stored
// rows on the configured instance, a sys_id in 28 and comma-bearing text in 9.
// Validating it as a sys_id would have refused most real lookups.
//
// Type 33 (Attachment) is validated as a sys_id, which is what every observed
// value was — the attachment's own record, against a file name in
// displayValue. A multi-attachment value would fall outside that shape and
// stay uncompared, which is the right direction to fail in.
//
// Types 18 and 33 were each re-proven on a second instance, against a
// catalog fixture the platform itself ordered rather than a hand-written
// row: the lookup in both shapes it takes, and a real attachment.
//
// Type 34 is the multi-row variable set. Its live value is the whole set at
// once, so it carries the same all-columns-safe precondition the classic path
// applies, on top of this per-surface proof.
const WORKSPACE_SOW_RITM_TYPE_POLICIES = new Map([
  ["1", { disposition: "comparable", comparisonMode: "boolean", validator: "boolean-pair", layer: 1 }],
  ["2", { disposition: "comparable", comparisonMode: "scalar", validator: "text-pair", layer: 1 }],
  ["5", { disposition: "comparable", comparisonMode: "scalar", validator: "choice-pair", layer: 1 }],
  ["6", { disposition: "comparable", comparisonMode: "scalar", validator: "text-pair", layer: 1 }],
  ["7", { disposition: "comparable", comparisonMode: "boolean", validator: "boolean-pair", layer: 1 }],
  ["8", { disposition: "comparable", comparisonMode: "scalar", validator: "sys-id", layer: 1 }],
  ["9", { disposition: "comparable", comparisonMode: "date", validator: "date-pair", layer: 1 }],
  ["10", { disposition: "comparable", comparisonMode: "datetime", validator: "datetime-pair", layer: 1 }],
  ["18", { disposition: "comparable", comparisonMode: "scalar", validator: "choice-pair", layer: 1 }],
  ["21", { disposition: "comparable", comparisonMode: "set", validator: "sys-id-list", layer: 1 }],
  ["26", { disposition: "comparable", comparisonMode: "scalar", validator: "text-pair", layer: 1 }],
  ["31", { disposition: "comparable", comparisonMode: "scalar", validator: "sys-id", layer: 1 }],
  ["33", { disposition: "comparable", comparisonMode: "scalar", validator: "sys-id", layer: 1 }],
  ["34", {
    disposition: "mrvs",
    validator: "mrvs-pair",
    layer: 1,
    columnTypes: WORKSPACE_SOW_MRVS_COLUMN_TYPES,
  }],
]);

/*
 * Per-type evidence does not transfer between Workspace surfaces: every entry
 * above was proven against one component on one route. The supplier surfaces
 * render through the same `sn-catalog-form` and the same `variables.<name>`
 * fields map, but each type still had to be re-proven there against
 * question_answer storage before it was listed below.
 *
 * Deliberately absent, and why:
 *
 * - 9 and 31 had no stored example on any probed supplier record, so there is
 *   no evidence to allowlist from.
 *
 * 10 (Date/Time) was withheld here for one release because the only supplier
 * record that stored one never rendered it into the form, so the
 * raw-to-display-to-zone proof could not run. A supplier task that does render
 * one supplied it: raw "2026-08-23 17:51:39" against a display of
 * "23-08-2026 10:51:39" under a session zone seven hours behind UTC and a
 * dd-MM-yyyy user format — the same canonical-UTC-plus-formatted-display pair
 * the SOW proof rests on, in a zone and format that would have exposed a
 * substitution rather than hidden it.
 *
 * Two of the probed values did differ, and both were the comparison working:
 * a hidden Checkbox whose committed state was empty while storage held
 * "false", and a Multi Line Text holding an application JSON payload with a
 * localised display label inside it, recomputed by the form in the session
 * language. Neither is a representation defect, so neither type is withheld.
 */
const WORKSPACE_SUPPLIER_TYPE_POLICIES = new Map([
  ["1", { disposition: "comparable", comparisonMode: "boolean", validator: "boolean-pair", layer: 1 }],
  ["2", { disposition: "comparable", comparisonMode: "scalar", validator: "text-pair", layer: 1 }],
  ["5", { disposition: "comparable", comparisonMode: "scalar", validator: "choice-pair", layer: 1 }],
  ["6", { disposition: "comparable", comparisonMode: "scalar", validator: "text-pair", layer: 1 }],
  ["7", { disposition: "comparable", comparisonMode: "boolean", validator: "boolean-pair", layer: 1 }],
  ["8", { disposition: "comparable", comparisonMode: "scalar", validator: "sys-id", layer: 1 }],
  ["10", { disposition: "comparable", comparisonMode: "datetime", validator: "datetime-pair", layer: 1 }],
  ["18", { disposition: "comparable", comparisonMode: "scalar", validator: "choice-pair", layer: 1 }],
  ["21", { disposition: "comparable", comparisonMode: "set", validator: "sys-id-list", layer: 1 }],
  ["26", { disposition: "comparable", comparisonMode: "scalar", validator: "text-pair", layer: 1 }],
  ["33", { disposition: "comparable", comparisonMode: "scalar", validator: "sys-id", layer: 1 }],
  ["34", {
    disposition: "mrvs",
    validator: "mrvs-pair",
    layer: 1,
    columnTypes: WORKSPACE_SUPPLIER_MRVS_COLUMN_TYPES,
  }],
]);

// Keyed by the same "<experience path>:<table>" pair the router allowlists, so
// a surface can never silently inherit another surface's proven types. A
// surface with no entry compares nothing and lists every variable instead.
const WORKSPACE_TYPE_POLICIES_BY_SURFACE = new Map([
  ["sow:sc_req_item", WORKSPACE_SOW_RITM_TYPE_POLICIES],
  ["psm/workspace:sn_slm_case", WORKSPACE_SUPPLIER_TYPE_POLICIES],
  ["psm/workspace:sn_slm_task", WORKSPACE_SUPPLIER_TYPE_POLICIES],
]);

/*
 * Surfaces whose component is known to hand a boolean-typed variable a real
 * JavaScript boolean rather than a string, and may therefore have one read as
 * the value `true`/`false`.
 *
 * Its own list, not a property of the type policy, because this is a statement
 * about a component's representation and those never transfer between surfaces.
 * SOW is absent because nothing proves it either way: no request item on either
 * verified instance exposes a boolean-typed variable at all. If one turns up,
 * probe it before adding the surface here.
 */
const WORKSPACE_BOOLEAN_VALUE_SURFACES = new Set([
  "psm/workspace:sn_slm_case",
  "psm/workspace:sn_slm_task",
]);

const NATIVE_PROTOTYPE_COLLISION_NAMES = new Set([
  ...Object.getOwnPropertyNames(Object.prototype),
  ...Object.getOwnPropertyNames(Function.prototype),
]);

const NATIVE_DEFINITION_LIMIT = 300;
const NATIVE_SET_LIMIT = 100;
const NATIVE_SET_DEFINITION_LIMIT = 500;
const NATIVE_STORED_METADATA_LIMIT = 300;
const NATIVE_VALUE_BATCH_SIZE = 50;

function nativeTypePolicy(type, typeDisplay) {
  const candidates = [normalizeVariableType(type), normalizeVariableType(typeDisplay)];
  for (const candidate of candidates) {
    if (candidate && NATIVE_VARIABLE_TYPE_POLICIES.has(candidate)) {
      return NATIVE_VARIABLE_TYPE_POLICIES.get(candidate);
    }
  }
  return { disposition: "denied" };
}

function classifyNativeVariable(definition) {
  const def = definition || {};
  if (
    isSecretVariableType(def.type) ||
    isSecretVariableType(def.typeDisplay) ||
    isSensitiveVariableName(def.name, def.label)
  ) {
    return { disposition: "secret" };
  }
  return nativeTypePolicy(def.type, def.typeDisplay);
}

// The canonical key a multi-row variable set is allowlisted under, whichever
// spelling of the type the definition arrived with.
const WORKSPACE_MRVS_POLICY_KEY = "34";

function classifyWorkspaceVariable(definition, surfaceKey) {
  const nativePolicy = classifyNativeVariable(definition);
  if (
    nativePolicy.disposition === "secret" ||
    nativePolicy.disposition === "structural"
  ) {
    return nativePolicy;
  }
  const policies = WORKSPACE_TYPE_POLICIES_BY_SURFACE.get(String(surfaceKey || ""));
  // A multi-row set stays an MRVS row on every surface — it is always listed,
  // and it keeps its own stored read. What the surface decides is only whether
  // its live representation has been proven here, and so whether the row can
  // be compared at all. A surface with no proof returns the bare mrvs
  // disposition, which carries no validator and therefore never compares.
  if (nativePolicy.disposition === "mrvs") {
    const proven = policies && policies.get(WORKSPACE_MRVS_POLICY_KEY);
    return proven && proven.disposition === "mrvs" ? proven : { disposition: "mrvs" };
  }
  if (!policies) return { disposition: "denied" };
  const numericType = normalizeVariableType(definition && definition.type);
  return policies.get(numericType) || { disposition: "denied" };
}

/*
 * One rule for "may this Workspace row's live value be read", shared by the
 * request builder and the panel's candidate count. They used to state it
 * twice, which meant a row could be requested but never counted as something
 * the panel promised to check, or counted and never requested.
 *
 * A multi-row set is the reason the rule is not simply "comparable". Reading
 * one returns the entire set — every column of every row in a single value —
 * so three things must hold, not one: the surface has proven the container
 * representation, the classic all-columns-safe precondition already passed,
 * and every column's type is one this surface has verified the container's
 * own rendering of. A set failing any of them is listed with its stored rows
 * and never read.
 */
function workspaceLiveReadAllowed(definition, policy) {
  const def = definition || {};
  const rule = policy || {};
  if (!def.name || !isSysId(def.questionId)) return false;
  if (NATIVE_PROTOTYPE_COLLISION_NAMES.has(def.name)) return false;
  if (rule.disposition === "comparable") return true;
  if (rule.disposition === "mrvs") {
    return Boolean(
      rule.validator &&
      rule.columnTypes &&
      def.liveReadAllowed === true &&
      Array.isArray(def.mrvsColumnTypes) &&
      def.mrvsColumnTypes.length > 0 &&
      def.mrvsColumnTypes.every(
        (column) => column && rule.columnTypes.has(column.type)
      )
    );
  }
  return false;
}

/*
 * The names no live read may touch, on either world: a name held by more than
 * one definition, or by more than one stored row. Both g_form and the Workspace
 * fields map resolve a name to whichever entry they choose, so reading one
 * could attribute another variable's value to this row.
 *
 * The two counts stay separate on purpose. A definition and its own stored row
 * share a name by construction, so counting them together would call every
 * ordinary variable a duplicate.
 *
 * Every caller takes the set from here. The request builders used to derive it
 * from definitions alone while the panel derived it from definitions AND stored
 * rows, so a name duplicated only in storage was read and then not counted as
 * read -- the panel checked something it never promised to check.
 */
function nativeDuplicateNameSet(definitions, storedMetadataRows) {
  const definitionCounts = new Map();
  const storedCounts = new Map();
  const bump = (counts, name) => {
    if (!name) return;
    counts.set(name, (counts.get(name) || 0) + 1);
  };
  (definitions || []).forEach((definition) => bump(definitionCounts, definition && definition.name));
  (storedMetadataRows || []).forEach((row) => bump(storedCounts, row && row.name));
  const duplicates = new Set();
  definitionCounts.forEach((count, name) => { if (count > 1) duplicates.add(name); });
  storedCounts.forEach((count, name) => { if (count > 1) duplicates.add(name); });
  return duplicates;
}

/*
 * Was a live read actually requested for this definition? The request builders
 * and the panel's accounting must answer this identically, because the panel
 * describes what the read did: a row it never asked for may not be given a
 * reason that describes the form's state.
 */
function nativeLiveReadRequested(definition, policy, duplicateName) {
  const def = definition || {};
  return Boolean(
    def.name &&
    (policy || {}).disposition !== "secret" &&
    !duplicateName &&
    (!def.isMrvs || def.liveReadAllowed === true) &&
    !NATIVE_PROTOTYPE_COLLISION_NAMES.has(def.name)
  );
}

function workspaceLiveReadRequested(definition, policy, duplicateName) {
  // A secret twin needs no separate test: it is only ever a duplicate name,
  // and a duplicate name is refused here on its own.
  return Boolean(!duplicateName && workspaceLiveReadAllowed(definition, policy));
}

/*
 * Why a Workspace multi-row row was listed rather than compared. Each branch
 * names a different fact, because they are different facts: a surface that
 * never reads sets, a set whose columns the classic safety rule already
 * refused, a set whose columns were never enumerated, and a set holding a
 * column type whose in-container rendering this surface has not verified. The
 * one thing none of them may say is that no live value was available — the
 * form was never asked, so that would be a claim about the form.
 */
function nativeMrvsNotReadReason(definition, policy, options) {
  const def = definition || {};
  const rule = policy || {};
  const opts = options || {};
  // In the order the request builders reject, so the reason names the first
  // thing that actually stopped the read.
  if (opts.duplicateName) {
    return "The variable name is shared by another row on this record, so no" +
      " live rows were read: the form would resolve the name to whichever of" +
      " them it chooses.";
  }
  if (!def.name) {
    return "The set has no readable name, so no live rows were read.";
  }
  if (NATIVE_PROTOTYPE_COLLISION_NAMES.has(def.name)) {
    return "The variable name collides with the form API prototype, so no live" +
      " rows were read.";
  }
  if (opts.workspaceMode && (!rule.validator || !rule.columnTypes)) {
    return "Multi-row variable sets are listed but not compared on this" +
      " Workspace surface, so no live rows were read.";
  }
  if (def.liveReadAllowed !== true) {
    return def.liveReadBlockedReason ||
      "Live multi-row rows were not read because the set's columns could not" +
      " all be verified as safe and comparable.";
  }
  if (opts.workspaceMode) {
    if (!Array.isArray(def.mrvsColumnTypes) || !def.mrvsColumnTypes.length) {
      return "The set's column definitions were not read, so no live rows were" +
        " read.";
    }
    const unproven = [];
    def.mrvsColumnTypes.forEach((column) => {
      if (!column || rule.columnTypes.has(column.type)) return;
      const label = String(column.label || column.type || "").trim() || "unknown";
      if (unproven.indexOf(label) < 0) unproven.push(label);
    });
    if (unproven.length) {
      return "No live rows were read: this Workspace surface has not verified" +
        " how " + unproven.sort().join(", ") + " is represented inside a" +
        " multi-row set.";
    }
  }
  // Deliberately not a statement about the form: every branch above is a
  // reason the form was never asked, and so is anything that reaches here.
  return "No live rows were read for this set.";
}

function normalizedNativeSet(value) {
  return new Set(
    String(value == null ? "" : value)
      .split(",")
      .map((token) => token.trim())
      .filter(Boolean)
  );
}

function normalizedNativeBoolean(value) {
  const normalized = String(value == null ? "" : value).trim().toLowerCase();
  if (normalized === "true" || normalized === "1" || normalized === "yes") return "true";
  if (normalized === "false" || normalized === "0" || normalized === "no") return "false";
  // Empty is deliberately not false: stored empty versus a live false/default
  // is an observed difference, not membership in the same boolean bucket.
  return null;
}

function nativeValuesEqual(storedValue, liveValue, comparisonMode) {
  if (comparisonMode === "boolean") {
    const storedBoolean = normalizedNativeBoolean(storedValue);
    const liveBoolean = normalizedNativeBoolean(liveValue);
    if (storedBoolean !== null && liveBoolean !== null) {
      return storedBoolean === liveBoolean;
    }
  }
  if (comparisonMode === "date" || comparisonMode === "datetime") {
    // Both sides share one fixed format by the time they reach here: the
    // stored value natively for a Date and after the zone conversion for a
    // Date/Time, the live value after the page-side normalisation.
    return String(storedValue == null ? "" : storedValue).trim() ===
      String(liveValue == null ? "" : liveValue).trim();
  }
  if (comparisonMode !== "set") {
    return String(storedValue == null ? "" : storedValue) ===
      String(liveValue == null ? "" : liveValue);
  }
  const stored = normalizedNativeSet(storedValue);
  const live = normalizedNativeSet(liveValue);
  if (stored.size !== live.size) return false;
  for (const token of stored) {
    if (!live.has(token)) return false;
  }
  return true;
}

// Render a UTC instant as a wall clock in one IANA zone. Intl resolves the
// offset for that exact instant, so DST needs no rule table.
function nativeZoneWallClock(epochMs, timeZone) {
  if (!timeZone || !Number.isFinite(epochMs)) return "";
  try {
    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    }).formatToParts(new Date(epochMs));
    const part = (type) => {
      const found = parts.find((entry) => entry.type === type);
      return found ? found.value : "";
    };
    // Some engines render midnight as hour 24 under hour12: false.
    const hour = part("hour") === "24" ? "00" : part("hour");
    const rendered = part("year") + "-" + part("month") + "-" + part("day") +
      " " + hour + ":" + part("minute") + ":" + part("second");
    return NATIVE_INTERNAL_DATE_TIME_PATTERN.test(rendered) ? rendered : "";
  } catch (e) {
    return "";
  }
}

function nativeInternalDateTimeToEpoch(value) {
  const match = NATIVE_INTERNAL_DATE_TIME_PATTERN.exec(
    String(value == null ? "" : value).trim()
  );
  if (!match) return NaN;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const epoch = Date.UTC(year, month - 1, day, hour, minute, second);
  const check = new Date(epoch);
  return (
    check.getUTCFullYear() === year &&
    check.getUTCMonth() === month - 1 &&
    check.getUTCDate() === day &&
    check.getUTCHours() === hour &&
    check.getUTCMinutes() === minute &&
    check.getUTCSeconds() === second
  ) ? epoch : NaN;
}

// A Date/Time variable stores UTC and renders in the signed-in user's timezone,
// so the stored side is converted to that user's wall clock before it is
// compared. Anything unresolvable returns "" and the row is left uncompared
// rather than compared across zones.
function nativeStoredDateTimeInZone(storedValue, timeZone) {
  return nativeZoneWallClock(nativeInternalDateTimeToEpoch(storedValue), timeZone);
}

function nativeRecordIdentityMatches(initialIdentity, finalIdentity) {
  return Boolean(
    initialIdentity &&
    finalIdentity &&
    /^[a-z][a-z0-9_]*$/.test(initialIdentity.table) &&
    finalIdentity.table === initialIdentity.table &&
    isSysId(initialIdentity.sysId) &&
    finalIdentity.sysId === initialIdentity.sysId
  );
}

const VARIABLE_DEFINITION_FIELDS = [
  "sys_id",
  "name",
  "question_text",
  "type",
  "order",
  "variable_set",
  "reference",
  "lookup_table",
  "list_table",
  "default_value",
].join(",");

// Resolve each variable set's display name, internal (g_form) name, and whether
// it is a multi-row variable set. Best-effort: names are cosmetic and MRVS
// consolidation degrades gracefully to per-column rows if this fails.
async function fetchVariableSetMeta(setIds) {
  const meta = new Map();
  if (!setIds.length) return meta;
  try {
    const rows = await snGetMany(
      "item_option_new_set",
      "sys_idIN" + setIds.join(","),
      "sys_id,name,internal_name,title,type",
      setIds.length,
      { displayAll: true, excludeRefLinks: true }
    );
    rows.forEach((row) => {
      const id = snFieldValue(row, "sys_id");
      if (!isSysId(id)) return;
      const internalName = snFieldValue(row, "internal_name");
      const title =
        snFieldDisplay(row, "title") || internalName || snFieldDisplay(row, "name") || "";
      meta.set(id, {
        id,
        internalName,
        name: snFieldValue(row, "name"),
        title,
        isMrvs: isMultiRowSetType(snFieldValue(row, "type"), snFieldDisplay(row, "type")),
      });
    });
  } catch (e) {
    /* Set metadata is best-effort; membership still resolves without it. */
  }
  return meta;
}

async function fetchCatalogItemVariableDefinitions(catalogItemSysId) {
  const definitions = new Map();

  const addRows = (rows, meta, skipMrvsChildren) => {
    rows.forEach((row) => {
      const name = snFieldValue(row, "name").trim();
      if (!name || definitions.has(name)) return;
      const variableSet = snFieldValue(row, "variable_set");
      const setInfo = meta && meta.get(variableSet);
      // MRVS columns are surfaced as a single consolidated parent row instead.
      if (skipMrvsChildren && setInfo && setInfo.isMrvs) return;
      const type = snFieldValue(row, "type");
      const typeDisplay = snFieldDisplay(row, "type") || type;
      if (
        isUnsupportedVariableType(type) &&
        !isSecretVariableType(type) &&
        !isSecretVariableType(typeDisplay)
      ) return;

      const label = snFieldDisplay(row, "question_text") || name;
      const secret =
        isSecretVariableType(type) ||
        isSecretVariableType(typeDisplay) ||
        isSensitiveVariableName(name, label);
      definitions.set(name, {
        name,
        label,
        type,
        typeDisplay,
        variableSet,
        setName: (setInfo && setInfo.title) || "",
        referenceTable:
          snFieldValue(row, "reference") ||
          snFieldValue(row, "lookup_table") ||
          snFieldValue(row, "list_table"),
        secret,
        defaultValue: secret ? "" : snFieldValue(row, "default_value"),
        hiddenType: isHiddenVariableType(type, typeDisplay),
        questionId: snFieldValue(row, "sys_id"),
        isMrvs: false,
      });
    });
  };

  const directRows = await snGetMany(
    "item_option_new",
    "cat_item=" + catalogItemSysId,
    VARIABLE_DEFINITION_FIELDS,
    300,
    { displayAll: true, excludeRefLinks: true }
  );
  addRows(directRows, null, false);

  const setRows = await snGetMany(
    "io_set_item",
    "sc_cat_item=" + catalogItemSysId,
    "variable_set,order",
    100,
    { displayAll: true, excludeRefLinks: true }
  );
  const setIds = Array.from(
    new Set(setRows.map((row) => snFieldValue(row, "variable_set")).filter(isSysId))
  );

  if (setIds.length) {
    const meta = await fetchVariableSetMeta(setIds);
    const setVariableRows = await snGetMany(
      "item_option_new",
      "variable_setIN" + setIds.join(","),
      VARIABLE_DEFINITION_FIELDS,
      500,
      { displayAll: true, excludeRefLinks: true }
    );
    addRows(setVariableRows, meta, true);

    // One consolidated row per multi-row variable set, keyed by its internal
    // name so g_form.getValue(<name>) yields the whole JSON-array value.
    meta.forEach((info) => {
      if (!info.isMrvs) return;
      const key = (info.internalName || info.name || "").trim();
      if (!key || definitions.has(key)) return;
      definitions.set(key, {
        name: key,
        label: info.title || key,
        type: "multi_row_variable_set",
        typeDisplay: "Multi-Row Variable Set",
        variableSet: info.id,
        setName: info.title || "",
        referenceTable: "",
        secret: false,
        defaultValue: "",
        hiddenType: false,
        questionId: info.id,
        isMrvs: true,
      });
    });
  }

  return { variables: Array.from(definitions.values()), setCount: setIds.length };
}

function nativeDefinitionFromRow(row, setInfo, sourceIndex) {
  const type = snFieldValue(row, "type");
  const typeDisplay = snFieldDisplay(row, "type") || type;
  const name = snFieldValue(row, "name").trim();
  const label = snFieldDisplay(row, "question_text") || name || "Unnamed variable";
  const variableSet = snFieldValue(row, "variable_set");
  const policy = nativeTypePolicy(type, typeDisplay);
  return {
    name,
    label,
    type,
    typeDisplay,
    variableSet,
    setName: (setInfo && setInfo.title) || "",
    questionId: snFieldValue(row, "sys_id"),
    hiddenType: isHiddenVariableType(type, typeDisplay),
    isMrvs: policy.disposition === "mrvs",
    inactive: snFieldValue(row, "active") === "false",
    sourceIndex,
  };
}

/* Reading a live MRVS returns the whole JSON object, not one requested column.
 * It is therefore safe only when the complete column definition set is known
 * and every column is positively comparable. Otherwise a masked or sensitive
 * child could cross the MAIN-world boundary inside an apparently ordinary set. */
function nativeMrvsColumnsSafe(rows, complete) {
  if (!complete || !Array.isArray(rows) || !rows.length) return false;
  const definitions = rows.map((row, index) => nativeDefinitionFromRow(row, null, index));
  const nameCounts = new Map();
  definitions.forEach((definition) => {
    if (!definition.name) return;
    nameCounts.set(definition.name, (nameCounts.get(definition.name) || 0) + 1);
  });
  return definitions.every((definition) => {
    const policy = classifyNativeVariable(definition);
    return Boolean(
      definition.name &&
      isSysId(definition.questionId) &&
      (nameCounts.get(definition.name) || 0) === 1 &&
      !NATIVE_PROTOTYPE_COLLISION_NAMES.has(definition.name) &&
      policy.disposition === "comparable"
    );
  });
}

/* The column types a multi-row set is built from, in definition order and with
 * their display labels, so a caller can decide whether every column's
 * representation is one it has actually verified. Distinct from
 * nativeMrvsColumnsSafe, which asks whether the columns are safe to read at
 * all; this asks what is in there. */
function nativeMrvsColumnTypes(rows) {
  return (Array.isArray(rows) ? rows : []).map((row) => ({
    name: snFieldValue(row, "name").trim(),
    type: normalizeVariableType(snFieldValue(row, "type")),
    label: snFieldDisplay(row, "type") || snFieldValue(row, "type"),
  }));
}

/*
 * Date and Date/Time columns inside a multi-row set, which no reader can
 * compare.
 *
 * A standalone Date/Time variable reads back as raw canonical UTC and the
 * comparison converts the stored value into the form's timezone to match it.
 * The same type INSIDE a set does not: the whole set arrives as one value and
 * the date cell inside it is already formatted to the user's date format and
 * shifted into the session timezone. Measured on one record, the set held
 * "21-04-2026 07:13:37" where storage held "2026-04-21 14:13:37" — a real
 * record reported as differing when nothing about it had changed.
 *
 * Converting the cell back was rejected, though not because it cannot be done:
 * the standalone path already parses a displayed date with the page's own
 * parser and fails closed when it cannot. The reason is that a set is compared
 * as a whole. Every cell would have to normalise, the cell's type is known only
 * from the set's column definitions, and any cell that failed would have to
 * refuse the entire set — so the honest outcome for a set holding one is the
 * refusal it already gets, reached with far less machinery. A set holding a
 * date column is therefore listed with its stored rows and never compared, on
 * every surface including the classic form.
 */
const NATIVE_MRVS_UNCOMPARABLE_COLUMN_TYPES = new Set(["9", "10"]);

function nativeMrvsDateColumnLabels(definition) {
  const columns = Array.isArray(definition && definition.mrvsColumnTypes)
    ? definition.mrvsColumnTypes
    : [];
  const labels = [];
  columns.forEach((column) => {
    if (!column || !NATIVE_MRVS_UNCOMPARABLE_COLUMN_TYPES.has(column.type)) return;
    const label = String(column.label || column.type || "").trim() || "a date column";
    if (labels.indexOf(label) < 0) labels.push(label);
  });
  return labels.sort();
}

function applyNativeMrvsLiveReadPolicy(definitions, mrvsResult) {
  const result = mrvsResult || {};
  const metadataComplete =
    result.mrvsReadStatus === "success" || result.mrvsReadStatus === "empty";
  (definitions || []).forEach((definition) => {
    if (!definition || !definition.isMrvs) return;
    const storedSet = result.mrvsValuesBySetId &&
      result.mrvsValuesBySetId.get(definition.variableSet);
    const storedMetadataSafe = Boolean(
      metadataComplete &&
      (!storedSet || (
        !(storedSet.withheldColumns || []).length &&
        !storedSet.indexIncomplete
      ))
    );
    const columnsSafe = definition.mrvsColumnsSafe === true && storedMetadataSafe;
    const dateColumns = nativeMrvsDateColumnLabels(definition);
    definition.liveReadAllowed = Boolean(columnsSafe && !dateColumns.length);
    if (definition.liveReadAllowed) {
      definition.liveReadBlockedReason = "";
    } else if (!columnsSafe) {
      // Safety first: a column that could not be verified may be a secret, and
      // that is a stronger reason to refuse than an uncomparable date.
      definition.liveReadBlockedReason =
        "Live multi-row value was not read because its columns could not all be verified as safe and comparable.";
    } else {
      definition.liveReadBlockedReason =
        "No live rows were read: the form renders " + dateColumns.join(", ") +
        " inside a set in the user's date format and timezone, which cannot be" +
        " compared with the stored value.";
    }
  });
}

const NATIVE_VARIABLE_DEFINITION_FIELDS = [
  "sys_id",
  "active",
  "name",
  "question_text",
  "type",
  "order",
  "variable_set",
  "reference",
  "lookup_table",
  "list_table",
].join(",");

async function fetchNativeVariableSetMeta(setIds) {
  const meta = new Map();
  if (!setIds.length) return meta;
  const rows = await snGetMany(
    "item_option_new_set",
    "sys_idIN" + setIds.join(","),
    "sys_id,name,internal_name,title,type",
    setIds.length,
    { displayAll: true, excludeRefLinks: true }
  );
  rows.forEach((row) => {
    const id = snFieldValue(row, "sys_id");
    if (!isSysId(id)) return;
    const internalName = snFieldValue(row, "internal_name");
    meta.set(id, {
      id,
      internalName,
      name: snFieldValue(row, "name"),
      title: snFieldDisplay(row, "title") || internalName || snFieldDisplay(row, "name"),
      isMrvs: isMultiRowSetType(snFieldValue(row, "type"), snFieldDisplay(row, "type")),
    });
  });
  if (setIds.some((id) => !meta.has(id))) {
    throw new Error("One or more variable-set definitions were inaccessible.");
  }
  return meta;
}

/*
 * Definition enumeration for native RITMs. Unlike the portal reader, this
 * keeps unsupported types, unnamed structural rows, and duplicate names. A
 * partial definition list is returned only with an explicit truncated status.
 */
async function fetchNativeCatalogItemVariableDefinitions(catalogItemSysId) {
  const directRows = await snGetMany(
    "item_option_new",
    "cat_item=" + catalogItemSysId,
    NATIVE_VARIABLE_DEFINITION_FIELDS,
    NATIVE_DEFINITION_LIMIT,
    { displayAll: true, excludeRefLinks: true }
  );
  const setRows = await snGetMany(
    "io_set_item",
    "sc_cat_item=" + catalogItemSysId,
    "variable_set,order",
    NATIVE_SET_LIMIT,
    { displayAll: true, excludeRefLinks: true }
  );
  const setIds = Array.from(
    new Set(setRows.map((row) => snFieldValue(row, "variable_set")).filter(isSysId))
  );
  const setMeta = await fetchNativeVariableSetMeta(setIds);
  const setVariableRows = setIds.length
    ? await snGetMany(
        "item_option_new",
        "variable_setIN" + setIds.join(","),
        NATIVE_VARIABLE_DEFINITION_FIELDS,
        NATIVE_SET_DEFINITION_LIMIT,
        { displayAll: true, excludeRefLinks: true }
      )
    : [];

  const definitions = [];
  const mrvsColumnRows = new Map();
  setVariableRows.forEach((row) => {
    const setId = snFieldValue(row, "variable_set");
    const info = setMeta.get(setId);
    if (!info || !info.isMrvs) return;
    if (!mrvsColumnRows.has(setId)) mrvsColumnRows.set(setId, []);
    mrvsColumnRows.get(setId).push(row);
  });
  const mrvsColumnReadComplete = setVariableRows.length < NATIVE_SET_DEFINITION_LIMIT;
  const isOmittedRow = (row) => isPanelOmittedVariableType(
    snFieldValue(row, "type"),
    snFieldDisplay(row, "type")
  );
  directRows.forEach((row) => {
    if (isOmittedRow(row)) return;
    definitions.push(nativeDefinitionFromRow(row, null, definitions.length));
  });
  setVariableRows.forEach((row) => {
    if (isOmittedRow(row)) return;
    const info = setMeta.get(snFieldValue(row, "variable_set"));
    if (info && info.isMrvs) return;
    definitions.push(nativeDefinitionFromRow(row, info, definitions.length));
  });
  setMeta.forEach((info) => {
    if (!info.isMrvs) return;
    const name = String(info.internalName || info.name || "").trim();
    definitions.push({
      name,
      label: info.title || name || "Multi-Row Variable Set",
      type: "34",
      typeDisplay: "Multi-Row Variable Set",
      variableSet: info.id,
      setName: info.title || "",
      questionId: info.id,
      hiddenType: false,
      isMrvs: true,
      mrvsColumnsSafe: nativeMrvsColumnsSafe(
        mrvsColumnRows.get(info.id) || [],
        mrvsColumnReadComplete
      ),
      mrvsColumnTypes: nativeMrvsColumnTypes(mrvsColumnRows.get(info.id) || []),
      sourceIndex: definitions.length,
    });
  });

  const truncated =
    directRows.length >= NATIVE_DEFINITION_LIMIT ||
    setRows.length >= NATIVE_SET_LIMIT ||
    setVariableRows.length >= NATIVE_SET_DEFINITION_LIMIT;
  return {
    definitions,
    setCount: setIds.length,
    mrvsSetIds: Array.from(setMeta.values())
      .filter((info) => info.isMrvs)
      .map((info) => info.id),
    definitionReadStatus: truncated ? "truncated" : "success",
  };
}

const NATIVE_STORED_METADATA_FIELDS = [
  "sc_item_option.sys_id",
  "sc_item_option.item_option_new",
  "sc_item_option.item_option_new.name",
  "sc_item_option.item_option_new.question_text",
  "sc_item_option.item_option_new.type",
  // The answer's own variable set, so a definition reconciled from this row
  // reports the set the record actually answered rather than the stale one.
  "sc_item_option.item_option_new.variable_set",
  // Metadata only, and the same flag the producer reader takes from
  // question.active, so a definition reconciled from this row carries the
  // retired state instead of silently reading as current.
  "sc_item_option.item_option_new.active",
].join(",");

function nativeStoredMetadataFromRow(row, definitionById) {
  const prefix = "sc_item_option.item_option_new";
  const questionId = snFieldValue(row, prefix);
  const type = snFieldValue(row, prefix + ".type");
  const typeDisplay = snFieldDisplay(row, prefix + ".type") || type;
  const name = snFieldValue(row, prefix + ".name").trim();
  const label = snFieldDisplay(row, prefix + ".question_text") || name;
  const definition = definitionById.get(questionId);
  const metadataPolicy = classifyNativeVariable({ name, label, type, typeDisplay });
  const definitionPolicy = definition ? classifyNativeVariable(definition) : { disposition: "denied" };
  const secret =
    metadataPolicy.disposition === "secret" ||
    definitionPolicy.disposition === "secret";
  const fetchAllowed = Boolean(
    definition &&
    !secret &&
    metadataPolicy.disposition === "comparable" &&
    definitionPolicy.disposition === "comparable" &&
    metadataPolicy.comparisonMode === definitionPolicy.comparisonMode
  );
  return {
    optionSysId: snFieldValue(row, "sc_item_option.sys_id"),
    questionId,
    name,
    label,
    type,
    typeDisplay,
    variableSet: snFieldValue(row, prefix + ".variable_set"),
    hiddenType: isHiddenVariableType(type, typeDisplay),
    inactive: snFieldValue(row, prefix + ".active") === "false",
    secret,
    policy: metadataPolicy,
    fetchAllowed,
    valueAvailable: false,
    storedValue: null,
  };
}

/*
 * Two-phase stored read. Phase one intentionally omits every value column;
 * phase two asks sc_item_option for values only for rows positively classified
 * as comparable by both the definition read and the metadata read.
 */
async function readNativeRitmMetadataRows(requestItemSysId) {
  try {
    return {
      rows: await snGetMany(
        "sc_item_option_mtom",
        "request_item=" + requestItemSysId,
        NATIVE_STORED_METADATA_FIELDS,
        NATIVE_STORED_METADATA_LIMIT,
        { displayAll: true, excludeRefLinks: true }
      ),
      failed: false,
    };
  } catch (error) {
    return { rows: [], failed: true };
  }
}

async function fetchNativeRitmStoredValues(
  requestItemSysId,
  definitions,
  definitionReadStatus,
  preloadedRows
) {
  // The reader has already read these to reconcile the definitions against the
  // record's own answers, and reading them twice would ask the same question of
  // the instance for no gain.
  //
  // A FAILED preload is final rather than retried. The caller reconciles against
  // whatever that read returned, so a failure there means the definitions were
  // reconciled against zero answers; retrying here and succeeding would show
  // stored values against definitions the swap was never repaired on -- the
  // pre-reconciliation behaviour returning silently on a transient failure, and
  // the two reads disagreeing is the exact thing the shared read prevents.
  if (preloadedRows && preloadedRows.failed) {
    return {
      storedReadStatus: "failed",
      storedReadError: "Stored variable rows could not be read.",
      metadataRows: [],
    };
  }
  const read = preloadedRows || (await readNativeRitmMetadataRows(requestItemSysId));
  const metadataRows = read.rows;
  if (read.failed) {
    return {
      storedReadStatus: "failed",
      storedReadError: "Stored variable rows could not be read.",
      metadataRows: [],
    };
  }

  const definitionById = new Map();
  definitions.forEach((definition) => {
    if (isSysId(definition.questionId) && !definitionById.has(definition.questionId)) {
      definitionById.set(definition.questionId, definition);
    }
  });
  const metadata = metadataRows.map((row) => nativeStoredMetadataFromRow(row, definitionById));
  const truncated =
    definitionReadStatus === "truncated" ||
    metadataRows.length >= NATIVE_STORED_METADATA_LIMIT;
  if (!metadataRows.length) {
    return {
      storedReadStatus: truncated ? "truncated" : "empty",
      storedReadError: truncated ? "The variable list reached its read limit." : "",
      metadataRows: metadata,
    };
  }
  if (truncated) {
    return {
      storedReadStatus: "truncated",
      storedReadError: "The variable list reached its read limit.",
      metadataRows: metadata,
    };
  }

  const allowedIds = Array.from(
    new Set(
      metadata
        .filter((row) => row.fetchAllowed && isSysId(row.optionSysId))
        .map((row) => row.optionSysId)
    )
  );
  const valuesById = new Map();
  try {
    for (let index = 0; index < allowedIds.length; index += NATIVE_VALUE_BATCH_SIZE) {
      const batch = allowedIds.slice(index, index + NATIVE_VALUE_BATCH_SIZE);
      const valueRows = await snGetMany(
        "sc_item_option",
        "sys_idIN" + batch.join(","),
        "sys_id,value",
        batch.length,
        { excludeRefLinks: true }
      );
      valueRows.forEach((row) => {
        const id = snFieldValue(row, "sys_id");
        if (batch.indexOf(id) >= 0) valuesById.set(id, snFieldValue(row, "value"));
      });
      if (batch.some((id) => !valuesById.has(id))) {
        throw new Error("A requested stored value was inaccessible.");
      }
    }
  } catch (error) {
    return {
      storedReadStatus: "failed",
      storedReadError: "Stored values could not be read.",
      metadataRows: metadata,
    };
  }

  metadata.forEach((row) => {
    if (!row.fetchAllowed || !valuesById.has(row.optionSysId)) return;
    row.storedValue = valuesById.get(row.optionSysId);
    row.valueAvailable = true;
  });
  return { storedReadStatus: "success", storedReadError: "", metadataRows: metadata };
}

/*
 * Multi-row variable sets do not store a value on the question row, so no
 * sc_item_option / question_answer read can ever produce one. Their cells live
 * in sc_multi_row_question_answer, keyed by the owning record (parent_id) and
 * the variable set. Reading them is what turns an MRVS row from "we never
 * looked" into a real stored side.
 */
const NATIVE_MRVS_ANSWER_LIMIT = 1000;

const NATIVE_MRVS_METADATA_FIELDS = [
  "sys_id",
  "parent_id",
  "row_index",
  "variable_set",
  "item_option_new",
  "item_option_new.name",
  "item_option_new.question_text",
  "item_option_new.type",
].join(",");

// Screen one MRVS cell by its own column type. A masked column inside a set is
// still a secret, so the same default-deny rule that guards ordinary variables
// decides whether this cell's id may enter the value request.
function nativeMrvsCellFromRow(row, sourceIndex) {
  const columnName = snFieldValue(row, "item_option_new.name").trim();
  const type = snFieldValue(row, "item_option_new.type");
  const typeDisplay = snFieldDisplay(row, "item_option_new.type") || type;
  const label = snFieldDisplay(row, "item_option_new.question_text") || columnName;
  const policy = classifyNativeVariable({ name: columnName, label, type, typeDisplay });
  const rowIndexText = snFieldValue(row, "row_index").trim();
  const rowIndex = Number(rowIndexText);
  return {
    answerId: snFieldValue(row, "sys_id"),
    setId: snFieldValue(row, "variable_set"),
    columnName,
    label,
    type,
    typeDisplay,
    policy,
    secret: policy.disposition === "secret",
    // row_index is authoritative when present; read order is the only ordering
    // left when it is not, and is kept separately so it cannot masquerade as a
    // real index.
    rowIndex: rowIndexText && Number.isFinite(rowIndex) ? rowIndex : null,
    sourceIndex,
    fetchAllowed: Boolean(
      columnName &&
      isSysId(snFieldValue(row, "sys_id")) &&
      policy.disposition === "comparable" &&
      !NATIVE_PROTOTYPE_COLLISION_NAMES.has(columnName)
    ),
    valueAvailable: false,
    storedValue: null,
  };
}

// Group screened cells into one ordered array of row objects per set, matching
// the shape g_form.getValue() returns for a multi-row variable set. A column
// whose value was withheld is recorded by name rather than silently omitted,
// so the caller can refuse to compare instead of reporting a false difference.
function assembleNativeMrvsSets(cells) {
  const bySet = new Map();
  cells.forEach((cell) => {
    // A cell with no readable set id cannot be attributed to anything, so it
    // is the one case with nowhere to record it.
    if (!isSysId(cell.setId)) return;
    if (!bySet.has(cell.setId)) {
      bySet.set(cell.setId, {
        rows: new Map(),
        withheld: new Set(),
        modes: {},
        indexIncomplete: false,
      });
    }
    const set = bySet.get(cell.setId);
    // A column whose name could not be read is withheld rather than dropped.
    // Dropping it leaves the row short of a key, and the comparison would then
    // treat the missing cell as empty and report a difference — or worse, agree
    // with a live side that is also missing it.
    if (!cell.columnName) {
      set.withheld.add("(unnamed column)");
      return;
    }
    if (!cell.fetchAllowed || !cell.valueAvailable) {
      set.withheld.add(cell.columnName);
      return;
    }
    set.modes[cell.columnName] = cell.policy.comparisonMode || "scalar";
    // row_index is what groups cells into rows. Without it each cell keys on
    // its own source index, which turns one real row of N columns into N
    // single-column rows -- and the comparison would then report those
    // fabricated rows as confident differences against the live set. Read
    // order is not a substitute, so the set is withheld instead.
    if (cell.rowIndex == null) set.indexIncomplete = true;
    const key = cell.rowIndex == null ? "s:" + cell.sourceIndex : "i:" + cell.rowIndex;
    if (!set.rows.has(key)) {
      set.rows.set(key, { rowIndex: cell.rowIndex, sourceIndex: cell.sourceIndex, values: {} });
    }
    const target = set.rows.get(key);
    if (cell.sourceIndex < target.sourceIndex) target.sourceIndex = cell.sourceIndex;
    target.values[cell.columnName] = String(cell.storedValue == null ? "" : cell.storedValue);
  });

  const assembled = new Map();
  bySet.forEach((set, setId) => {
    const ordered = Array.from(set.rows.values()).sort((a, b) => {
      if (a.rowIndex != null && b.rowIndex != null && a.rowIndex !== b.rowIndex) {
        return a.rowIndex - b.rowIndex;
      }
      if (a.rowIndex != null && b.rowIndex == null) return -1;
      if (a.rowIndex == null && b.rowIndex != null) return 1;
      return a.sourceIndex - b.sourceIndex;
    });
    assembled.set(setId, {
      rows: ordered.map((entry) => entry.values),
      withheldColumns: Array.from(set.withheld).sort(),
      indexIncomplete: Boolean(set.indexIncomplete),
      comparisonModes: set.modes,
    });
  });
  return assembled;
}

/*
 * Two-phase MRVS read, matching the ordinary stored read: phase one asks for
 * cell and column identity with no value column, phase two asks the same table
 * for values only for cells whose column type was positively allowlisted.
 */
async function fetchNativeMrvsStoredValues(parentSysId, mrvsSetIds) {
  const setIds = Array.from(new Set((mrvsSetIds || []).filter(isSysId)));
  // Tri-state, not a boolean: "present", "absent" or "unknown". A probe that
  // could not be answered still refuses, but it may not be reported as having
  // found rows -- that would assert something about this record's storage that
  // no read established. The name carries no "present" so a caller cannot treat
  // it as a boolean by accident and silently turn "unknown" into "yes".
  let detachedMrvsRows = "absent";
  const withoutValues = (status, error) => ({
    mrvsReadStatus: status,
    mrvsReadError: error || "",
    mrvsValuesBySetId: new Map(),
    detachedMrvsRows,
  });
  if (!isSysId(parentSysId) || !setIds.length) return withoutValues("skipped", "");

  // Does this record hold rows under a set the catalog item no longer attaches?
  // An item's attached sets change, and a record answered before such a change
  // stores its rows under the old set; without knowing that, a set with no rows
  // is indistinguishable from a record with none, and the panel compares zero
  // stored rows against a populated form -- a difference manufactured by the
  // query.
  //
  // Only the yes/no matters, never which sets or how many, so this is a bounded
  // existence probe. It used to be a widened `parent_id=X` metadata read whose
  // rows were filtered afterwards, which let detached cells consume the row cap:
  // one record with enough of them truncated the read and refused EVERY set on
  // the record over rows that were never going to be read.
  //
  // `NOT IN` verified live: on a record holding 44 rows across two sets, IN the
  // first returned 26, NOT IN the first returned 18, NOT IN both returned 0, and
  // NOT IN an unrelated id returned all 44 -- so the condition is applied rather
  // than silently ignored.
  try {
    const detachedProbe = await snGetMany(
      "sc_multi_row_question_answer",
      "parent_id=" + parentSysId + "^variable_setNOT IN" + setIds.join(","),
      "sys_id",
      1,
      { excludeRefLinks: true }
    );
    detachedMrvsRows = detachedProbe.length > 0 ? "present" : "absent";
  } catch (error) {
    // Unknown refuses exactly as "present" does -- a set with no stored rows
    // declines to compare rather than reporting a difference it cannot rule out
    // having invented -- but it says so in its own words, because no read
    // established that this record holds detached rows.
    detachedMrvsRows = "unknown";
  }

  let metadataRows;
  try {
    metadataRows = await snGetMany(
      "sc_multi_row_question_answer",
      "parent_id=" + parentSysId + "^variable_setIN" + setIds.join(","),
      NATIVE_MRVS_METADATA_FIELDS,
      NATIVE_MRVS_ANSWER_LIMIT,
      { displayAll: true, excludeRefLinks: true }
    );
  } catch (error) {
    return withoutValues("failed", "Multi-row variable set rows could not be read.");
  }
  if (!metadataRows.length) return withoutValues("empty", "");
  if (metadataRows.length >= NATIVE_MRVS_ANSWER_LIMIT) {
    return withoutValues("truncated", "The multi-row answer list reached its read limit.");
  }

  const enumerated = new Set(setIds);
  // The query already restricts this, but an ignored server condition returns
  // unrelated rows rather than an error, so the set is re-checked here too.
  const cells = metadataRows
    .map((row, index) => nativeMrvsCellFromRow(row, index))
    .filter((cell) => enumerated.has(cell.setId));
  const allowedIds = Array.from(
    new Set(cells.filter((cell) => cell.fetchAllowed).map((cell) => cell.answerId))
  );
  const valuesById = new Map();
  try {
    for (let index = 0; index < allowedIds.length; index += NATIVE_VALUE_BATCH_SIZE) {
      const batch = allowedIds.slice(index, index + NATIVE_VALUE_BATCH_SIZE);
      const valueRows = await snGetMany(
        "sc_multi_row_question_answer",
        "sys_idIN" + batch.join(","),
        "sys_id,value",
        batch.length,
        { excludeRefLinks: true }
      );
      valueRows.forEach((row) => {
        const answerId = snFieldValue(row, "sys_id");
        if (batch.indexOf(answerId) >= 0) valuesById.set(answerId, snFieldValue(row, "value"));
      });
      if (batch.some((answerId) => !valuesById.has(answerId))) {
        throw new Error("A requested multi-row value was inaccessible.");
      }
    }
  } catch (error) {
    return withoutValues("failed", "Multi-row variable set values could not be read.");
  }

  cells.forEach((cell) => {
    if (!cell.fetchAllowed || !valuesById.has(cell.answerId)) return;
    cell.storedValue = valuesById.get(cell.answerId);
    cell.valueAvailable = true;
  });
  return {
    mrvsReadStatus: "success",
    mrvsReadError: "",
    mrvsValuesBySetId: assembleNativeMrvsSets(cells),
    detachedMrvsRows,
  };
}

/*
 * The column names this variable set actually defines. Binding a row's keys to
 * them is what ties an array of objects to THIS set rather than to any array of
 * objects a form might hand back.
 */
function nativeMrvsColumnNameSet(definition) {
  return new Set(
    (Array.isArray(definition && definition.mrvsColumnTypes)
      ? definition.mrvsColumnTypes
      : []
    ).map((column) => column && column.name).filter(Boolean)
  );
}

/*
 * Is this parsed value a comparable multi-row shape: an array of plain objects
 * whose every cell is a string and whose every key is one of the set's own
 * columns?
 *
 * Representation-agnostic on purpose, so it applies on every surface without
 * transferring any surface's per-type evidence. It is a precondition for the
 * comparison itself being meaningful rather than a claim about a component: a
 * number, a null or a nested object reaching the comparison stringifies to
 * something like "[object Object]" and reports a difference that says nothing.
 * An unknown key means the form and the enumerated definition disagree, which
 * is a real inconsistency and refused rather than compared.
 *
 * An empty column set refuses everything. It used to pass the key check, which
 * was an allow-by-default clause inside a deny-by-default validator; nothing
 * reaches it today because a live read is only requested for a set whose named
 * columns were all resolved, and it should stay unreachable rather than become
 * the one hole in the rule.
 */
function nativeMrvsRowsWellFormed(rows, columnNames) {
  const columns = columnNames || new Set();
  return (
    Array.isArray(rows) &&
    rows.every((entry) => (
      entry &&
      typeof entry === "object" &&
      !Array.isArray(entry) &&
      Object.keys(entry).every((key) => (
        typeof entry[key] === "string" && columns.has(key)
      ))
    ))
  );
}

function parseNativeMrvsRows(raw) {
  const text = String(raw == null ? "" : raw).trim();
  if (!text) return [];
  try {
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? parsed : null;
  } catch (error) {
    return null;
  }
}

/*
 * Compare two multi-row values structurally. g_form emits object keys in form
 * order and the reassembled stored side emits them in read order, so a raw
 * string compare reports a difference between identical data. Row order is
 * meaningful and is kept; key order is not and is ignored. A key present on one
 * side only is compared as an empty string, since an absent cell and an empty
 * cell mean the same thing in a multi-row set.
 */
function nativeMrvsValuesEqual(storedRows, liveRows, comparisonModes) {
  if (!Array.isArray(storedRows) || !Array.isArray(liveRows)) return false;
  if (storedRows.length !== liveRows.length) return false;
  const modes = comparisonModes || {};
  for (let index = 0; index < storedRows.length; index += 1) {
    const stored = storedRows[index] || {};
    const live = liveRows[index] || {};
    if (!stored || typeof stored !== "object" || !live || typeof live !== "object") return false;
    const keys = new Set([...Object.keys(stored), ...Object.keys(live)]);
    for (const key of keys) {
      if (!nativeValuesEqual(stored[key], live[key], modes[key] || "scalar")) return false;
    }
  }
  return true;
}

const NATIVE_PRODUCER_METADATA_FIELDS = [
  "sys_id",
  "table_name",
  "table_sys_id",
  "document",
  "question",
  "question.active",
  "question.name",
  "question.question_text",
  "question.type",
  "question.order",
  "question.variable_set",
  "question.reference",
  "question.lookup_table",
  "question.list_table",
  "question.cat_item",
].join(",");

function nativeProducerDefinitionFromRow(row, sourceIndex) {
  const type = snFieldValue(row, "question.type");
  const typeDisplay = snFieldDisplay(row, "question.type") || type;
  const name = snFieldValue(row, "question.name").trim();
  const label = snFieldDisplay(row, "question.question_text") || name || "Unnamed variable";
  const policy = nativeTypePolicy(type, typeDisplay);
  return {
    name,
    label,
    type,
    typeDisplay,
    variableSet: snFieldValue(row, "question.variable_set"),
    setName: "",
    questionId: snFieldValue(row, "question"),
    hiddenType: isHiddenVariableType(type, typeDisplay),
    isMrvs: policy.disposition === "mrvs",
    inactive: snFieldValue(row, "question.active") === "false",
    sourceIndex,
  };
}

function nativeProducerMetadataFromRow(row, definition, options) {
  const opts = options || {};
  const rowDefinition = nativeProducerDefinitionFromRow(row, -1);
  const metadataPolicy = classifyNativeVariable(rowDefinition);
  const definitionPolicy = definition
    ? classifyNativeVariable(definition)
    : opts.requireDefinition
      ? { disposition: "denied" }
      : metadataPolicy;
  const isMrvsChild = Boolean(
    rowDefinition.variableSet &&
    opts.mrvsSetIds &&
    opts.mrvsSetIds.has(rowDefinition.variableSet)
  );
  const secret =
    metadataPolicy.disposition === "secret" ||
    definitionPolicy.disposition === "secret";
  return {
    optionSysId: snFieldValue(row, "sys_id"),
    questionId: rowDefinition.questionId,
    name: rowDefinition.name,
    type: rowDefinition.type,
    typeDisplay: rowDefinition.typeDisplay,
    secret,
    policy: isMrvsChild ? { disposition: "mrvs" } : metadataPolicy,
    fetchAllowed: Boolean(
      !secret &&
      !isMrvsChild &&
      isSysId(rowDefinition.questionId) &&
      metadataPolicy.disposition === "comparable" &&
      definitionPolicy.disposition === "comparable" &&
      metadataPolicy.comparisonMode === definitionPolicy.comparisonMode
    ),
    valueAvailable: false,
    storedValue: null,
  };
}

function consolidateProducerAnswerDefinitions(answerDefinitions, setMeta) {
  const definitions = [];
  answerDefinitions.forEach((definition) => {
    if (isPanelOmittedVariableType(definition.type, definition.typeDisplay)) return;
    const info = setMeta.get(definition.variableSet);
    if (info && info.isMrvs) return;
    definitions.push(Object.assign({}, definition, {
      setName: (info && info.title) || definition.setName || "",
      sourceIndex: definitions.length,
    }));
  });
  setMeta.forEach((info) => {
    if (!info.isMrvs) return;
    const name = String(info.internalName || info.name || "").trim();
    definitions.push({
      name,
      label: info.title || name || "Multi-Row Variable Set",
      type: "34",
      typeDisplay: "Multi-Row Variable Set",
      variableSet: info.id,
      setName: info.title || "",
      questionId: info.id,
      hiddenType: false,
      isMrvs: true,
      // Answers-only enumeration never reads the set's column definitions, so
      // neither the safety rule nor the column types can be established here.
      mrvsColumnsSafe: false,
      mrvsColumnTypes: null,
      sourceIndex: definitions.length,
    });
  });
  return definitions;
}

/*
 * Reconcile the catalog item's definition list with the record's own answers.
 *
 * The item is enumerated at all because it lists variables this record never
 * answered, which is worth showing. But an item's attached variable sets change
 * over time, and a record answered before such a change holds answers against
 * the OLD question rows while the item now defines new ones carrying the same
 * names. Observed live: an item attaching a 2024 commodities set, while a 2025
 * case answered — and the form still binds — a different set's questions of
 * exactly those names.
 *
 * The catalog-derived definition is then wrong about this record in the one way
 * that matters, its question id. Storage holds nothing under that id, so the
 * row reads "no stored row exists" for a variable the record plainly answered;
 * and the Workspace live read asks the form for an id the form does not have,
 * which refuses the entire snapshot and empties the panel.
 *
 * The record's own answer is the better authority: it is this record's data,
 * and it is the question the form is actually bound to. So where exactly one
 * unanswered catalog definition and exactly one answer share a name, the answer
 * wins, and the row says so.
 *
 * Deliberately narrow. A catalog definition whose own id IS answered is left
 * alone, so a genuine duplicate name still reaches the duplicate-name guard
 * instead of being silently resolved here. Multi-row parents are never
 * substituted: they are keyed by variable set, not by an answer row.
 */
/*
 * The request-item reader has no separate answer list: its definitions come
 * from the catalog item and its stored rows are matched to them by question id.
 * These are the same answers in definition shape, so the one reconciler serves
 * both readers -- the swap it repairs is a property of catalog items, not of
 * whichever table stores the values.
 */
function nativeAnswerDefinitionsFromStoredRows(metadataRows) {
  return (metadataRows || [])
    .filter((row) => row && row.name && isSysId(row.questionId))
    .map((row, index) => ({
      name: row.name,
      label: row.label || row.name,
      type: row.type,
      typeDisplay: row.typeDisplay,
      variableSet: row.variableSet || "",
      setName: "",
      questionId: row.questionId,
      // Both computed, never assumed. A substituted definition replaces the
      // catalog one wholesale, so hardcoding these put a Hidden variable in the
      // absent bucket and dropped a retired variable's inactive state -- both of
      // which the producer reader derives from the same two fields.
      hiddenType: isHiddenVariableType(row.type, row.typeDisplay),
      inactive: Boolean(row.inactive),
      isMrvs: false,
      sourceIndex: index,
    }));
}

function reconcileProducerDefinitionsWithAnswers(definitions, answerDefinitions, setMeta) {
  const list = Array.isArray(definitions) ? definitions : [];
  const answers = Array.isArray(answerDefinitions) ? answerDefinitions : [];
  const sets = setMeta || new Map();
  const answeredIds = new Set(
    answers.map((answer) => answer && answer.questionId).filter(isSysId)
  );
  const answersByName = new Map();
  answers.forEach((answer) => {
    if (!answer || !answer.name || !isSysId(answer.questionId)) return;
    // A named set the map cannot identify is refused rather than assumed
    // ordinary: the multi-row check below is what keeps a set's child answer
    // from substituting a plain variable, and it can only speak for sets it
    // knows. A blank variable set is a direct variable and needs no entry.
    if (isSysId(answer.variableSet) && !sets.has(answer.variableSet)) return;
    const info = sets.get(answer.variableSet);
    if (info && info.isMrvs) return;
    if (!answersByName.has(answer.name)) answersByName.set(answer.name, []);
    answersByName.get(answer.name).push(answer);
  });
  const nameCounts = new Map();
  list.forEach((definition) => {
    if (!definition || !definition.name) return;
    nameCounts.set(definition.name, (nameCounts.get(definition.name) || 0) + 1);
  });

  return list
    .map((definition) => {
      if (!definition || definition.isMrvs || !definition.name) return definition;
      if (answeredIds.has(definition.questionId)) return definition;
      if ((nameCounts.get(definition.name) || 0) !== 1) return definition;
      const candidates = answersByName.get(definition.name) || [];
      if (candidates.length !== 1) return definition;
      const answer = candidates[0];
      if (answer.questionId === definition.questionId) return definition;
      const info = sets.get(answer.variableSet);
      return Object.assign({}, answer, {
        // The answer's own set, never the stale one the catalog list named.
        setName: (info && info.title) || "",
        sourceIndex: definition.sourceIndex,
        definitionFromAnswer: true,
      });
    })
    .filter((definition) => !(
      definition &&
      definition.definitionFromAnswer &&
      isPanelOmittedVariableType(definition.type, definition.typeDisplay)
    ));
}

/* Record-producer targets store answers directly in question_answer. The first
 * read asks only for answer identity and question metadata. Values are fetched
 * in explicit batches from the same table only for positively allowlisted
 * rows, so masked, unknown, missing-definition, structural, and MRVS values
 * never cross the Table API message boundary. */
async function fetchNativeProducerRecordData(table, recordSysId) {
  if (!/^[a-z][a-z0-9_]*$/.test(String(table || "")) || !isSysId(recordSysId)) {
    throw new Error("The classic record identity was not safe to query.");
  }

  const metadataRows = await snGetMany(
    "question_answer",
    "table_sys_id=" + recordSysId + "^table_name=" + table,
    NATIVE_PRODUCER_METADATA_FIELDS,
    NATIVE_STORED_METADATA_LIMIT,
    { displayAll: true, excludeRefLinks: true }
  );
  const answerDefinitions = metadataRows.map((row, index) =>
    nativeProducerDefinitionFromRow(row, index)
  );
  const answerSetIds = Array.from(new Set(
    answerDefinitions.map((definition) => definition.variableSet).filter(isSysId)
  ));

  if (!metadataRows.length) {
    return {
      recordProducerFound: false,
      definitions: [],
      setCount: 0,
      definitionEnumerationStatus: "unavailable",
      storedReadStatus: "empty",
      storedReadError: "",
      metadataRows: [],
    };
  }
  if (metadataRows.length >= NATIVE_STORED_METADATA_LIMIT) {
    const metadata = metadataRows.map((row, index) =>
      nativeProducerMetadataFromRow(row, answerDefinitions[index])
    );
    return {
      recordProducerFound: true,
      definitions: answerDefinitions,
      setCount: answerSetIds.length,
      definitionEnumerationStatus: "truncated",
      storedReadStatus: "truncated",
      storedReadError: "The record producer answer list reached its read limit.",
      metadataRows: metadata,
    };
  }

  let setMeta;
  try {
    setMeta = await fetchNativeVariableSetMeta(answerSetIds);
  } catch (error) {
    const metadata = metadataRows.map((row, index) =>
      nativeProducerMetadataFromRow(row, answerDefinitions[index], {
        requireDefinition: true,
        mrvsSetIds: new Set(answerSetIds),
      })
    );
    return {
      recordProducerFound: true,
      definitions: answerDefinitions,
      setCount: answerSetIds.length,
      definitionEnumerationStatus: "failed",
      storedReadStatus: "failed",
      storedReadError: "Variable-set definitions could not be read. No stored values were fetched.",
      metadataRows: metadata,
    };
  }

  const catalogItemCandidates = Array.from(new Set(
    metadataRows.map((row) => snFieldValue(row, "question.cat_item")).filter(isSysId)
  ));
  let definitions = consolidateProducerAnswerDefinitions(answerDefinitions, setMeta);
  let setCount = answerSetIds.length;
  let definitionEnumerationStatus = "answers-only";
  let definitionReadStatus = "success";
  let mrvsSetIds = new Set(
    Array.from(setMeta.values()).filter((info) => info.isMrvs).map((info) => info.id)
  );

  if (catalogItemCandidates.length === 1) {
    let definitionResult;
    try {
      definitionResult = await fetchNativeCatalogItemVariableDefinitions(catalogItemCandidates[0]);
    } catch (error) {
      const metadata = metadataRows.map((row) =>
        nativeProducerMetadataFromRow(row, null, {
          requireDefinition: true,
          mrvsSetIds,
        })
      );
      return {
        recordProducerFound: true,
        definitions,
        setCount,
        definitionEnumerationStatus: "failed",
        storedReadStatus: "failed",
        storedReadError: "Record producer definitions could not be read. No stored values were fetched.",
        metadataRows: metadata,
      };
    }
    definitions = definitionResult.definitions;
    setCount = definitionResult.setCount;
    definitionReadStatus = definitionResult.definitionReadStatus;
    mrvsSetIds = new Set(definitionResult.mrvsSetIds || []);
    definitionEnumerationStatus =
      definitionReadStatus === "truncated" ? "truncated" : "success";
    // The item's list is authoritative about which variables exist; this
    // record's answers are authoritative about which question each of its own
    // values belongs to.
    definitions = reconcileProducerDefinitionsWithAnswers(
      definitions,
      answerDefinitions,
      setMeta
    );
  }

  const definitionById = new Map();
  definitions.forEach((definition) => {
    if (isSysId(definition.questionId) && !definitionById.has(definition.questionId)) {
      definitionById.set(definition.questionId, definition);
    }
  });
  const requireDefinition = definitionEnumerationStatus === "success";
  const metadata = metadataRows.map((row) =>
    nativeProducerMetadataFromRow(row, definitionById.get(snFieldValue(row, "question")), {
      requireDefinition,
      mrvsSetIds,
    })
  );

  if (definitionReadStatus === "truncated") {
    return {
      recordProducerFound: true,
      definitions,
      setCount,
      definitionEnumerationStatus,
      storedReadStatus: "truncated",
      storedReadError: "The record producer definition list reached its read limit.",
      metadataRows: metadata,
    };
  }

  const allowedIds = Array.from(
    new Set(
      metadata
        .filter((row) => row.fetchAllowed && isSysId(row.optionSysId))
        .map((row) => row.optionSysId)
    )
  );
  const valuesById = new Map();
  try {
    for (let index = 0; index < allowedIds.length; index += NATIVE_VALUE_BATCH_SIZE) {
      const batch = allowedIds.slice(index, index + NATIVE_VALUE_BATCH_SIZE);
      const valueRows = await snGetMany(
        "question_answer",
        "sys_idIN" + batch.join(","),
        "sys_id,value",
        batch.length,
        { excludeRefLinks: true }
      );
      valueRows.forEach((row) => {
        const answerId = snFieldValue(row, "sys_id");
        if (batch.indexOf(answerId) >= 0) {
          valuesById.set(answerId, snFieldValue(row, "value"));
        }
      });
      if (batch.some((answerId) => !valuesById.has(answerId))) {
        throw new Error("A requested record producer value was inaccessible.");
      }
    }
  } catch (error) {
    return {
      recordProducerFound: true,
      definitions,
      setCount,
      definitionEnumerationStatus,
      storedReadStatus: "failed",
      storedReadError: "Stored record producer values could not be read.",
      metadataRows: metadata,
    };
  }

  metadata.forEach((row) => {
    if (!row.fetchAllowed || !valuesById.has(row.optionSysId)) return;
    row.storedValue = valuesById.get(row.optionSysId);
    row.valueAvailable = true;
  });
  // A producer-backed record owns its multi-row answers directly: parent_id is
  // the target record, not an intermediate request item.
  const mrvsResult = await fetchNativeMrvsStoredValues(
    recordSysId,
    Array.from(mrvsSetIds)
  );
  applyNativeMrvsLiveReadPolicy(definitions, mrvsResult);
  return Object.assign({
    recordProducerFound: true,
    definitions,
    setCount,
    definitionEnumerationStatus,
    storedReadStatus: "success",
    storedReadError: "",
    metadataRows: metadata,
  }, mrvsResult);
}

async function fetchNativeRitmRecordData(requestItemSysId) {
  const ritmRows = await snGetMany(
    "sc_req_item",
    "sys_id=" + requestItemSysId,
    "cat_item",
    2,
    { excludeRefLinks: true }
  );
  if (ritmRows.length !== 1) throw new Error("The current RITM could not be read.");
  const catalogItemSysId = snFieldValue(ritmRows[0], "cat_item");
  if (!isSysId(catalogItemSysId)) throw new Error("The current RITM has no readable catalog item.");

  const definitionResult = await fetchNativeCatalogItemVariableDefinitions(catalogItemSysId);

  // The item says which variables exist; this record's own answers say which
  // question each of its values belongs to. Where an item has swapped a
  // variable set since the record was created, those disagree, and without
  // this the row reports a variable the record plainly answered as unstored --
  // and the Workspace live read asks the form for an id it does not have,
  // which empties the panel.
  const metadataRead = await readNativeRitmMetadataRows(requestItemSysId);
  const answerDefinitions = nativeAnswerDefinitionsFromStoredRows(
    metadataRead.rows.map((row) => nativeStoredMetadataFromRow(row, new Map()))
  );
  const ritmSetMeta = new Map();
  (definitionResult.mrvsSetIds || []).forEach((setId) => {
    if (isSysId(setId)) ritmSetMeta.set(setId, { id: setId, isMrvs: true, title: "" });
  });
  definitionResult.definitions.forEach((definition) => {
    if (!definition || !isSysId(definition.variableSet)) return;
    if (ritmSetMeta.has(definition.variableSet)) return;
    ritmSetMeta.set(definition.variableSet, {
      id: definition.variableSet,
      isMrvs: false,
      title: definition.setName || "",
    });
  });
  // The map so far describes the sets the ITEM attaches, but the swap this
  // reconciler repairs is precisely a set the item no longer attaches -- so an
  // answer stored under one is a set the map has never heard of, and its
  // multi-row nature is unknowable from the item alone. The producer reader
  // does not have this gap because it reads metadata for every set its own
  // answers name; this closes it the same way. It also supplies the set title
  // that a substituted row would otherwise leave blank.
  //
  // An unresolved set stays absent from the map, and the reconciler refuses to
  // substitute from a set it cannot identify.
  const unknownAnswerSetIds = Array.from(new Set(
    answerDefinitions
      .map((answer) => answer.variableSet)
      .filter((setId) => isSysId(setId) && !ritmSetMeta.has(setId))
  ));
  if (unknownAnswerSetIds.length) {
    try {
      (await fetchNativeVariableSetMeta(unknownAnswerSetIds)).forEach((info, setId) => {
        ritmSetMeta.set(setId, info);
      });
    } catch (error) {
      /* Left absent on purpose: unidentifiable, therefore not substitutable. */
    }
  }
  // A truncated answer read cannot support reconciliation: the answer that
  // would resolve a name may be one of the rows past the cap, and "exactly one
  // answer shares this name" is then a statement about a partial list. The
  // producer reader returns before reconciling for the same reason.
  const answersTruncated =
    metadataRead.rows.length >= NATIVE_STORED_METADATA_LIMIT;
  if (!metadataRead.failed && !answersTruncated) {
    definitionResult.definitions = reconcileProducerDefinitionsWithAnswers(
      definitionResult.definitions,
      answerDefinitions,
      ritmSetMeta
    );
  }

  const storedResult = await fetchNativeRitmStoredValues(
    requestItemSysId,
    definitionResult.definitions,
    definitionResult.definitionReadStatus,
    metadataRead
  );
  const mrvsResult = await fetchNativeMrvsStoredValues(
    requestItemSysId,
    definitionResult.mrvsSetIds
  );
  applyNativeMrvsLiveReadPolicy(definitionResult.definitions, mrvsResult);
  return Object.assign({}, definitionResult, storedResult, mrvsResult);
}

function nativeVariableBucket(definition, liveResult) {
  const live = liveResult || {};
  if (definition.isMrvs) return { bucket: "mrvs", hidden: false };
  if (definition.hiddenType) return { bucket: "hidden-type", hidden: true };
  if (live.gFormReportedVisible === false) return { bucket: "invisible", hidden: true };
  if (live.gFormReportedVisible === true) return { bucket: "visible", hidden: false };
  if (live.foundEl && live.visible === false) return { bucket: "invisible", hidden: true };
  if (!live.foundEl) return { bucket: "absent", hidden: true };
  return { bucket: "visible", hidden: false };
}

function workspaceVariableBucket(definition, liveResult) {
  const live = liveResult || {};
  if (definition.isMrvs) {
    return { bucket: "mrvs", hidden: null, visibilityState: "unknown" };
  }
  if (definition.hiddenType) {
    return { bucket: "hidden-type", hidden: true, visibilityState: "hidden" };
  }
  if (live.visible === false) {
    return { bucket: "invisible", hidden: true, visibilityState: "hidden" };
  }
  if (live.visible === true) {
    return { bucket: "visible", hidden: false, visibilityState: "visible" };
  }
  return { bucket: "live-unavailable", hidden: null, visibilityState: "unknown" };
}

function nativeUnresolvedZoneReason(zoneSource) {
  if (zoneSource === "no-page-zone") {
    return "The form did not expose its active timezone, so no comparison was run.";
  }
  return "The form timezone could not be resolved, so no comparison was run.";
}

function nativeDateComparisonNote(comparisonMode, storedValue, comparedValue, timeZone, zoneSource) {
  if (comparisonMode === "datetime") {
    return " Stored " + storedValue + " is UTC, which is " + comparedValue +
      (timeZone ? " in the form timezone (" + timeZone + ")" : " in the form timezone") +
      "; that is what was compared with the form.";
  }
  if (comparisonMode === "date") {
    return " Stored " + storedValue + " is the internal date format; the form" +
      " shows the same day in the user date format.";
  }
  return "";
}

function nativeDifferenceReason(storedValue, liveValue) {
  if (String(storedValue) === "" && String(liveValue) !== "") {
    return "Stored value is empty; the live value differs.";
  }
  if (String(storedValue) !== "" && String(liveValue) === "") {
    return "Stored and live values differ; the live value is empty.";
  }
  return "Stored and live values differ.";
}

/*
 * Which cells the comparison found different, judged by the same per-column
 * modes the verdict used. The panel marks exactly these.
 *
 * It cannot re-derive them from the values it renders: a Yes/No or Checkbox
 * column folds "Yes" and "true" into one bucket, so a raw string compare in the
 * panel would paint a changed cell inside a set the comparison called a match.
 */
function nativeMrvsDifferingCells(storedRows, liveRows, comparisonModes) {
  const stored = Array.isArray(storedRows) ? storedRows : [];
  const live = Array.isArray(liveRows) ? liveRows : [];
  const modes = comparisonModes || {};
  const cells = [];
  const rowCount = Math.max(stored.length, live.length);
  for (let index = 0; index < rowCount; index += 1) {
    const storedRow = stored[index];
    const liveRow = live[index];
    const columns = new Set([
      ...Object.keys(storedRow || {}),
      ...Object.keys(liveRow || {}),
    ]);
    columns.forEach((column) => {
      // A row missing from one side differs in every column it has, which is
      // what makes a row-count difference visible cell by cell.
      const differs = !storedRow || !liveRow
        ? true
        : !nativeValuesEqual(storedRow[column], liveRow[column], modes[column] || "scalar");
      if (differs) cells.push({ row: index, column });
    });
  }
  return cells;
}

function nativeMrvsDifferenceReason(storedRows, liveRows) {
  if (storedRows.length !== liveRows.length) {
    return "Stored has " + storedRows.length + " row" +
      (storedRows.length === 1 ? "" : "s") + "; the live form has " +
      liveRows.length + ".";
  }
  return "Stored and live rows differ.";
}

function validWorkspaceCanonicalDate(value, dateTime) {
  const pattern = dateTime
    ? /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/
    : /^(\d{4})-(\d{2})-(\d{2})$/;
  const match = String(value == null ? "" : value).match(pattern);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = dateTime ? Number(match[4]) : 0;
  const minute = dateTime ? Number(match[5]) : 0;
  const second = dateTime ? Number(match[6]) : 0;
  const check = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  return (
    check.getUTCFullYear() === year &&
    check.getUTCMonth() === month - 1 &&
    check.getUTCDate() === day &&
    check.getUTCHours() === hour &&
    check.getUTCMinutes() === minute &&
    check.getUTCSeconds() === second
  );
}

function workspaceLiveValueForComparison(policy, live, timeZone, definition) {
  const source = live || {};
  if (!source.foundEntry) {
    return { ok: false, reason: "Live value unavailable in this Workspace source." };
  }
  if (source.canRead !== true) {
    return {
      ok: false,
      reason: source.canRead === false
        ? "Workspace reports that this variable is not readable."
        : "Workspace did not provide a positive read permission for this variable.",
    };
  }
  if (!source.liveValueAvailable) {
    return {
      ok: false,
      reason: source.valueReadFailed
        ? "The live Workspace value could not be read."
        : "Live value unavailable in this Workspace source.",
    };
  }
  const value = String(source.liveValue);
  const displayAvailable = source.liveDisplayValueAvailable === true;
  const displayValue = displayAvailable ? String(source.liveDisplayValue) : "";
  if (policy.validator === "text-pair") {
    return displayAvailable && value === displayValue
      ? { ok: true, value }
      : { ok: false, reason: "The live Workspace text representation could not be verified." };
  }
  if (policy.validator === "boolean-pair") {
    // Checkbox has a known value domain, unlike free text, so an agreeing pair
    // is not sufficient on its own. An unrecognised future representation must
    // stay "not comparable" rather than fall through to a raw string comparison
    // that would report a difference between states that may be identical.
    // Empty stays comparable: stored empty against a live false is an observed
    // difference the panel is meant to surface, not an unverified shape.
    const recognisedBoolean = value === "" || normalizedNativeBoolean(value) !== null;
    return displayAvailable && value === displayValue && recognisedBoolean
      ? { ok: true, value }
      : { ok: false, reason: "The live Workspace checkbox representation could not be verified." };
  }
  if (policy.validator === "choice-pair") {
    // Layer 1 exposes the stored choice value through `value` and the rendered
    // label through `displayValue`. They may be equal, label-different, or even
    // whitespace-different, so the display string proves only the observed pair
    // shape; it is never substituted for the raw value being compared.
    return displayAvailable
      ? { ok: true, value }
      : { ok: false, reason: "The live Workspace choice representation could not be verified." };
  }
  if (policy.validator === "sys-id") {
    return value === "" || isSysId(value)
      ? { ok: true, value }
      : { ok: false, reason: "The live Workspace reference representation could not be verified." };
  }
  if (policy.validator === "sys-id-list") {
    const members = value === ""
      ? []
      : value.split(",").map((part) => part.trim()).filter(Boolean);
    return members.every(isSysId)
      ? { ok: true, value }
      : { ok: false, reason: "The live Workspace list representation could not be verified." };
  }
  if (policy.validator === "mrvs-pair") {
    // The Workspace form exposes a multi-row set as one container entry whose
    // raw value is the JSON row array and whose displayValue is the SAME array
    // with display labels substituted. Requiring both to parse as arrays of
    // plain objects, of equal length, with identical column names row for row,
    // is what separates that verified shape from any other JSON a future
    // component might put behind this key. Only the raw array is compared.
    //
    // Every observed cell was a string, and every key was one of the set's own
    // columns. Both are required rather than assumed: a number, null or a
    // nested object would otherwise reach the comparison, where a nested object
    // stringifies to "[object Object]" and reports a difference that says
    // nothing. Binding the keys to this set's columns is what ties the array to
    // this variable set rather than to any array of objects.
    const columnNames = nativeMrvsColumnNameSet(definition);
    const liveRows = parseNativeMrvsRows(value);
    const displayRows = displayAvailable ? parseNativeMrvsRows(displayValue) : null;
    const plainRows = (rows) => nativeMrvsRowsWellFormed(rows, columnNames);
    if (
      !plainRows(liveRows) ||
      !plainRows(displayRows) ||
      liveRows.length !== displayRows.length ||
      liveRows.some((entry, index) => {
        const liveKeys = Object.keys(entry).sort();
        const displayKeys = Object.keys(displayRows[index]).sort();
        return (
          liveKeys.length !== displayKeys.length ||
          liveKeys.some((key, keyIndex) => key !== displayKeys[keyIndex])
        );
      })
    ) {
      return {
        ok: false,
        reason: "The live Workspace multi-row representation could not be verified.",
      };
    }
    return { ok: true, value };
  }
  if (policy.validator === "date-pair") {
    if (value === "" && displayAvailable && displayValue === "") {
      return { ok: true, value: "" };
    }
    return (
      validWorkspaceCanonicalDate(value, false) &&
      source.liveDateNormalised === true &&
      source.liveDateValue === value
    )
      ? { ok: true, value }
      : { ok: false, reason: "The live Workspace date representation could not be verified." };
  }
  if (policy.validator === "datetime-pair") {
    if (value === "" && displayAvailable && displayValue === "") {
      return { ok: true, value: "" };
    }
    const displayedForRaw = nativeStoredDateTimeInZone(value, timeZone);
    return (
      validWorkspaceCanonicalDate(value, true) &&
      source.liveDateNormalised === true &&
      displayedForRaw &&
      displayedForRaw === source.liveDateValue
    )
      ? { ok: true, value }
      : { ok: false, reason: "The live Workspace Date/Time representation could not be verified." };
  }
  return { ok: false, reason: "The Workspace live representation is not verified." };
}

function buildNativeVariableRows(definitions, storedResult, liveResults, options) {
  const opts = options || {};
  const userTimeZone = opts.timeZone || "";
  const zoneSource = opts.zoneSource || "";
  const workspaceMode = Boolean(opts.workspace);
  // A record-producer-backed classic form does not manage its catalog variables
  // as g_form fields, so neither visibility source can speak for them. Measured
  // on one such record: getFieldNames is undefined, isVisible answered false for
  // all 115 variables, and the element the reader measures is an <item> wrapper
  // that is display:inline and always 0x0 -- so every variable was reported
  // "Hidden by policy/script" while the form was plainly showing them. The
  // record kind is a structural fact rather than a guess about the page, which
  // is why it decides this and an aggregate "nothing looked visible" test does
  // not: on this very record one multi-row parent did measure visible, which
  // silently disarmed such a test.
  const visibilityUnknowable = !workspaceMode && opts.recordKind === "producer";
  const workspaceSurface = String(opts.workspaceSurfaceKey || "");
  const policyResolver = workspaceMode
    ? (definition) => classifyWorkspaceVariable(definition, workspaceSurface)
    : classifyNativeVariable;
  const visibilityResolver = workspaceMode
    ? workspaceVariableBucket
    : (definition, live) => (
      visibilityUnknowable && !definition.isMrvs
        // visibilityState is explicit, never left to the row builder's
        // fallback: that reads `hidden ? "hidden" : "visible"`, so a null
        // hidden silently became "visible" and the panel's header count and
        // Visible filter both claimed these rows were visible while their own
        // badge said the visibility was unknown.
        ? { bucket: "visibility-unknown", hidden: null, visibilityState: "unknown" }
        : nativeVariableBucket(definition, live)
    );
  const duplicateNames = nativeDuplicateNameSet(
    definitions,
    storedResult.metadataRows
  );

  return (definitions || []).map((definition) => {
    const storedMatches = (storedResult.metadataRows || []).filter(
      (row) => row.questionId && row.questionId === definition.questionId
    );
    const live = (liveResults || []).find(
      (entry) =>
        entry &&
        entry.questionId === definition.questionId &&
        entry.name === definition.name
    ) || {};
    const visibility = visibilityResolver(definition, live);
    const policy = policyResolver(definition);
    const duplicateName = Boolean(
      definition.name && duplicateNames.has(definition.name)
    );
    // Exactly what the request builder for this world decided, so the panel can
    // never describe a read it did not make.
    const liveReadRequested = workspaceMode
      ? workspaceLiveReadRequested(definition, policy, duplicateName)
      : nativeLiveReadRequested(definition, policy, duplicateName);
    const storedPresent = storedMatches.length > 0;
    const stored = storedMatches.length === 1 ? storedMatches[0] : null;
    const secret = policy.disposition === "secret" || storedMatches.some((row) => row.secret);
    // A multi-row set stores nothing on its own question row, so storedMatches
    // is empty for it by construction. Its stored side comes from the separate
    // sc_multi_row_question_answer read instead.
    const isMrvsRow = Boolean(definition.isMrvs || policy.disposition === "mrvs");
    const isDateMode =
      policy.comparisonMode === "date" || policy.comparisonMode === "datetime";
    const mrvsStatus = storedResult.mrvsReadStatus || "skipped";
    const mrvsSet =
      isMrvsRow && storedResult.mrvsValuesBySetId
        ? storedResult.mrvsValuesBySetId.get(definition.variableSet)
        : null;
    const row = {
      mode: "native",
      name: definition.name,
      label: definition.label,
      type: definition.typeDisplay || definition.type,
      setName: definition.setName || "",
      isMrvs: isMrvsRow,
      inactive: Boolean(definition.inactive),
      bucket: visibility.bucket,
      hidden: visibility.hidden,
      visibilityState: visibility.visibilityState ||
        (visibility.hidden ? "hidden" : "visible"),
      secret,
      workspaceCandidate: false,
      liveLayer: live.liveLayer || null,
      isModified: typeof live.isModified === "boolean" ? live.isModified : null,
      storedPresent,
      // "found" | "absent" | "not-read". storedPresent alone cannot tell a row
      // that is genuinely unstored from one that was never looked up, and
      // rendering both as "(not stored)" states a fact the read never checked.
      storedLookup: "not-read",
      storedRowCount: null,
      liveRowCount: null,
      storedValue: null,
      liveValue: null,
      liveValueAvailable: false,
      comparison: "not-comparable",
      reason: "",
      value: "",
      valueSource: "none",
      gFormReportedVisible:
        live.gFormReportedVisible == null ? null : live.gFormReportedVisible,
    };
    // Exactly the rows workspaceLiveValueRequests asked the form for, so the
    // panel's "all N were checked" can never count a row no read covered.
    row.workspaceCandidate = Boolean(workspaceMode && liveReadRequested && !secret);

    if (!secret && live.liveValueAvailable) {
      row.liveValue = String(live.liveValue == null ? "" : live.liveValue);
      row.liveValueAvailable = true;
      row.value = row.liveValue;
      row.valueSource = "live";
    }
    if (!secret && stored && stored.valueAvailable) {
      row.storedValue = String(stored.storedValue == null ? "" : stored.storedValue);
    }

    const liveMrvsRows = isMrvsRow && row.liveValueAvailable
      ? parseNativeMrvsRows(row.liveValue)
      : null;
    if (Array.isArray(liveMrvsRows)) row.liveRowCount = liveMrvsRows.length;

    if (secret) {
      row.storedLookup = "not-read";
    } else if (isMrvsRow) {
      if (mrvsStatus === "success") {
        const storedMrvsRows = mrvsSet ? mrvsSet.rows : [];
        row.storedLookup = "found";
        row.storedRowCount = storedMrvsRows.length;
        row.storedValue = JSON.stringify(storedMrvsRows);
      } else if (mrvsStatus === "empty") {
        row.storedLookup = "absent";
        row.storedRowCount = 0;
      }
    } else if (
      storedResult.storedReadStatus === "failed" ||
      storedResult.storedReadStatus === "truncated"
    ) {
      row.storedLookup = "not-read";
    } else if (!storedPresent) {
      row.storedLookup = "absent";
    } else if (stored && stored.valueAvailable) {
      row.storedLookup = "found";
    }

    if (secret) {
      row.reason = "Secret value was not read.";
    } else if (isMrvsRow) {
      if (mrvsStatus === "failed" || mrvsStatus === "truncated") {
        row.reason = storedResult.mrvsReadError ||
          "Multi-row variable set values were not read.";
      } else if (mrvsStatus !== "success" && mrvsStatus !== "empty") {
        row.reason = "Multi-row variable set values were not read.";
      } else if (mrvsSet && mrvsSet.withheldColumns.length) {
        // Ahead of the detached branches: a set whose every column was withheld
        // has an entry with zero rows, because assembleNativeMrvsSets creates
        // the entry before the withheld early-return. Judged only on "no rows",
        // such a set on a record that also holds detached rows would say none
        // were found. Rows were found; they were withheld.
        row.reason = "Columns were not read, so no comparison was run: " +
          mrvsSet.withheldColumns.join(", ") + ".";
      } else if (mrvsSet && mrvsSet.indexIncomplete) {
        row.reason = "Stored rows are missing a row index, so they could not be" +
          " grouped and no comparison was run.";
      } else if (
        (!mrvsSet || !mrvsSet.rows.length) &&
        storedResult.detachedMrvsRows === "present"
      ) {
        // This record stores multi-row rows under a set the catalog item does
        // not attach, so "no stored rows" here is a statement about the item's
        // current set list, not about the record. Comparing it against a
        // populated form would report a difference that the read created.
        //
        // Ahead of the empty branch on purpose: the stored read is filtered to
        // the enumerated sets, so a record whose rows are ALL detached reads as
        // empty, which is exactly the case this reason exists to explain.
        row.reason = "No stored rows were found for this set, and this record" +
          " stores multi-row rows under a variable set the catalog item no" +
          " longer attaches, so no comparison was run.";
      } else if (
        (!mrvsSet || !mrvsSet.rows.length) &&
        storedResult.detachedMrvsRows === "unknown"
      ) {
        // Same refusal, different claim. The probe did not answer, so whether
        // this record holds rows under a dropped set is unknown -- and saying it
        // does would assert a fact about storage that no read established.
        row.reason = "No stored rows were found for this set, and the check for" +
          " rows under a variable set the catalog item no longer attaches could" +
          " not be completed, so no comparison was run.";
      } else if (mrvsStatus === "empty") {
        // Zero rows across every enumerated set on this record. That is a real
        // state, but it is also what a wrong parent record would look like, so
        // it is reported rather than compared against a populated live form.
        row.reason = "No multi-row answers are stored for this record.";
      } else if (!liveReadRequested) {
        // Say what actually happened. This row's stored rows are real and its
        // live rows were never asked for, so anything that sounds like an
        // absent or unreadable live value would be a claim about a form that
        // was never tested. This branch must stay ahead of the availability
        // one, which describes a read that did happen.
        row.reason = nativeMrvsNotReadReason(definition, policy, {
          workspaceMode,
          duplicateName,
        });
      } else if (!row.liveValueAvailable) {
        row.reason = definition.liveReadBlockedReason || (live.valueReadFailed
          ? "The live multi-row value could not be read."
          : "No live multi-row value was available.");
      } else if (!Array.isArray(liveMrvsRows)) {
        row.reason = "The live multi-row value was not a readable JSON array.";
      } else {
        // The classic side used to accept any JSON array here, so a cell that
        // was not a string reached the comparison and reported a meaningless
        // "Differs". The shape requirement is representation-agnostic, so it
        // applies on both surfaces without either inheriting the other's
        // per-type evidence; the Workspace validator additionally checks the
        // value/display pair, which is that component's own contract.
        const verified = workspaceMode
          ? workspaceLiveValueForComparison(policy, live, userTimeZone, definition)
          : nativeMrvsRowsWellFormed(liveMrvsRows, nativeMrvsColumnNameSet(definition))
            ? { ok: true, value: row.liveValue }
            : {
              ok: false,
              reason: "The live multi-row rows did not match this set's columns," +
                " so no comparison was run.",
            };
        if (!verified.ok) {
          row.reason = verified.reason;
        } else {
          const storedMrvsRows = mrvsSet ? mrvsSet.rows : [];
          const equal = nativeMrvsValuesEqual(
            storedMrvsRows,
            liveMrvsRows,
            mrvsSet ? mrvsSet.comparisonModes : {}
          );
          row.comparison = equal ? "match" : "differs";
          // Only ever set alongside a verdict, so the panel cannot mark a cell
          // on a row whose sides were never compared.
          row.mrvsCellDiffs = equal
            ? []
            : nativeMrvsDifferingCells(
              storedMrvsRows,
              liveMrvsRows,
              mrvsSet ? mrvsSet.comparisonModes : {}
            );
          row.reason = equal
            ? (workspaceMode
              ? "Stored and live Workspace rows match."
              : "Stored and live rows match.")
            : nativeMrvsDifferenceReason(storedMrvsRows, liveMrvsRows);
        }
      }
    } else if (storedResult.storedReadStatus === "failed") {
      row.reason = "Stored values were unavailable; no comparison was run.";
    } else if (storedResult.storedReadStatus === "truncated") {
      row.reason = "The stored read was truncated; no comparison was run.";
    } else if (!definition.name) {
      row.reason = "The variable has no readable name.";
    } else if (NATIVE_PROTOTYPE_COLLISION_NAMES.has(definition.name)) {
      row.reason = "The variable name collides with the form API prototype.";
    } else if (duplicateName || storedMatches.length > 1) {
      row.reason = "Duplicate variable name; no arbitrary row was selected.";
    } else if (
      !workspaceMode &&
      definition.definitionFromAnswer &&
      live.foundEl === false &&
      row.liveValueAvailable
    ) {
      // The definition came from this record's own answer because the catalog
      // item now defines a different variable of the same name. The classic
      // reader resolves `variables.<name>`, so if the form is bound to the
      // item's NEW question instead, that read returned the new variable's
      // value and comparing it against this record's older answer would report
      // a difference between two different variables. The form not rendering
      // this question id is exactly that case.
      row.reason = "Definition taken from this record's own answer, but the" +
        " form does not render that question, so the live value belongs to a" +
        " different variable of the same name and no comparison was run.";
    } else if (policy.disposition === "structural") {
      row.reason = "Structural variable type has no comparable value.";
    } else if (policy.disposition !== "comparable") {
      row.reason = "Variable type is not verified for comparison.";
    } else if (!storedPresent) {
      row.reason =
        storedResult.storedReadStatus === "empty"
          ? "This record has no stored variable rows."
          : "No stored row exists for this variable.";
    } else if (!stored || !stored.fetchAllowed || !stored.valueAvailable) {
      row.reason = "Stored metadata was not positively classified as comparable.";
    } else if (workspaceMode) {
      const verified = workspaceLiveValueForComparison(policy, live, userTimeZone);
      if (!verified.ok) {
        row.reason = verified.reason;
      } else {
        const equal = nativeValuesEqual(
          row.storedValue,
          verified.value,
          policy.comparisonMode
        );
        row.comparison = equal ? "match" : "differs";
        row.reason = equal
          ? "Stored and live Workspace values match."
          : nativeDifferenceReason(row.storedValue, verified.value);
      }
    } else if (!row.liveValueAvailable) {
      row.reason = live.namespaceUnavailable
        ? "The classic form did not expose catalog variables through the verified variables.* namespace."
        : live.valueReadFailed
          ? "The live form value could not be read."
          : "No live form value was available.";
    } else if (isDateMode && row.liveValue && !live.liveDateNormalised) {
      // An unparsed date is left uncompared: the raw display string and the
      // stored internal value would never match, so comparing them would
      // report a difference that does not exist.
      row.reason = "The live date could not be read in the user date format.";
    } else if (
      policy.comparisonMode === "datetime" &&
      row.storedValue &&
      !nativeStoredDateTimeInZone(row.storedValue, userTimeZone)
    ) {
      row.reason = userTimeZone
        ? "The stored date and time could not be read in the user timezone (" +
          userTimeZone + ")."
        : nativeUnresolvedZoneReason(zoneSource);
    } else {
      const liveForComparison =
        isDateMode && row.liveValue ? live.liveDateValue : row.liveValue;
      const storedForComparison =
        policy.comparisonMode === "datetime" && row.storedValue
          ? nativeStoredDateTimeInZone(row.storedValue, userTimeZone)
          : row.storedValue;
      const equal = nativeValuesEqual(storedForComparison, liveForComparison, policy.comparisonMode);
      row.comparison = equal ? "match" : "differs";
      row.reason = equal ? "Stored and live values match." : nativeDifferenceReason(
        storedForComparison,
        liveForComparison
      );
      if (
        isDateMode &&
        row.storedValue &&
        liveForComparison &&
        (equal || policy.comparisonMode === "datetime")
      ) {
        row.reason += nativeDateComparisonNote(
          policy.comparisonMode,
          row.storedValue,
          storedForComparison,
          userTimeZone,
          zoneSource
        );
      }
    }
    if (definition.definitionFromAnswer && row.reason) {
      row.reason += " Definition taken from this record's own answer: the" +
        " catalog item now defines a different variable with this name.";
    }
    if (row.inactive && row.reason) {
      row.reason = "Inactive variable. " + row.reason;
    }
    return row;
  }).filter((row) => !row.inactive || row.storedPresent);
}

// Build one row per variable, keeping every variable (visible and hidden).
// Visibility is a tag, not a filter: a mis-detected element downgrades a row
// from "visible" to a wrong hidden bucket at worst — it never drops the row.
function buildVariableRows(definitions, perVariableResults) {
  const resultByName = new Map();
  (perVariableResults || []).forEach((entry) => {
    if (entry && entry.name) resultByName.set(entry.name, entry);
  });

  return definitions.map((def) => {
    const domResult = resultByName.get(def.name) || {};
    let bucket;
    let hidden;
    if (def.isMrvs) {
      // A multi-row set renders as a grid, not a single field, so DOM/gForm
      // visibility can't classify it — give it its own bucket, not "hidden".
      bucket = "mrvs";
      hidden = false;
    } else if (def.hiddenType) {
      bucket = "hidden-type";
      hidden = true;
    } else if (domResult.foundEl && domResult.visible === false) {
      bucket = "invisible";
      hidden = true;
    } else if (!domResult.foundEl) {
      bucket = "absent";
      hidden = true;
    } else {
      bucket = "visible";
      hidden = false;
    }

    let value = "";
    let valueSource = "none";
    if (def.secret) {
      value = "[REDACTED]";
      valueSource = "redacted";
    } else if (domResult.liveValueAvailable) {
      value = domResult.liveValue;
      valueSource = "live";
    } else if (def.defaultValue) {
      value = def.defaultValue;
      valueSource = "default";
    }

    return {
      name: def.name,
      label: def.label,
      type: def.typeDisplay,
      setName: def.setName || "",
      isMrvs: Boolean(def.isMrvs),
      bucket,
      hidden,
      secret: def.secret,
      value,
      valueSource,
      gFormReportedVisible:
        domResult.gFormReportedVisible == null ? null : domResult.gFormReportedVisible,
    };
  });
}

// Every way Variable Values opens goes through here. The palette gives focus
// back to the page as it closes, so it closes first: the panel then takes
// focus from that page element, and gives it back to it when the panel closes.
function showVariableValuesPanel(result) {
  closePalette();
  globalThis.SNHiddenVariablesUI.showResults(result);
}

async function showHiddenPortalVariables() {
  const catalogItemSysId = currentCatalogItemDefinitionSysId();
  if (!isSysId(catalogItemSysId)) {
    showToast("Open a Service Portal catalog item first", true);
    return;
  }

  showToast("Reading variable definitions…", false, 6000);
  try {
    const { variables: definitions, setCount } = await fetchCatalogItemVariableDefinitions(
      catalogItemSysId
    );
    if (!definitions.length) {
      showToast("No variables found on this catalog item", true);
      return;
    }

    showToast("Checking " + definitions.length + " variables…", false, 6000);
    const resp = await chrome.runtime.sendMessage({
      type: "GET_HIDDEN_PORTAL_VARIABLES",
      catalogItemSysId,
      variables: definitions,
    });
    if (!resp || !resp.ok) {
      throw new Error((resp && resp.error) || "Couldn't inspect the form.");
    }
    if (!resp.foundForm) {
      showToast("Open a catalog order form first", true);
      return;
    }

    const rows = buildVariableRows(definitions, resp.perVariable);
    showVariableValuesPanel({
      foundForm: resp.foundForm,
      setCount,
      rows,
    });
  } catch (error) {
    showToast(String(error && error.message ? error.message : error), true);
  }
}

async function probeNativeRecordVariables(variables, options) {
  const opts = options || {};
  const resp = await chrome.runtime.sendMessage({
    type: "GET_NATIVE_RECORD_VARIABLES",
    variables: Array.isArray(variables) ? variables : [],
    expectedIdentity: opts.expectedIdentity || null,
    softNoMatchOnFailure: Boolean(opts.softNoMatchOnFailure),
  });
  if (!resp || !resp.ok) {
    throw new Error((resp && resp.error) || "Couldn't inspect the classic form.");
  }
  return resp;
}

async function probeWorkspaceVariableSnapshot(variables) {
  const resp = await chrome.runtime.sendMessage({
    type: "GET_WORKSPACE_VARIABLE_SNAPSHOT",
    variables: Array.isArray(variables) ? variables : [],
  });
  if (!resp || !resp.ok || !resp.snapshot) {
    throw new Error((resp && resp.error) || "Couldn't inspect the Workspace record.");
  }
  return resp.snapshot;
}

function workspaceSnapshotMatchesRoute(snapshot, route) {
  return Boolean(
    snapshot &&
    snapshot.identityStatus === "verified" &&
    snapshot.identity &&
    snapshot.identity.table === route.table &&
    snapshot.identity.sysId === route.sysId &&
    workspaceRecordContextMatches(snapshot.route, route)
  );
}

function workspacePanelCapabilities(panelState) {
  const comparison = panelState === "complete" || panelState === "partial";
  return {
    comparison,
    liveValues: comparison,
    differing: comparison,
    liveVisibility: comparison,
  };
}

function showWorkspaceVariableValuesError(message) {
  showVariableValuesPanel({
    mode: "native",
    recordKind: "workspace",
    panelState: "refused",
    capabilities: workspacePanelCapabilities("refused"),
    foundForm: false,
    setCount: 0,
    storedReadStatus: "failed",
    fatalError: message,
    checkedCount: 0,
    candidateCount: 0,
    uncheckedCount: 0,
    rows: [],
  });
}

/*
 * The two stored readers report definition completeness under different names:
 * the RITM reader enumerates a catalog item and sets `definitionReadStatus`,
 * while the producer reader sets `definitionEnumerationStatus`. Reading only
 * the first left every producer-backed Workspace panel stuck on "partial" even
 * when every candidate had been checked, because the field was undefined.
 *
 * `answers-only` counts as complete here on purpose, and only because of what
 * the panel actually claims: that every listed comparable variable was checked
 * against storage. It never claims to list variables the producer defines but
 * this record never answered. A truncated, failed or unavailable enumeration is
 * a different thing and stays incomplete.
 */
function workspaceDefinitionsComplete(recordData) {
  const data = recordData || {};
  if (typeof data.definitionEnumerationStatus === "string") {
    return (
      data.definitionEnumerationStatus === "success" ||
      data.definitionEnumerationStatus === "answers-only"
    );
  }
  return data.definitionReadStatus === "success";
}

function workspacePanelState(recordData, formStatus, rows) {
  const candidates = (rows || []).filter((row) => row.workspaceCandidate);
  const checked = candidates.filter(
    (row) => row.comparison === "match" || row.comparison === "differs"
  );
  const definitionComplete = workspaceDefinitionsComplete(recordData);
  const storedComplete =
    recordData.storedReadStatus === "success" ||
    recordData.storedReadStatus === "empty";
  let panelState = "partial";
  if (formStatus !== "available") {
    if (!storedComplete) {
      panelState = "stored-unavailable";
    } else {
      panelState = recordData.storedReadStatus === "empty"
        ? "no-editor-empty"
        : "stored-only";
    }
  } else if (definitionComplete && storedComplete && candidates.length === 0) {
    panelState = "no-candidate";
  } else if (
    definitionComplete &&
    storedComplete &&
    candidates.length > 0 &&
    checked.length === candidates.length
  ) {
    panelState = "complete";
  }
  return {
    panelState,
    candidateCount: candidates.length,
    checkedCount: checked.length,
    uncheckedCount: Math.max(0, candidates.length - checked.length),
  };
}

/*
 * One Workspace reader for every allowlisted surface. The route decided which
 * surface this is; `surface.kind` decides only which stored reader owns the
 * record, and `surface.key` keeps the live type policy pinned to the surface
 * that was actually verified. The identity gate, the route recheck and the
 * final-snapshot discard rule are identical for all of them.
 */
async function showWorkspaceVariableValues(route, surface, initialSnapshot) {
  if (!workspaceSnapshotMatchesRoute(initialSnapshot, route)) {
    showWorkspaceVariableValuesError(
      (initialSnapshot && initialSnapshot.identityReason) ||
      "The Workspace record identity could not be verified. Nothing was compared."
    );
    return;
  }

  showToast("Reading stored variable metadata…", false, 6000);
  let recordData;
  try {
    recordData = surface.kind === "producer"
      ? await fetchNativeProducerRecordData(route.table, route.sysId)
      : await fetchNativeRitmRecordData(route.sysId);
  } catch (error) {
    showWorkspaceVariableValuesError(
      "Stored variable metadata could not be read. No values were compared."
    );
    return;
  }
  // A producer-backed table with no matching question_answer rows is not a
  // record this reader can speak for. Say so instead of presenting an empty
  // panel that reads as "this record has no variables".
  if (surface.kind === "producer" && !recordData.recordProducerFound) {
    showWorkspaceVariableValuesError(
      "No record producer variable answers were found for this Workspace record. Nothing was compared."
    );
    return;
  }

  const finalRoute = workspaceRecordContextFromText(location.href);
  if (!workspaceRecordContextMatches(route, finalRoute)) {
    showWorkspaceVariableValuesError(
      "The Workspace route moved while stored values were being read. Nothing was compared."
    );
    return;
  }
  const requests = workspaceLiveValueRequests(
    recordData.definitions,
    surface.key,
    nativeDuplicateNameSet(recordData.definitions, recordData.metadataRows)
  );
  showToast("Reading live Workspace values…", false, 6000);
  const finalSnapshot = await probeWorkspaceVariableSnapshot(requests);
  if (
    !workspaceSnapshotMatchesRoute(finalSnapshot, route) ||
    finalSnapshot.formStatus !== initialSnapshot.formStatus
  ) {
    showWorkspaceVariableValuesError(
      (finalSnapshot && finalSnapshot.identityReason) ||
      "The Workspace form moved while values were being read. Nothing was compared."
    );
    return;
  }

  const rows = buildNativeVariableRows(
    recordData.definitions,
    recordData,
    finalSnapshot.perVariable,
    {
      workspace: true,
      workspaceSurfaceKey: surface.key,
      timeZone: finalSnapshot.timeZone || "",
      zoneSource: finalSnapshot.timeZone ? "page" : "no-page-zone",
    }
  );
  const state = workspacePanelState(recordData, finalSnapshot.formStatus, rows);
  showVariableValuesPanel({
    mode: "native",
    recordKind: "workspace",
    panelState: state.panelState,
    capabilities: workspacePanelCapabilities(state.panelState),
    foundForm: finalSnapshot.formStatus === "available",
    setCount: recordData.setCount,
    storedReadStatus: recordData.storedReadStatus,
    storedReadError: recordData.storedReadError,
    checkedCount: state.checkedCount,
    candidateCount: state.candidateCount,
    uncheckedCount: state.uncheckedCount,
    rows,
  });
}

function showNativeVariableValuesError(message, recordKind) {
  showVariableValuesPanel({
    mode: "native",
    recordKind: recordKind || "record",
    foundForm: false,
    setCount: 0,
    storedReadStatus: "failed",
    fatalError: message,
    rows: [],
  });
}

// True when any definition sharing this name is classified secret.
function nativeNameHoldsSecret(definitions, name) {
  if (!name) return false;
  return (definitions || []).some(
    (definition) =>
      definition.name === name &&
      classifyNativeVariable(definition).disposition === "secret"
  );
}

function nativeLiveValueRequests(definitions, duplicateNames) {
  // A name shared by two definitions, or by two stored rows, is already
  // uncomparable, and g_form resolves it to whichever one it chooses. If either
  // of them is secret, reading "the other one" by that name can surface the
  // secret's value in an ordinary row, so no duplicate name is ever read.
  const duplicates = duplicateNames || nativeDuplicateNameSet(definitions, []);

  return (definitions || []).map((definition) => {
    const policy = classifyNativeVariable(definition);
    const duplicateName = Boolean(
      definition.name && duplicates.has(definition.name)
    );
    const ownSecret = policy.disposition === "secret";
    return {
      name: definition.name,
      fieldName: definition.name ? "variables." + definition.name : "",
      questionId: definition.questionId,
      // A duplicate of a secret is treated as secret itself: the probe must not
      // touch that name at all, not even to ask whether it is visible.
      secret: ownSecret ||
        (duplicateName && nativeNameHoldsSecret(definitions, definition.name)),
      duplicateName,
      dateKind:
        policy.comparisonMode === "date" || policy.comparisonMode === "datetime"
          ? policy.comparisonMode
          : "",
      readValue: nativeLiveReadRequested(definition, policy, duplicateName),
    };
  });
}

function workspaceLiveValueRequests(definitions, surfaceKey, duplicateNames) {
  const list = Array.isArray(definitions) ? definitions : [];
  const duplicates = duplicateNames || nativeDuplicateNameSet(list, []);

  return list.flatMap((definition) => {
    const def = definition || {};
    const policy = classifyWorkspaceVariable(def, surfaceKey);
    const duplicateName = Boolean(def.name && duplicates.has(def.name));
    if (!workspaceLiveReadRequested(def, policy, duplicateName)) {
      return [];
    }
    return [{
      name: def.name,
      fieldName: "variables." + def.name,
      // A multi-row set's question id is its variable set. The Workspace form
      // exposes the set as one container entry under that same id, so the
      // MAIN-world identity gate needs no special case for it.
      questionId: def.questionId,
      type: normalizeVariableType(def.type),
      dateKind:
        policy.comparisonMode === "date" || policy.comparisonMode === "datetime"
          ? policy.comparisonMode
          : "",
      // May a real JavaScript boolean be accepted as this entry's value?
      //
      // The supplier component settles a checkbox's value into a raw boolean
      // rather than a string. Measured on a supplier case: the entry arrives as
      // the string "true" and, about a second later, becomes boolean `true` and
      // stays there — so the panel, which always runs after that, saw a value it
      // refused and reported the live value as unavailable when the form had it
      // all along. Only the field hidden by a UI policy settled that way; the
      // six rendered boolean variables on the same record stayed strings, which
      // fits a rendered control writing its value back as text while a field
      // that never renders keeps the raw one.
      //
      // Decided here rather than in the snapshot for the same reason `dateKind`
      // is: this is a per-surface, per-policy judgement and the snapshot must
      // not make one. SOW is deliberately excluded — no request item exposes a
      // boolean-typed variable at all, so there is nothing to prove it with, and
      // per-type evidence never transfers between surfaces.
      booleanKind: Boolean(
        policy.comparisonMode === "boolean" &&
        WORKSPACE_BOOLEAN_VALUE_SURFACES.has(surfaceKey)
      ),
      liveLayer: policy.layer,
    }];
  });
}

async function finishNativeVariableValues(
  initialIdentity,
  recordData,
  recordKind,
  initialWorkspaceRoute
) {
  const liveRequests = nativeLiveValueRequests(
    recordData.definitions,
    nativeDuplicateNameSet(recordData.definitions, recordData.metadataRows)
  );
  showToast("Reading live form values…", false, 6000);
  let finalWorkspaceRoute = null;
  if (initialWorkspaceRoute) {
    finalWorkspaceRoute = workspaceRecordContextFromText(location.href);
    if (!workspaceRecordContextMatches(initialWorkspaceRoute, finalWorkspaceRoute)) {
      showNativeVariableValuesError(
        "The Workspace route moved while stored values were being read. Nothing was compared.",
        recordKind
      );
      return;
    }
  }
  const liveProbe = await probeNativeRecordVariables(liveRequests, {
    expectedIdentity: finalWorkspaceRoute
      ? { table: finalWorkspaceRoute.table, sysId: finalWorkspaceRoute.sysId }
      : null,
    softNoMatchOnFailure: Boolean(finalWorkspaceRoute),
  });
  const finalIdentity = liveProbe.identity;
  if (!liveProbe.foundGForm || !nativeRecordIdentityMatches(initialIdentity, finalIdentity)) {
    showNativeVariableValuesError(
      "The form moved to another record while stored values were being read. Nothing was compared.",
      recordKind
    );
    return;
  }

  const needsTimeZone = liveRequests.some((request) => request.dateKind === "datetime");
  const pageTimeZone = String(liveProbe.timeZone || "").trim();
  const zone = {
    timeZone: needsTimeZone ? pageTimeZone : "",
    zoneSource: needsTimeZone
      ? (pageTimeZone ? "page" : "no-page-zone")
      : "none",
  };
  const rows = buildNativeVariableRows(
    recordData.definitions,
    recordData,
    liveProbe.perVariable,
    Object.assign({ recordKind }, zone)
  );
  showVariableValuesPanel({
    mode: "native",
    recordKind,
    foundForm: true,
    setCount: recordData.setCount,
    storedReadStatus: recordData.storedReadStatus,
    storedReadError: recordData.storedReadError,
    rows,
  });
}

async function showNativeRitmVariableValues(initialProbe, workspaceRoute) {
  const initialIdentity = initialProbe && initialProbe.identity;
  if (
    !nativeRecordIdentityMatches(initialIdentity, initialIdentity) ||
    initialIdentity.table !== "sc_req_item"
  ) {
    showNativeVariableValuesError(
      "The classic form did not provide a verified RITM identity.",
      "ritm"
    );
    return;
  }

  showToast("Reading stored variable metadata…", false, 6000);
  let recordData;
  try {
    recordData = await fetchNativeRitmRecordData(initialIdentity.sysId);
  } catch (error) {
    showToast("Variable definitions could not be read. No values were inspected.", true);
    return;
  }

  await finishNativeVariableValues(initialIdentity, recordData, "ritm", workspaceRoute);
}

async function showNativeProducerVariableValues(initialProbe, workspaceRoute) {
  const initialIdentity = initialProbe && initialProbe.identity;
  if (!nativeRecordIdentityMatches(initialIdentity, initialIdentity)) {
    showNativeVariableValuesError(
      "The classic form did not provide a verified record identity.",
      "producer"
    );
    return;
  }

  showToast("Reading record producer answer metadata…", false, 6000);
  let recordData;
  try {
    recordData = await fetchNativeProducerRecordData(
      initialIdentity.table,
      initialIdentity.sysId
    );
  } catch (error) {
    showToast("Record producer variable definitions could not be read. No values were inspected.", true);
    return;
  }
  if (!recordData.recordProducerFound) {
    showToast("No record producer variable answers were found for this classic record.", true);
    return;
  }
  await finishNativeVariableValues(initialIdentity, recordData, "producer", workspaceRoute);
}

/* One context-sensitive command: classic RITMs use sc_item_option storage,
 * other classic records use matching question_answer rows, and a page without
 * a classic g_form keeps the existing Service Portal path unchanged. */
async function showVariableValues() {
  showToast("Checking the current form…", false, 6000);
  try {
    if (window !== window.top) {
      showToast("Variable Values must run from the top-level ServiceNow page.", true);
      return;
    }
    const workspaceRoute = workspaceRecordContextFromText(location.href);
    const initialProbe = await probeNativeRecordVariables([], {
      expectedIdentity: workspaceRoute
        ? { table: workspaceRoute.table, sysId: workspaceRoute.sysId }
        : null,
      softNoMatchOnFailure: Boolean(workspaceRoute),
    });
    if (initialProbe.foundGForm) {
      if (!nativeRecordIdentityMatches(initialProbe.identity, initialProbe.identity)) {
        showNativeVariableValuesError(
          "The classic form did not provide a verified record identity.",
          "record"
        );
        return;
      }
      if (initialProbe.identity.table === "sc_req_item") {
        await showNativeRitmVariableValues(initialProbe, workspaceRoute);
      } else {
        await showNativeProducerVariableValues(initialProbe, workspaceRoute);
      }
      return;
    }
    if (workspaceRoute) {
      const surface = workspaceSupportedSurface(workspaceRoute);
      if (surface) {
        const initialWorkspaceSnapshot = await probeWorkspaceVariableSnapshot([]);
        await showWorkspaceVariableValues(
          workspaceRoute,
          surface,
          initialWorkspaceSnapshot
        );
      } else {
        showWorkspaceVariableValuesError(
          "Variable Values does not yet support this Workspace record. No comparison was made and no variable values were read."
        );
      }
      return;
    }
    await showHiddenPortalVariables();
  } catch (error) {
    showToast(String(error && error.message ? error.message : error), true);
  }
}

/* =====================================================================
 * "What affects this catalog item"
 *
 * Read-only sibling of showHiddenPortalVariables: lists the catalog client
 * scripts (catalog_script_client) and catalog UI policies (catalog_ui_policy)
 * bound to the current item or any variable set attached to it. All reads are
 * same-origin authenticated GETs via snGetMany — no new permissions, and a
 * token-enforced GET degrades to a toast like every other Table API caller.
 *
 * Field-name asymmetry to remember: the item link is `cat_item` on
 * catalog_script_client but `catalog_item` on catalog_ui_policy.
 * ===================================================================== */

const CATALOG_CLIENT_FIELDS = [
  "sys_id", "name", "type", "cat_variable", "variable", "cat_item", "variable_set",
  "active", "order", "applies_catalog", "applies_sc_task", "applies_req_item",
].join(",");

// The onChange-watched variable column differs across ServiceNow versions
// (`cat_variable` vs `variable`), and reference values sometimes carry an
// `IO:` prefix. Return the first candidate that resolves to a sys_id.
function catalogWatchedVariableId(row) {
  for (const field of ["cat_variable", "variable"]) {
    let value = snFieldValue(row, field).trim();
    if (value.indexOf("IO:") === 0) value = value.slice(3);
    if (isSysId(value)) return value;
  }
  return "";
}

const CATALOG_UIP_FIELDS = [
  "sys_id", "short_description", "catalog_item", "variable_set",
  "active", "order", "on_load", "reverse_if_false", "catalog_conditions",
  "applies_catalog", "applies_sc_task", "applies_req_item",
].join(",");

const CATALOG_UIP_ACTION_FIELDS = [
  "sys_id", "ui_policy", "catalog_variable", "variable",
  "mandatory", "visible", "disabled", "value", "order",
].join(",");

// The variable a UI policy action targets. Like catalogWatchedVariableId, the
// reference column name drifts across versions (`catalog_variable` vs
// `variable`) and values sometimes carry an `IO:` prefix.
function catalogActionVariableId(row) {
  for (const field of ["catalog_variable", "variable"]) {
    let value = snFieldValue(row, field).trim();
    if (value.indexOf("IO:") === 0) value = value.slice(3);
    if (isSysId(value)) return value;
  }
  return "";
}

// A UI policy action stores each effect as a 3-state string: "true" applies it,
// "false" applies the opposite, anything else ("ignore"/"leave") means untouched.
// Turn the set into a short human phrase for the scoped view.
function describeCatalogActionEffect(action) {
  const parts = [];
  if (action.visible === "true") parts.push("shows");
  else if (action.visible === "false") parts.push("hides");
  if (action.mandatory === "true") parts.push("mandatory");
  else if (action.mandatory === "false") parts.push("optional");
  if (action.disabled === "true") parts.push("read-only");
  else if (action.disabled === "false") parts.push("editable");
  if (action.value) parts.push("sets value");
  return parts.join(", ");
}

function snBool(row, field) {
  const v = snFieldValue(row, field).trim().toLowerCase();
  return v === "true" || v === "1";
}

function catalogViewFlags(row) {
  return {
    catalog: snBool(row, "applies_catalog"),
    task: snBool(row, "applies_sc_task"),
    ritm: snBool(row, "applies_req_item"),
  };
}

// Where a script/policy is attached: this item, or a named variable set.
function catalogBoundTo(row, itemField, itemSysId, setNames) {
  const setId = snFieldValue(row, "variable_set");
  if (isSysId(setId)) {
    return "Variable set: " + (setNames.get(setId) || "(set " + setId.slice(0, 8) + "…)");
  }
  const itemId = snFieldValue(row, itemField);
  if (isSysId(itemId) && itemId === itemSysId) return "This item";
  if (isSysId(itemId)) return "Another catalog item";
  return "This item";
}

async function fetchCatalogAffectingLogic(catalogItemSysId) {
  // Variable sets attached to the item (same source the values panel uses).
  const setRows = await snGetMany(
    "io_set_item",
    "sc_cat_item=" + catalogItemSysId,
    "variable_set,order",
    100,
    { displayAll: true, excludeRefLinks: true }
  );
  const setIds = Array.from(
    new Set(setRows.map((row) => snFieldValue(row, "variable_set")).filter(isSysId))
  );
  const setNames = new Map();
  if (setIds.length) {
    const meta = await fetchVariableSetMeta(setIds);
    meta.forEach((info, id) => setNames.set(id, info.title || ""));
  }

  const setClause = setIds.length ? "^ORvariable_setIN" + setIds.join(",") : "";
  const clientRows = await snGetMany(
    "catalog_script_client",
    "cat_item=" + catalogItemSysId + setClause,
    CATALOG_CLIENT_FIELDS,
    200,
    { displayAll: true, excludeRefLinks: true }
  );
  const uipRows = await snGetMany(
    "catalog_ui_policy",
    "catalog_item=" + catalogItemSysId + setClause,
    CATALOG_UIP_FIELDS,
    200,
    { displayAll: true, excludeRefLinks: true }
  );

  // UI policy ACTIONS make a policy variable-specific: each row hides/mandates/
  // sets a single variable. Fetch the actions for the policies we found, keyed
  // back to their policy so we can attribute them per variable.
  const uipIds = Array.from(
    new Set(uipRows.map((row) => snFieldValue(row, "sys_id")).filter(isSysId))
  );
  let actionRows = [];
  if (uipIds.length) {
    actionRows = await snGetMany(
      "catalog_ui_policy_action",
      "ui_policyIN" + uipIds.join(","),
      CATALOG_UIP_ACTION_FIELDS,
      300,
      { displayAll: true, excludeRefLinks: true }
    );
  }
  const actionsByPolicy = new Map();
  actionRows.forEach((row) => {
    const policyId = snFieldValue(row, "ui_policy");
    const variableId = catalogActionVariableId(row);
    if (!isSysId(policyId) || !isSysId(variableId)) return;
    const list = actionsByPolicy.get(policyId) || [];
    list.push({
      variable: variableId,
      mandatory: snFieldValue(row, "mandatory").trim().toLowerCase(),
      visible: snFieldValue(row, "visible").trim().toLowerCase(),
      disabled: snFieldValue(row, "disabled").trim().toLowerCase(),
      value: snFieldDisplay(row, "value"),
    });
    actionsByPolicy.set(policyId, list);
  });

  // Resolve every referenced variable sys_id (onChange-watched AND action
  // targets) to a developer-facing name and question label in one lookup. The
  // reference is to item_option_new, so raw values read as noise ungrouped.
  const variableIds = Array.from(
    new Set(
      [
        ...clientRows.map((row) => catalogWatchedVariableId(row)),
        ...actionRows.map((row) => catalogActionVariableId(row)),
      ].filter(isSysId)
    )
  );
  const variableInfo = new Map();
  if (variableIds.length) {
    const varRows = await snGetMany(
      "item_option_new",
      "sys_idIN" + variableIds.join(","),
      "sys_id,name,question_text",
      variableIds.length,
      { displayAll: true, excludeRefLinks: true }
    );
    varRows.forEach((r) => {
      variableInfo.set(snFieldValue(r, "sys_id"), {
        name: snFieldValue(r, "name"),
        label: snFieldDisplay(r, "question_text"),
      });
    });
  }

  const rows = [];

  clientRows.forEach((row) => {
    const order = parseVariableOrder(snFieldValue(row, "order"));
    const variableId = catalogWatchedVariableId(row);
    const info = variableInfo.get(variableId) || {};
    rows.push({
      kind: "client",
      id: snFieldValue(row, "sys_id"),
      name: snFieldDisplay(row, "name"),
      subtype: snFieldDisplay(row, "type"),
      variable: variableId,
      variableName: info.name || "",
      variableLabel: info.label || "",
      boundTo: catalogBoundTo(row, "cat_item", catalogItemSysId, setNames),
      active: snBool(row, "active"),
      views: catalogViewFlags(row),
      order: order.value,
      orderKnown: order.known,
      conditions: "",
    });
  });

  uipRows.forEach((row) => {
    const order = parseVariableOrder(snFieldValue(row, "order"));
    const policyId = snFieldValue(row, "sys_id");
    const actions = (actionsByPolicy.get(policyId) || []).map((action) => {
      const info = variableInfo.get(action.variable) || {};
      return {
        variable: action.variable,
        variableName: info.name || "",
        variableLabel: info.label || "",
        mandatory: action.mandatory,
        visible: action.visible,
        disabled: action.disabled,
        value: action.value,
        effect: describeCatalogActionEffect(action),
      };
    });
    const extras = [];
    if (snBool(row, "on_load")) extras.push("on load");
    if (snBool(row, "reverse_if_false")) extras.push("reverses");
    if (actions.length) {
      extras.push(actions.length + (actions.length === 1 ? " var" : " vars"));
    }
    rows.push({
      kind: "uip",
      id: policyId,
      name: snFieldDisplay(row, "short_description"),
      subtype: extras.join(" · "),
      variable: "",
      variableName: "",
      variableLabel: "",
      actions,
      boundTo: catalogBoundTo(row, "catalog_item", catalogItemSysId, setNames),
      active: snBool(row, "active"),
      views: catalogViewFlags(row),
      order: order.value,
      orderKnown: order.known,
      conditions: snFieldValue(row, "catalog_conditions"),
    });
  });

  // Item-bound before set-bound, then by order, then name.
  const boundRank = (r) => (r.boundTo === "This item" ? 0 : 1);
  rows.sort(
    (a, b) =>
      a.kind.localeCompare(b.kind) ||
      boundRank(a) - boundRank(b) ||
      (a.order || 0) - (b.order || 0) ||
      String(a.name).localeCompare(String(b.name))
  );

  return { rows, setCount: setIds.length, setIds };
}

async function showCatalogInsight() {
  const catalogItemSysId = currentCatalogItemDefinitionSysId();
  if (!isSysId(catalogItemSysId)) {
    showToast("Open a Service Portal catalog item first", true);
    return;
  }

  showToast("Reading catalog client scripts and UI policies…", false, 6000);
  try {
    const { rows, setCount, setIds } = await fetchCatalogAffectingLogic(catalogItemSysId);
    let itemName = "";
    try {
      const itemRows = await snGetMany(
        "sc_cat_item",
        "sys_id=" + catalogItemSysId,
        "name",
        1,
        { displayAll: true, excludeRefLinks: true }
      );
      if (itemRows.length) itemName = snFieldDisplay(itemRows[0], "name");
    } catch (e) {
      /* name is cosmetic; ignore */
    }

    // The palette gives focus back to the page as it closes, so it closes
    // first: the panel then takes focus from that page element, and gives
    // it back to it when the panel closes.
    closePalette();
    globalThis.SNCatalogInsightUI.showResults({
      rows,
      setCount,
      itemName,
      itemSysId: catalogItemSysId,
      setIds,
    });
  } catch (error) {
    showToast(String(error && error.message ? error.message : error), true);
  }
}

/* =====================================================================
 * Variable insight icons (Service Portal catalog forms)
 *
 * A per-variable sibling of "What affects this catalog item": drops a small
 * icon next to each rendered catalog variable; clicking it opens the Catalog
 * Insight panel scoped to that one variable (its onChange client scripts and
 * the UI policy actions that target it). Toggle with Alt+double-click or the
 * command palette. Read-only throughout.
 *
 * Two-worlds bridge: a variable's internal name and definition sys_id live only
 * in the Angular `field` model, invisible to this isolated world. background.js
 * runs mapPortalVariableAnchors() in the MAIN world, which stamps data-snh-var*
 * onto each variable element; we then anchor icons off those stamps.
 * ===================================================================== */

// Index the affecting-logic rows by the variable each item targets, keyed by
// BOTH internal name and definition sys_id so a DOM stamp can match on either.
// "count" = onChange client scripts watching it + UI policy actions on it.
function buildVariableLogicIndex(rows) {
  const byName = new Map();
  const bySysId = new Map();
  const bump = (map, key, label) => {
    if (!key) return;
    const cur = map.get(key) || { count: 0, label: "" };
    cur.count += 1;
    if (!cur.label && label) cur.label = label;
    map.set(key, cur);
  };
  (rows || []).forEach((row) => {
    if (row.kind === "client" && row.variable) {
      bump(byName, row.variableName, row.variableLabel);
      bump(bySysId, row.variable, row.variableLabel);
    } else if (row.kind === "uip" && Array.isArray(row.actions)) {
      row.actions.forEach((action) => {
        bump(byName, action.variableName, action.variableLabel);
        bump(bySysId, action.variable, action.variableLabel);
      });
    }
  });
  return { byName, bySysId };
}

function lookupVariableLogic(index, name, sysId) {
  if (!index) return { count: 0, label: name };
  const bySys = (sysId && index.bySysId.get(sysId)) || null;
  const byName = (name && index.byName.get(name)) || null;
  return {
    count: Math.max((bySys && bySys.count) || 0, (byName && byName.count) || 0),
    label: (bySys && bySys.label) || (byName && byName.label) || name,
  };
}

// Where to hang the icon for a stamped `.field-actual` element. Most variables
// carry a `sp_field_label_<name>` span in the same .form-group; booleans and a
// few others don't, so we fall back to the control container itself.
function varInsightAnchorFor(fieldActualEl, type) {
  const wrapper = fieldActualEl.closest(".form-group") || fieldActualEl.parentElement;
  if (!wrapper) return null;
  if (type !== "boolean") {
    const labelSpan = wrapper.querySelector("span[id^='sp_field_label_']");
    if (labelSpan) return labelSpan;
  }
  return fieldActualEl;
}

/*
 * The marks live in the page's own DOM, not a shadow root, so they are styled
 * from ONE stylesheet injected beside them and removed with them. `all:initial`
 * comes first so a portal theme's button rules cannot reach in. The mark
 * carries its own background, so its contrast does not depend on the theme:
 * white on #0b5f57 is 7.5:1, and the thin white edge parts it from a dark page.
 * The focus ring is the mark's own, drawn outside that edge, because a theme
 * may draw none.
 */
const VAR_INSIGHT_STYLE_ID = "snh-var-insight-style";
const VAR_INSIGHT_CSS = `
button.snh-var-insight{all:initial;box-sizing:border-box;display:inline-flex;align-items:center;gap:4px;
  vertical-align:middle;margin:0 0 0 7px;padding:2px 7px 2px 5px;border-radius:999px;
  background:#0b5f57;color:#fff;cursor:pointer;white-space:nowrap;
  font:600 11px/14px -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;
  box-shadow:0 0 0 1px rgba(255,255,255,.85)}
button.snh-var-insight:hover{background:#084a44}
button.snh-var-insight:focus{outline:none}
button.snh-var-insight:focus-visible{outline:2px solid #0b5f57;outline-offset:3px;
  box-shadow:0 0 0 1px #fff,0 0 0 3px #fff}
button.snh-var-insight svg{display:block;flex:none;width:12px;height:12px;fill:none;stroke:currentColor}
@media (forced-colors:active){
  button.snh-var-insight{border:1px solid ButtonText;background:ButtonFace;color:ButtonText;box-shadow:none}
  button.snh-var-insight:focus-visible{outline:2px solid Highlight;box-shadow:none}
}
`;

function ensureVariableInsightStyle() {
  if (document.getElementById(VAR_INSIGHT_STYLE_ID)) return;
  const style = document.createElement("style");
  style.id = VAR_INSIGHT_STYLE_ID;
  style.textContent = VAR_INSIGHT_CSS;
  (document.head || document.documentElement).appendChild(style);
}

// Lucide "workflow", built node by node: the mark has no markup path.
function makeVariableLogicSvg() {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  [
    ["width", "12"], ["height", "12"], ["viewBox", "0 0 24 24"], ["fill", "none"],
    ["stroke", "currentColor"], ["stroke-width", "2.4"], ["stroke-linecap", "round"],
    ["stroke-linejoin", "round"], ["aria-hidden", "true"], ["focusable", "false"],
  ].forEach(([name, value]) => svg.setAttribute(name, value));
  [
    ["rect", { x: "3", y: "3", width: "7", height: "7", rx: "1" }],
    ["rect", { x: "14", y: "14", width: "7", height: "7", rx: "1" }],
    ["path", { d: "M6.5 10v3a2 2 0 0 0 2 2H14" }],
  ].forEach(([tag, attrs]) => {
    const shape = document.createElementNS(ns, tag);
    Object.keys(attrs).forEach((name) => shape.setAttribute(name, attrs[name]));
    svg.appendChild(shape);
  });
  return svg;
}

// What the mark says, by the variable's label: its tooltip and its name.
function variableInsightLabel(count, label) {
  return count === 1
    ? "1 script or policy acts on “" + label + "”. Open it in Catalog Logic."
    : count + " scripts and policies act on “" + label + "”. Open them in Catalog Logic.";
}

/*
 * Which variable's mark had focus. Angular re-creates a field, and its mark,
 * on a section move or a variable-set load; the focused mark goes with it and
 * focus falls to the page. A mark re-created while focus sits on the page
 * takes it back. Blur forgets it, because a removed element never blurs.
 */
let varInsightFocusedName = "";

function makeVariableInsightIcon(name, sysId, info) {
  const count = (info && info.count) || 0;
  const label = (info && info.label) || name;
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "snh-var-insight";
  btn.setAttribute("data-snh-var-mark", name);
  const said = variableInsightLabel(count, label);
  btn.title = said;
  btn.setAttribute("aria-label", said);
  btn.appendChild(makeVariableLogicSvg());
  btn.appendChild(document.createTextNode(String(count)));
  // A real button: Enter and Space click it, so one handler serves all three.
  btn.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    openVariableInsight(name, sysId);
  });
  btn.addEventListener("focus", () => {
    varInsightFocusedName = name;
  });
  btn.addEventListener("blur", () => {
    if (varInsightFocusedName === name) varInsightFocusedName = "";
  });
  return btn;
}

function openVariableInsight(name, sysId) {
  const data = SNH.varInsightData;
  if (!data || !globalThis.SNCatalogInsightUI) {
    // A mark is usually clicked with the palette closed, where showToast says nothing.
    showVariableInsightNotice("Turn the variable marks off and on, then try again", "err");
    return;
  }
  const info = lookupVariableLogic(data.index, name, sysId);
  globalThis.SNCatalogInsightUI.showResults({
    rows: data.rows,
    setCount: data.setCount,
    setIds: data.setIds,
    itemName: data.itemName,
    itemSysId: data.itemSysId,
    focusVariable: { name, sysId, label: (info && info.label) || name },
  });
}

/*
 * The variables on the form, and the ones that get a mark: stamped, not a
 * rich-text label (those carry no logic), and acted on by at least one script
 * or policy. A variable nothing acts on gets no mark at all.
 * injectVariableInsightIcons and varInsightStale both read this, and must:
 * if the staleness check counted a variable the injector skips, the observer
 * would re-apply forever.
 */
function varInsightTargets() {
  const index = SNH.varInsightData ? SNH.varInsightData.index : null;
  const targets = [];
  let total = 0;
  document.querySelectorAll("[data-snh-var]").forEach((el) => {
    const name = el.getAttribute("data-snh-var");
    if (!name) return;
    const type = el.getAttribute("data-snh-var-type") || "";
    if (type === "rich_text_label") return;
    total++;
    const sysId = el.getAttribute("data-snh-var-sysid") || "";
    const info = lookupVariableLogic(index, name, sysId);
    if (!info.count) return;
    const anchor = varInsightAnchorFor(el, type);
    if (anchor) targets.push({ name, sysId, info, anchor, label: anchor.closest("label") });
  });
  return { targets, total };
}

/*
 * A mark goes right AFTER the field's <label> when its anchor sits in one, not
 * inside it. Inside, the mark's own name became part of the field's: measured
 * in Chrome on the portal's label structure, a text field read "Mandatory Name
 * 5 scripts and policies act on “Name”. Open them in Catalog Logic.", and
 * "Mandatory Name" with the mark beside it. The portal's label is
 * inline-block with nothing after it, so the mark stays on the same line.
 * Anywhere else -- a checkbox's control container -- it goes inside the
 * anchor, as before.
 */
function varInsightMarkFor(target) {
  if (!target.label) return target.anchor.querySelector(":scope > .snh-var-insight");
  const next = target.label.nextElementSibling;
  return next && next.tagName === "BUTTON" && next.hasAttribute("data-snh-var-mark") ? next : null;
}

function placeVariableInsightMark(target, mark) {
  if (target.label) target.label.after(mark);
  else target.anchor.appendChild(mark);
}

// (Re)stamp variable identities via the MAIN world only when something is
// unstamped — a fresh render or the first pass. ng-hide toggles keep the stamp,
// so the common re-render skips the round trip. Then anchor a missing mark on
// every variable something acts on. Answers how many variables carry a mark
// and how many are on the form.
async function injectVariableInsightIcons() {
  if (!SNH.varInsightOn || !SNH.varInsightData) return { marked: 0, total: 0 };

  const needsStamp =
    !document.querySelector("[data-snh-var]") ||
    Boolean(document.querySelector("span.field-actual[ng-switch]:not([data-snh-var])"));
  if (needsStamp) {
    let resp = null;
    try {
      resp = await chrome.runtime.sendMessage({ type: "MAP_PORTAL_VARIABLES" });
    } catch (e) {
      resp = null;
    }
    if (!resp || !resp.ok || !resp.foundForm) return { marked: 0, total: 0 };
  }

  const { targets, total } = varInsightTargets();
  if (targets.length) ensureVariableInsightStyle();
  let restore = null;
  targets.forEach((target) => {
    if (varInsightMarkFor(target)) return;
    const mark = makeVariableInsightIcon(target.name, target.sysId, target.info);
    placeVariableInsightMark(target, mark);
    const page = document.activeElement;
    if (target.name === varInsightFocusedName && (!page || page === document.body)) restore = mark;
  });
  if (restore) restore.focus({ preventScroll: true });
  return { marked: targets.length, total };
}

/*
 * What the marks say about themselves, by route. Alt+double-click runs with
 * the palette closed, where showToast has nowhere to write, so the read, its
 * result and any failure were all silent there. With the palette open the
 * notice is its message line; closed, a small notice in the page corner. The
 * words are the same on both.
 */
function showVariableInsightNotice(text, kind) {
  if (paletteToast) {
    hidePageNotice();
    showToast(text, kind === "err", kind === "err" ? 0 : 2400, kind === "busy" ? { busy: true } : undefined);
    return;
  }
  showPageNotice(text, kind);
}

function variableInsightResultText(marked, total) {
  if (!marked) return "Nothing acts on any of this form's " + total + " variables, so none is marked.";
  if (marked === total) return "Marked " + marked + " of " + total + " variables.";
  return "Marked " + marked + " of " + total + " variables. Nothing acts on the other " +
    (total - marked) + ".";
}

/*
 * The page-corner notice: its own closed shadow root, text set with
 * textContent only. The status region is created once and stays, empty
 * between notices, because a live region inserted already holding its text is
 * often not announced. It never takes a click, so it cannot cover a control.
 */
const PAGE_NOTICE_HOST_ID = "snh-page-notice";
const PAGE_NOTICE_CSS = `
  :host{all:initial}
  .region{position:fixed;right:16px;bottom:16px;z-index:2147483646;pointer-events:none;
    font:12px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}
  .box{display:flex;align-items:center;gap:10px;max-width:min(460px,calc(100vw - 32px));
    padding:10px 14px;border:1px solid #4a5066;border-radius:10px;background:#181a24;
    color:#d8dbea;box-shadow:0 14px 40px rgba(0,0,0,.5)}
  .box[hidden]{display:none}
  .brand{flex:none;color:#ff6fae;font-size:10px;font-weight:800;letter-spacing:.12em;text-transform:uppercase}
  .text{min-width:0;overflow-wrap:anywhere}
  .box.done .text::before{content:"✓";margin-right:6px;color:#31d4c4;font-weight:800}
  .box.err .text{color:#ff9d9d}
  .box.busy .text::before{content:"";display:inline-block;width:10px;height:10px;margin-right:8px;
    vertical-align:-1px;border:2px solid rgba(49,212,196,.28);border-top-color:#31d4c4;border-radius:50%;
    animation:snh-notice-spin .8s linear infinite}
  @keyframes snh-notice-spin{to{transform:rotate(360deg)}}
  @media (prefers-reduced-motion:reduce){.box.busy .text::before{animation:none}}
  @media (forced-colors:active){.box{border-color:CanvasText}}
`;
const PAGE_NOTICE_MS = { "": 4000, done: 4000, err: 6000, busy: 60000 };
let pageNotice = null;
let pageNoticeTimer = null;

function showPageNotice(text, kind) {
  const fresh = !pageNotice || !pageNotice.host.isConnected;
  if (fresh) {
    const host = document.createElement("div");
    host.id = PAGE_NOTICE_HOST_ID;
    const shadow = host.attachShadow({ mode: "closed" });
    const style = document.createElement("style");
    style.textContent = PAGE_NOTICE_CSS;
    const region = document.createElement("div");
    region.className = "region";
    region.setAttribute("role", "status");
    const box = document.createElement("div");
    box.className = "box";
    box.hidden = true;
    const brand = document.createElement("span");
    brand.className = "brand";
    brand.textContent = "GlideLens";
    const said = document.createElement("span");
    said.className = "text";
    box.appendChild(brand);
    box.appendChild(said);
    region.appendChild(box);
    shadow.appendChild(style);
    shadow.appendChild(region);
    (document.body || document.documentElement).appendChild(host);
    const notice = { host, box, said, ready: false, pending: null };
    pageNotice = notice;
    // A region created this moment is given a beat to be noticed before it
    // speaks. Whatever arrives meanwhile waits, and only the newest is said.
    setTimeout(() => {
      notice.ready = true;
      writePageNotice(notice);
    }, 60);
  }
  pageNotice.pending = { text, kind: kind || "" };
  writePageNotice(pageNotice);
  clearTimeout(pageNoticeTimer);
  pageNoticeTimer = setTimeout(hidePageNotice, PAGE_NOTICE_MS[kind || ""] || 4000);
}

function writePageNotice(notice) {
  if (pageNotice !== notice || !notice.ready || !notice.pending) return;
  const { text, kind } = notice.pending;
  notice.pending = null;
  notice.box.className = "box" + (kind ? " " + kind : "");
  notice.said.textContent = text;
  notice.box.hidden = false;
}

function hidePageNotice() {
  clearTimeout(pageNoticeTimer);
  pageNoticeTimer = null;
  if (!pageNotice) return;
  pageNotice.pending = null;
  pageNotice.said.textContent = "";
  pageNotice.box.hidden = true;
}

async function toggleVariableInsightIcons(force) {
  const turnOn = typeof force === "boolean" ? force : !SNH.varInsightOn;
  const wasOn = SNH.varInsightOn;

  removeSnhElements(".snh-var-insight");
  document.querySelectorAll("[data-snh-var]").forEach((el) => {
    el.removeAttribute("data-snh-var");
    el.removeAttribute("data-snh-var-sysid");
    el.removeAttribute("data-snh-var-type");
  });

  if (!turnOn) {
    SNH.varInsightOn = false;
    syncVarInsightObserver();
    removeSnhElements("#" + VAR_INSIGHT_STYLE_ID);
    varInsightFocusedName = "";
    if (wasOn) showVariableInsightNotice("Variable marks removed.", "");
    return 0;
  }

  const catalogItemSysId = currentCatalogItemDefinitionSysId();
  if (!isSysId(catalogItemSysId)) {
    SNH.varInsightOn = false;
    syncVarInsightObserver();
    showVariableInsightNotice("Open a Service Portal catalog item first", "err");
    return 0;
  }

  try {
    if (!SNH.varInsightData || SNH.varInsightData.itemSysId !== catalogItemSysId) {
      showVariableInsightNotice("Reading this item's scripts and policies…", "busy");
      const data = await fetchCatalogAffectingLogic(catalogItemSysId);
      let itemName = "";
      try {
        const itemRows = await snGetMany(
          "sc_cat_item", "sys_id=" + catalogItemSysId, "name", 1,
          { displayAll: true, excludeRefLinks: true }
        );
        if (itemRows.length) itemName = snFieldDisplay(itemRows[0], "name");
      } catch (e) {
        /* name is cosmetic */
      }
      SNH.varInsightData = {
        rows: data.rows,
        setCount: data.setCount,
        setIds: data.setIds,
        itemName,
        itemSysId: catalogItemSysId,
        index: buildVariableLogicIndex(data.rows),
      };
    }
  } catch (error) {
    SNH.varInsightOn = false;
    syncVarInsightObserver();
    showVariableInsightNotice(String(error && error.message ? error.message : error), "err");
    return 0;
  }

  SNH.varInsightOn = true;
  const { marked, total } = await injectVariableInsightIcons();
  syncVarInsightObserver();
  if (!total) showVariableInsightNotice("No catalog variables found on this form", "err");
  else showVariableInsightNotice(variableInsightResultText(marked, total), marked ? "done" : "");
  return marked;
}

/*
 * Re-apply for Service Portal. Unlike the classic observer, catalog forms are an
 * Angular SPA: fields are recreated on section moves and variable-set loads
 * (losing the stamp AND the icon), while ng-hide toggles keep both. A debounced
 * observer gated by a cheap staleness check restores the icons; the MAIN-world
 * round trip only fires when a variable is genuinely unstamped.
 */
const SNH_VAR_REAPPLY_DEBOUNCE_MS = 350;
let snhVarObserver = null;
let snhVarTimer = null;
let snhVarBusy = false;

// Stale when a variable lost its stamp, or one that should carry a mark has
// none. A variable nothing acts on never has one, so it never counts here.
function varInsightStale() {
  if (!SNH.varInsightOn) return false;
  if (document.querySelector("span.field-actual[ng-switch]:not([data-snh-var])")) return true;
  return varInsightTargets().targets.some((target) => !varInsightMarkFor(target));
}

function queueVarReapply() {
  if (snhVarTimer) clearTimeout(snhVarTimer);
  snhVarTimer = setTimeout(runVarReapply, SNH_VAR_REAPPLY_DEBOUNCE_MS);
}

async function runVarReapply() {
  snhVarTimer = null;
  if (!snhVarObserver || !SNH.varInsightOn || snhVarBusy) return;

  // Navigated (SPA) to a different catalog item: the cached logic index no
  // longer matches this form. Tear the icons down rather than show stale data;
  // the user Alt+double-clicks again on the new item. The OFF path is fully
  // synchronous, so this completes before any await.
  const currentItem = currentCatalogItemDefinitionSysId();
  if (
    SNH.varInsightData &&
    isSysId(currentItem) &&
    currentItem !== SNH.varInsightData.itemSysId
  ) {
    SNH.varInsightData = null;
    toggleVariableInsightIcons(false);
    return;
  }

  if (!varInsightStale()) return;
  snhVarBusy = true;
  snhVarObserver.disconnect();
  try {
    await injectVariableInsightIcons();
  } catch (e) {
    /* keep the feature alive across a bad render */
  } finally {
    snhVarBusy = false;
    if (snhVarObserver) {
      snhVarObserver.observe(document.documentElement, { childList: true, subtree: true });
    }
  }
}

function syncVarInsightObserver() {
  if (!SNH.varInsightOn) {
    if (snhVarTimer) {
      clearTimeout(snhVarTimer);
      snhVarTimer = null;
    }
    if (snhVarObserver) {
      snhVarObserver.disconnect();
      snhVarObserver = null;
    }
    return;
  }
  if (snhVarObserver) return;
  snhVarObserver = new MutationObserver(queueVarReapply);
  snhVarObserver.observe(document.documentElement, { childList: true, subtree: true });
}

function openList(table, query) {
  const url =
    location.origin + "/" + table + "_list.do?sysparm_query=" +
    encodeURIComponent(query);
  chrome.runtime.sendMessage({ type: "OPEN_URL", url });
}

function sysIdFromText(text) {
  if (!text) return null;
  let value = String(text);
  for (let i = 0; i < 3; i++) {
    const workspaceMatch = value.match(
      /\/now\/(?:[^/?#]+\/)*record\/[^/?#]+\/([0-9a-f]{32})(?:[/?#]|$)/i
    );
    if (workspaceMatch) return workspaceMatch[1];

    const match = value.match(/(?:[?&]sys_?id=|sys_?id=)([0-9a-f]{32})/i);
    if (match) return match[1];
    try {
      const decoded = decodeURIComponent(value);
      if (decoded === value) break;
      value = decoded;
    } catch (e) {
      break;
    }
  }
  return null;
}

async function getCurrentRecordSysId() {
  const localId = sysIdFromText(location.href);
  if (localId) return localId;
  const resp = await chrome.runtime.sendMessage({ type: "GET_SYS_ID" });
  return resp && resp.sysId ? resp.sysId : null;
}

function recordSysIdFromInput(input) {
  const text = String(input || "").trim();
  const sysId = sysIdFromText(text) || (isSysId(text) ? text : null);
  return sysId ? sysId.toLowerCase() : null;
}

function openCustomerUpdatesBySysId(input) {
  const sysId = recordSysIdFromInput(input);
  if (!sysId) {
    throw new Error("Enter a valid 32-character sys_id.");
  }
  openList("sys_update_xml", "category=customer^nameLIKE" + sysId);
}

async function openCurrentPlaybookCustomerUpdates() {
  const sysId = await getCurrentRecordSysId();
  if (!isSysId(sysId)) {
    throw new Error("No playbook sys_id found in the current page.");
  }
  openList(
    "sys_update_xml",
    "category=customer^name=sys_pd_process_definition_" + sysId.toLowerCase()
  );
}

function openPlaybookExecutionsBySysId(input) {
  const sysId = recordSysIdFromInput(input);
  if (!sysId) {
    throw new Error("Enter a valid 32-character sys_id.");
  }
  openList("sys_pd_context", "input_record=" + sysId);
  closePalette();
}

async function openCurrentRecordPlaybookExecutions() {
  const sysId = await getCurrentRecordSysId();
  if (!isSysId(sysId)) {
    showArgInput({
      id: "open-playbook-executions-by-sysid",
      label: "Playbooks",
      description: "Open playbook executions for this record…",
      inputLabel: "Record sys_id or URL",
      placeholder: "record sys_id or ServiceNow record URL",
      keepOpen: true,
      run: openPlaybookExecutionsBySysId,
    });
    return;
  }
  openPlaybookExecutionsBySysId(sysId);
}

/*
 * Every branch here but two answers synchronously, so this listener must not
 * return true for them. `return true` means "a reply is coming later, hold the
 * channel open", and for the branches that never reply it left the sender's
 * promise unsettled until Chrome tore the port down. Answer in each branch,
 * return false once. PREFILL_EXPORT_SOURCE and UPDATE_SET_EXPORT_STATUS are
 * the asynchronous branches, and both always reply.
 */
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg && msg.type === "PREFILL_EXPORT_SOURCE") {
    // Only the worker may ask, and only the top frame answers: a frame can be
    // from another instance, and one read per tab is what the worker awaits.
    if (window !== window.top || !sender || sender.tab || sender.id !== chrome.runtime.id) {
      return false;
    }
    exportPrefillSource(msg).then(sendResponse, (error) =>
      sendResponse({ ok: false, error: serialisePrefillError(error) })
    );
    return true;
  }
  if (msg && msg.type === "UPDATE_SET_EXPORT_STATUS") {
    // The same two rules as Prefill's export.
    if (window !== window.top || !sender || sender.tab || sender.id !== chrome.runtime.id) {
      return false;
    }
    exportUpdateSetStatus(msg).then(sendResponse, (error) =>
      sendResponse({ ok: false, error: { code: "read-error", message: String((error && error.message) || error) } })
    );
    return true;
  }
  if (msg && msg.type === "UPDATE_SET_LENS_PROGRESS") {
    // Another instance's tab, relayed by the worker, while Check on runs: to
    // whichever panel started the check, Update Set Lens or Version Lens.
    const shown = window === window.top && Boolean(updateSetCheckPanel);
    if (shown && typeof msg.message === "string" && msg.message) {
      updateSetCheckPanel.ui.showRemote({ state: "busy", message: msg.message }, updateSetCheckPanel.remoteToken);
    }
    sendResponse({ ok: true, shown });
    return false;
  }
  if (msg && msg.type === "TOGGLE_PALETTE") {
    // Only the top frame owns the palette to avoid duplicate overlays. Every
    // frame still answers, so the sender is never left waiting on a port.
    const owned = window === window.top;
    if (owned) togglePalette();
    sendResponse({ ok: true, owned });
    return false;
  }
  if (msg && msg.type === "DISCOVER_FRAME" && msg.requestId) {
    // The service worker cannot safely use executeScript({ allFrames: true }):
    // one uninjectionable ServiceNow helper frame can leave that promise
    // pending forever. Content scripts already run in every eligible frame, so
    // announce this frame back and let the worker target each responder by id.
    chrome.runtime.sendMessage({
      type: "FRAME_AVAILABLE",
      requestId: msg.requestId,
    }).catch(() => {});
    sendResponse({ ok: true });
    return false;
  }
  if (msg && msg.type === "PREFILL_PROGRESS") {
    const shown = window === window.top;
    if (shown) showPrefillProgress(msg.message || "Filling portal form…");
    sendResponse({ ok: true, shown });
    return false;
  }
  return false;
});

function togglePalette() {
  paletteHost ? closePalette() : openPalette();
}

/* =====================================================================
 * COMMAND PALETTE
 * Rendered into a shadow root so SN styles can't bleed in.
 * Only mounted in the top frame (shell); messages dispatched down to
 * gsft_main frames for DOM-touching commands via chrome.runtime.sendMessage.
 * ===================================================================== */

const DEV_LINKS = [
  ["Background Scripts",  "/sys.scripts.modern.do"],
  ["Script Includes",     "/sys_script_include_list.do"],
  ["Business Rules",      "/sys_script_list.do"],
  ["Client Scripts",      "/sys_script_client_list.do"],
  ["UI Actions",          "/sys_ui_action_list.do"],
  ["System Logs",         "/syslog_list.do?sysparm_query=ORDERBYDESCsys_created_on"],
  ["Update Sets",         "/sys_update_set_list.do"],
  ["Scheduled Jobs",      "/sysauto_script_list.do"],
  ["Fix Scripts",         "/sys_script_fix_list.do"],
  ["Sys Properties",      "/sys_properties_list.do"],
  ["REST Explorer",       "/$restapi.do"],
  ["Flow Designer",       "/$flow-designer.do"],
];

/*
 * Admin-only commands, decided by update history access. Update Set Lens,
 * Version Lens, Customer Updates and Playbook Updates all read or list
 * sys_update_xml, which stock ServiceNow opens to admins: the itil user is
 * answered 403 on every update table (measured on a PDI, 2026-11-01). The same
 * read stands in for admin for the rest of the set, each measured as itil the
 * same day: Playbooks' list and eight of the Dev Links answer "Security
 * constraints prevent access", System Logs, Scheduled Jobs and Sys Properties
 * open with 19 or 20 of every 20 rows removed, Flow Designer draws nothing,
 * and Search Sources is refused its config table. Every Dev Link is covered
 * by its group, so a new one is too.
 *
 * Asked with a one-row read rather than by role: no surface names the
 * session's roles reliably (the current-user API returns none, and g_user is
 * classic-only), the read is the very thing the update commands need, and it
 * follows impersonation. Asked once per page, the first time the palette
 * opens. The palette lives in the top frame and impersonating reloads it, and
 * nothing is kept between pages, so the list never lags an identity change.
 *
 * Only a 403 hides them. A timeout, a signed-out session or a page with no
 * session token answers nothing, and the commands stay: an admin on a slow
 * instance must never lose them.
 */
const ADMIN_ONLY_COMMANDS = new Set([
  "update-set-lens", "version-lens", "open-customer-updates-by-sysid", "open-current-playbook-customer-updates",
  "open-playbook-executions", "refresh-code-search-coverage",
]);
const ADMIN_ONLY_GROUPS = new Set(["Dev Links"]);
let updateHistoryAccess = "unknown"; // "unknown", "readable" or "refused"
let updateHistoryAsked = false; // a check has finished on this page, whatever it said
let updateHistoryCheck = null; // the read in flight

/* The read in flight or a new one, or null once the answer is known. */
function checkUpdateHistoryAccess() {
  if (updateHistoryAccess !== "unknown") return null;
  if (!updateHistoryCheck) {
    /* This instance's frames only: a frame embedded from another instance
     * reads as that instance's session, so its 403 or its rows say nothing
     * about this one. */
    updateHistoryCheck = snGetMany("sys_update_xml", "", "sys_id", 1, {
      expectedOrigin: location.origin,
      requireToken: true,
      noCount: true,
      settleOnRefusal: true,
    }).then(
      () => { updateHistoryAccess = "readable"; },
      (error) => { if (error && error.status === 403) updateHistoryAccess = "refused"; }
    ).then(() => {
      updateHistoryAsked = true;
      updateHistoryCheck = null;
    });
  }
  return updateHistoryCheck;
}

function commandsForAccess(cmds) {
  if (updateHistoryAccess !== "refused") return cmds;
  return cmds.filter((cmd) => !ADMIN_ONLY_COMMANDS.has(cmd.id) && !ADMIN_ONLY_GROUPS.has(cmd.group));
}

function buildCommands() {
  const navTo = (path) =>
    chrome.runtime.sendMessage({ type: "OPEN_URL", url: location.origin + path });
  const debugTimeline = globalThis.SNDebugTimelineUI;
  const debugTimelineRecording =
    debugTimeline &&
    typeof debugTimeline.isRecording === "function" &&
    debugTimeline.isRecording();
  const isPlaybookDefinitionPage = decodedVariants(location.href).some(
    (url) => url.includes("sys_pd_process_definition")
  );
  /* Listed only where the Localization Framework comparison page is in play.
   * The URL decides the listing because buildCommands is synchronous and
   * cross-frame probing is not; the page's own scope decides whether the
   * command can do anything, when it runs. */
  const isLfComparisonPage = decodedVariants(location.href).some(
    (url) => url.includes(LF_COMPARISON_PAGE_MARKER)
  );
  /* On a Workspace record route, saved or new, the command keeps its label,
   * keywords and favourite key but shows a notice instead of reading the
   * Workspace form, which the probe cannot read. The notice links to the
   * record's classic form when the route names a saved record; nothing opens
   * until the link is clicked. See showTranslationLensWorkspaceNotice. */
  const workspaceTranslationRoute = isWorkspaceRecordRoute(location.href);

  const cmds = [
    {
      id: "translation-lens",
      favoriteKey: "toggle-translations",
      label: "Translation Lens",
      description: workspaceTranslationRoute
        ? "Get a link to this record's classic form to audit translations"
        : "Audit translations on this form",
      keywords: [
        "translation", "translations", "i18n", "l10n", "language", "coverage",
        "missing", "sys_documentation", "sys_translated", "sys_translated_text",
        "sys_choice", "sys_ui_message",
      ],
      group: "Tools",
      keepOpen: true,
      run: workspaceTranslationRoute
        ? showTranslationLensWorkspaceNotice
        : showTranslationLens,
    },
    ...(debugTimelineRecording
      ? [{
          id: "stop-debug-timeline",
          favoriteKey: "debug-timeline",
          label: "Debug Timeline",
          description: "Stop recording and view captured activity",
          keywords: ["debug", "timeline", "trace", "record", "g_form", "glideajax", "error"],
          group: "Tools",
          keepOpen: true,
          run: async () => {
            if (!debugTimeline || typeof debugTimeline.stopAndView !== "function") {
              throw new Error("Debug Timeline UI is unavailable.");
            }
            await debugTimeline.stopAndView();
            closePalette();
          },
        }]
      : [{
          id: "start-debug-timeline",
          favoriteKey: "debug-timeline",
          label: "Debug Timeline",
          description: "Start recording form activity, GlideAjax calls, and errors",
          keywords: ["debug", "timeline", "trace", "record", "g_form", "glideajax", "error"],
          group: "Tools",
          keepOpen: true,
          run: async () => {
            if (!debugTimeline || typeof debugTimeline.start !== "function") {
              throw new Error("Debug Timeline UI is unavailable.");
            }
            showToast("Starting Debug Timeline…", false, 6000);
            const response = await debugTimeline.start();
            showToast(
              "Recording across " + (response.frameCount || 1) + " frame" +
                ((response.frameCount || 1) === 1 ? "" : "s"),
              false,
              1200
            );
            setTimeout(closePalette, 450);
          },
        }]),
    {
      id: "copy-sysid",
      label: "sys_id",
      description: "Copy the current record sys_id",
      keywords: ["copy", "sys_id", "record", "id", "guid"],
      group: "Record",
      keepOpen: true,
      run: async () => {
        const id = await getCurrentRecordSysId();
        if (id) {
          try {
            await copyText(id);
            showToast("Copied " + id);
          } catch (e) {
            showCopyFallback(id);
          }
        } else {
          showToast("No record sys_id found", true);
        }
      },
    },
    {
      id: "record-search",
      label: "Record Lens",
      description: "Search verified records across readable tables",
      keywords: [
        "record", "search", "find", "table api", "sys_id", "number",
        "name", "email", "incident", "catalog item",
      ],
      group: "Record",
      run: openRecordSearch,
    },
    {
      id: "open-playbook-executions",
      label: "Playbooks",
      description: "Open playbook executions for this record",
      keywords: ["playbook", "execution", "executions", "process automation", "pad", "sys_pd_context", "input_record"],
      group: "Record",
      keepOpen: true,
      run: openCurrentRecordPlaybookExecutions,
    },
    ...(isLfComparisonPage
      ? [{
          id: "translation-assistant",
          label: "Translation Assistant",
          description: "Prepare and fill translations",
          keywords: [
            "translation generator", "translate", "translation", "export",
            "import", "json", "localization", "i18n", "l10n",
          ],
          group: "Record",
          run: runTranslationAssistant,
        }]
      : []),
    ...(isPlaybookDefinitionPage
      ? [{
          id: "open-current-playbook-customer-updates",
          label: "Playbook Updates",
          description: "Open captured updates for this playbook activity",
          keywords: ["playbook", "customer update", "update xml", "sys_update_xml", "process definition"],
          group: "Record",
          keepOpen: true,
          run: openCurrentPlaybookCustomerUpdates,
        }]
      : []),
    {
      id: "open-customer-updates-by-sysid",
      label: "Customer Updates",
      description: "Open captured customer updates by sys_id…",
      keywords: ["customer update", "update xml", "sys_update_xml", "sys_id", "record"],
      group: "Record",
      input: true,
      inputLabel: "Record sys_id or URL",
      placeholder: "record sys_id or ServiceNow record URL",
      keepOpen: true,
      run: openCustomerUpdatesBySysId,
    },
    /* Not `input: true`, like Update Set Lens: on a record's page it opens
     * on that record without asking, and only elsewhere shows the input row,
     * whose label and placeholder are these. */
    {
      id: "version-lens",
      favoriteKey: "version-lens",
      label: "Version Lens",
      description: "See which update sets hold this record, and which version runs…",
      keywords: [
        "collision", "conflict", "competing", "overwrite", "update set", "customer update",
        "sys_update_xml", "sys_update_version", "captured", "version", "who changed", "history",
      ],
      group: "Record",
      inputLabel: "Record link, sys_id or update name",
      placeholder: "a record's link (its table is in it), its sys_id, or an update name",
      keepOpen: true,
      run: openVersionLens,
    },
    {
      id: "prefill-variables",
      label: "Variable Prefill",
      description: "Copy variable values from another ticket…",
      keywords: [
        "variable", "prefill", "copy", "ritm", "sctask", "req", "catalog", "portal", "clone",
        "instance", "case",
      ],
      group: "Catalog",
      input: true,
      inputLabel: "Source ticket, sys_id or link",
      placeholder: "RITM/SCTASK/REQ/case number, sys_id, or a ticket link",
      keepOpen: true,
      argExtras: (context) => mountPrefillSourcePicker(context),
      run: (value) => prefillPortalVariablesFromTicket(value, prefillSourcePicker()),
    },
    // "Copy portal variable debug info" was unlisted in 0.10.0. It reports the
    // last prefill run's internals, which is a diagnostic for developing that
    // feature rather than something to hand a user, and it says nothing useful
    // unless a prefill has just run. copyPortalVariableDebugInfo() and the
    // GET_PORTAL_VARIABLE_DEBUG handler stay for debugging prefill by hand.
    {
      id: "show-variable-values",
      label: "Variable Values",
      description: "Inspect current catalog-variable values",
      keywords: ["variable", "value", "values", "form", "hidden", "catalog", "ui policy", "client script", "variable set", "sc_cat_item"],
      group: "Catalog",
      keepOpen: true,
      run: showVariableValues,
    },
    {
      id: "catalog-affecting-logic",
      label: "Catalog Logic",
      description: "Inspect catalog client scripts and UI policies",
      keywords: ["catalog", "client script", "ui policy", "onchange", "onload", "onsubmit", "affects", "debug", "logic", "catalog_script_client", "catalog_ui_policy"],
      group: "Catalog",
      keepOpen: true,
      run: showCatalogInsight,
    },
    {
      id: "toggle-variable-insight",
      label: "Variable Insight",
      description: "Mark each variable that scripts or UI policies act on",
      keywords: ["variable", "icon", "client script", "ui policy", "onchange", "action", "affects", "catalog", "insight", "double click", "alt"],
      group: "Catalog",
      hint: "Alt+double-click",
      keepOpen: true,
      run: () => broadcastFrameCommand("TOGGLE_VARIABLE_INSIGHT"),
    },
    {
      id: "code-search",
      label: "Code Search",
      description: "Search verified code and configuration…",
      keywords: [
        "code", "search", "grep", "find", "source", "script", "ref qual",
        "reference qualifier", "dictionary", "transform", "variable",
        "script include", "business rule",
      ],
      group: "Tools",
      input: true,
      inputLabel: "Search term",
      placeholder: "text to find; optional table:<name>",
      /* No keepOpen: the palette closes on Enter and the search runs on into
       * its own panel, rather than sitting on top of the results. */
      run: (arg) => {
        const term = (arg || "").trim();
        if (!term) return;
        return runCodeSearch(term);
      },
    },
    {
      id: "impersonate",
      label: "Impersonate",
      description: "Find a user by identity, role or group and start impersonation",
      keywords: [
        "user", "username", "email", "role", "group", "member", "country", "test",
        "impersonator", "switch user",
      ],
      /* Tools, not Record: it changes the session, not the open record. */
      group: "Tools",
      run: openImpersonate,
    },
    {
      id: "refresh-code-search-coverage",
      label: "Search Sources",
      description: "Refresh available Code Search sources",
      keywords: [
        "code search", "coverage", "index", "sources", "stale", "cache",
        "refresh", "recheck", "search group", "sn_codesearch", "missing hits",
      ],
      group: "Tools",
      keepOpen: true,
      run: refreshCodeSearchCoverage,
    },
    /* "Update Set Lens" is three words: the owner's deliberate exception to
     * the two-word rule. Not `input: true`: on a set's form it opens on that
     * set without asking, and only elsewhere shows the input row, whose label
     * and placeholder are these. */
    {
      id: "update-set-lens",
      favoriteKey: "update-set-lens",
      label: "Update Set Lens",
      description: "Check an update set for stale updates and where it has moved…",
      keywords: [
        "update set", "sys_update_set", "customer update", "sys_update_xml", "stale",
        "collision", "version", "promote", "retrieved", "preview", "commit",
      ],
      group: "Tools",
      inputLabel: "Update set name, sys_id or link",
      placeholder: "update set name, sys_id, or a link to it",
      keepOpen: true,
      run: openUpdateSetLens,
    },
    {
      id: "open-table-list",
      label: "Table List",
      description: "Open a list for a named table…",
      keywords: ["navigate", "jump", "list", "table", "open"],
      group: "Navigate",
      input: true,
      inputLabel: "Table name",
      placeholder: "table name (e.g. incident)",
      run: (arg) => {
        if (!arg) return;
        navTo("/" + arg.trim() + "_list.do");
      },
    },
    {
      id: "open-table-new",
      label: "New Record",
      description: "Open a new record form for a named table…",
      keywords: ["new", "create", "insert", "table"],
      group: "Navigate",
      input: true,
      inputLabel: "Table name",
      placeholder: "table name (e.g. incident)",
      run: (arg) => {
        if (!arg) return;
        navTo("/" + arg.trim() + ".do?sys_id=-1");
      },
    },
    ...DEV_LINKS.map(([label, path]) => ({
      id: "devlink-" + path,
      label,
      description: "Open " + label,
      keywords: [label.toLowerCase(), "dev", "link"],
      group: "Dev Links",
      run: () => navTo(path),
    })),
  ];
  return validatePaletteCommands(commandsForAccess(cmds));
}

/* =====================================================================
 * TRANSLATION LENS
 *
 * The engine and Opus panel are lazy. The panel boundary is deliberately
 * object-shaped so progressive and stale-run metadata cannot be confused with
 * rendered instance strings:
 *
 *   open({ fingerprint, context, callbacks })
 *   setProgress({ fingerprint, phase, detail })
 *   showResults({ fingerprint, result, section, partial })
 *   showError({ fingerprint, message })
 *   close({ fingerprint, reason })
 *   formatResultsAsText(result)
 *
 * This file validates and calls that contract. It never supplies a substitute
 * visual implementation when translation_lens_ui.js is absent.
 * ===================================================================== */

const TRANSLATION_LENS_UI_METHODS = [
  "open",
  "setProgress",
  "showResults",
  "showError",
  "close",
  "formatResultsAsText",
];
const TRANSLATION_LENS_PANEL_TIMEOUT_MS = 60000;
let translationLensRunSequence = 0;

function translationLensWithTimeout(promise) {
  let timer;
  return Promise.race([
    Promise.resolve(promise).finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = setTimeout(() => {
        const error = new Error(
          "Translation reads exceeded 60 seconds; remaining sections are unavailable."
        );
        error.code = "translation-timeout";
        reject(error);
      }, TRANSLATION_LENS_PANEL_TIMEOUT_MS);
    }),
  ]);
}

/* ---------------------------------------------------------------------------
   Translation Assistant (phase 2: the read path).

   Hands the untranslated, unlocked strings of a catalog item or record producer
   to the user's own AI tool, as JSON that carries its own instructions. Nothing
   here writes to the page, creates a record, or publishes: filling the page
   model and pressing Publish are the user's own later steps.
   --------------------------------------------------------------------------- */
const TRANSLATION_ASSISTANT_UI_METHODS = ["open", "showDraft", "showError", "close"];
/* The comparison page's UI page name. Matched against the decoded URL rather
 * than location.pathname because the page usually runs inside gsft_main, where
 * the palette's own frame only sees it as a nav_to parameter. A URL match is
 * what decides whether the command is LISTED; whether the page is really there
 * and really in ad-hoc mode is settled by a probe when it RUNS, because a URL
 * is a claim and a scope is evidence. */
const LF_COMPARISON_PAGE_MARKER = "sn_lf_comparison_ui";
let translationAssistantRunSequence = 0;
/* The run whose save may still be in flight. Held so a replacement run can
 * recall it: the panel unmounts the old one without firing onClose, so being
 * superseded is silent everywhere except the queue that can still write. */
let translationAssistantActiveToken = "";

/* Tell the worker to drop a queued save. Fire and forget: the run it belongs
 * to is over either way, and there is nothing useful to do with a failure. */
function recallTranslationAssistantDraft(runToken) {
  if (!runToken) return;
  chrome.runtime
    .sendMessage({ type: "CANCEL_LF_ASSISTANT_DRAFT", runToken })
    .catch(() => {});
}

function translationAssistantUi() {
  const ui = globalThis.SNTranslationAssistantUI;
  const missing = TRANSLATION_ASSISTANT_UI_METHODS.filter(
    (method) => !ui || typeof ui[method] !== "function"
  );
  if (missing.length) {
    throw new Error(
      "Translation Assistant panel is awaiting its visual module (missing " +
      missing.join(", ") + ")."
    );
  }
  return ui;
}

async function ensureTranslationAssistantLoaded() {
  if (globalThis.SNTranslationAssistant && globalThis.SNTranslationAssistantUI) {
    translationAssistantUi();
    return true;
  }
  const response = await chrome.runtime.sendMessage({ type: "INJECT_TRANSLATION_ASSISTANT" });
  if (!response || !response.ok) {
    throw new Error((response && response.error) || "Couldn't load Translation Assistant.");
  }
  if (!globalThis.SNTranslationAssistant) {
    throw new Error("Translation Assistant engine did not load.");
  }
  translationAssistantUi();
  return true;
}

/* "French" rather than "fr" in the subtitle, the prompt and every line naming
 * the target language. The page scope carries only the codes; the engine builds
 * the sys_language query from them, and only from codes shaped like an id.
 * Best effort: a read that is refused, fails or finds nothing leaves the codes,
 * which is all the page had, and never stops the draft. */
async function translationAssistantLanguageNames(engine, context) {
  const query = engine.languageNameQuery(context);
  if (!query) return {};
  try {
    const rows = await snGetMany("sys_language", query, "id,name", 10);
    return engine.languageNames(rows, context);
  } catch (error) {
    return {};
  }
}

/* The panel's Fill. The worker does all of it -- parses the reply, finds its
 * draft, re-reads the page, re-checks every rule and fills what still passes --
 * because it holds the lock a fill needs. This side carries the request and
 * turns "that is not the comparison page" into the sentence the draft uses.
 * Nothing here gates on the run: a fill already handed to the worker cannot be
 * recalled, and the panel discards an answer for a run it no longer shows. */
async function fillTranslationAssistantReply(request) {
  const req = request || {};
  let response;
  try {
    response = await chrome.runtime.sendMessage({
      type: "APPLY_LF_ASSISTANT",
      replyText: typeof req.text === "string" ? req.text : "",
      include: Array.isArray(req.include) ? req.include : [],
      overrides: Array.isArray(req.overrides) ? req.overrides : [],
    });
  } catch (error) {
    /* The worker went away mid-request, so the fill may or may not have run. */
    return {
      ok: false,
      indeterminate: true,
      message: "Translation Assistant stopped answering while filling. Check the page before filling again.",
    };
  }
  if (!response) {
    return { ok: false, message: "Translation Assistant did not answer. Reload the page and try again." };
  }
  if (response.code === "no_page") {
    return Object.assign({}, response, { message: translationAssistantRefusal(response.rejected) });
  }
  return response;
}

/* Why the draft could not be made, in the user's terms. The worker reports each
 * frame it asked, so "the page is open but not in ad-hoc mode" and "this is not
 * the comparison page at all" get different sentences. */
function translationAssistantRefusal(rejected) {
  const frames = Array.isArray(rejected) ? rejected : [];
  const lfFrame = frames.find((frame) => frame.isLfPage);
  if (lfFrame && lfFrame.isAdhoc === false) {
    return "This comparison page is not in ad-hoc mode. Translation Assistant only " +
      "handles the ad-hoc view reached from a catalog item's Edit Translations button.";
  }
  if (lfFrame) {
    return "The comparison page is open but Translation Assistant could not read it" +
      (lfFrame.why ? " (" + lfFrame.why + ")." : ".");
  }
  /* A negative answer from one frame says nothing about a frame that never
   * answered (ARCHITECTURE.md). When the frame that would hold the page timed
   * out or threw, "this is not the comparison page" is a conclusion nothing
   * supports -- and telling a user who is already looking at that page to go
   * and find it is the worst answer available. */
  const silent = frames.filter((frame) => frame.answered === false);
  if (silent.length || !frames.length) {
    const why = silent.length ? String(silent[0].why || "") : "";
    return "Translation Assistant could not read this page's frames" +
      (why ? " (" + why + ")" : "") +
      ". Reload the page and run it again.";
  }
  return "Open a catalog item or record producer and press Edit Translations, then " +
    "run Translation Assistant on that page.";
}

async function runTranslationAssistant() {
  const runId = ++translationAssistantRunSequence;
  const fingerprint = "ta-" + runId + "-" + Date.now();
  /* The panel discards a late call by fingerprint, but it can only do that once
   * it has been opened and only for what it renders. Two things sit outside
   * that: the decision to open at all, and the write to a draft store that
   * outlives the panel. Both are gated here instead. A run stops being current
   * when the user dismisses it (onClose below) or when a later run starts. */
  const current = () => translationAssistantRunSequence === runId;
  /* This run supersedes whatever was on screen, which is the same thing a
   * dismissal does and needs the same recall. Sent before anything else
   * because a run that fails to load still supersedes its predecessor. */
  recallTranslationAssistantDraft(translationAssistantActiveToken);
  translationAssistantActiveToken = fingerprint;
  let ui;
  try {
    await ensureTranslationAssistantLoaded();
    ui = translationAssistantUi();
  } catch (error) {
    if (current()) showToast(error && error.message ? error.message : String(error), true, 7000);
    return;
  }
  /* Loading is slow the first time, and a second invocation while it is in
   * flight is ordinary. Opening here would replace the panel the user is
   * already reading with an older run's. */
  if (!current()) return;

  ui.open({
    fingerprint,
    context: {},
    callbacks: {
      /* The shared-translation list links to where each text is used. Same
       * route as Translation Lens: same-origin here, re-checked by the worker. */
      onOpenUrl: (url) => openTranslationUrl(url),
      onClose: () => {
        translationAssistantRunSequence++;
        /* The run gate stops this run doing anything further, but it cannot
         * reach a save already handed to the worker, which serialises its
         * writes and may still be holding this one in a queue. Recall it by
         * token: a draft nobody saw must not evict one they downloaded. */
        /* Only while this run's save may still be in flight. Once it has
         * landed the token is cleared, and recalling a write that already
         * happened would just crowd the worker's short early-recall history. */
        if (translationAssistantActiveToken === fingerprint) {
          translationAssistantActiveToken = "";
          recallTranslationAssistantDraft(fingerprint);
        }
      },
      onNotify: (message, isError) => showToast(message, !!isError, isError ? 7000 : 4000),
      onFill: (request) => fillTranslationAssistantReply(request),
    },
  });

  try {
    const response = await chrome.runtime.sendMessage({ type: "GET_LF_ASSISTANT_CONTEXT" });
    /* Dismissed while the page was being read. Nothing is shown and, more to
     * the point, nothing is saved: a draft the user never saw would still take
     * a slot in the capped store and could evict one they had downloaded. */
    if (!current()) return;
    if (!response || !response.ok) {
      throw new Error((response && response.error) || "The page context could not be read.");
    }
    if (!response.selected) {
      ui.showError({ fingerprint, message: translationAssistantRefusal(response.rejected) });
      return;
    }
    const context = response.selected.context || {};
    const engine = globalThis.SNTranslationAssistant;
    const names = await translationAssistantLanguageNames(engine, context);
    /* Dismissed during the name read: the same rule as the page read above. */
    if (!current()) return;
    /* The frame id is deliberately not kept. It is a browser handle a reload
     * invalidates, the apply route resolves its own frame again, and caching it
     * would refuse a returning draft for no reason. */
    const draft = engine.buildDraft({
      content: context.content,
      /* Which rich-text fields have a ready editor to be filled through. */
      richEditors: context.richEditors,
      artifactInternalName: context.artifactInternalName,
      artifactSysId: context.artifactSysId,
      sourceLanguage: context.sourceLanguage,
      targetLanguage: context.targetLanguage,
      sourceLanguageName: names.sourceLanguageName,
      targetLanguageName: names.targetLanguageName,
    });

    /* Persisted before it is shown, so a file the user downloads is always
     * addressable by a reply -- the failure that made the file route's one
     * advantage over the clipboard imaginary. */
    const saved = await chrome.runtime.sendMessage({
      type: "SAVE_LF_ASSISTANT_DRAFT",
      draft: engine.storedDraft(draft),
      /* The worker serialises its writes, so this can sit in a queue for as
       * long as another save takes. The token is what lets a dismissal in that
       * window recall it -- see onClose above. */
      runToken: fingerprint,
    });
    if (!current()) return;
    if (!saved || !saved.ok) {
      throw new Error((saved && saved.error) || "The draft could not be held for your reply.");
    }

    /* The save has landed, so there is nothing left to recall: a later run
     * that superseded this one would be cancelling a write that already
     * happened. */
    if (translationAssistantActiveToken === fingerprint) translationAssistantActiveToken = "";
    ui.showDraft({ fingerprint, draft });
  } catch (error) {
    /* An abandoned run has nobody to report to, and a toast would appear over
     * whatever the user moved on to. */
    if (!current()) return;
    const message = error && error.message ? error.message : String(error);
    if (!ui.showError({ fingerprint, message })) showToast(message, true, 7000);
  }
}

function translationLensUi() {
  const ui = globalThis.SNTranslationLensUI;
  const missing = TRANSLATION_LENS_UI_METHODS.filter(
    (method) => !ui || typeof ui[method] !== "function"
  );
  if (missing.length) {
    throw new Error(
      "Translation Lens panel is awaiting its visual module (missing " +
      missing.join(", ") + ")."
    );
  }
  return ui;
}

async function ensureTranslationLensLoaded() {
  if (globalThis.SNTranslationLens && globalThis.SNTranslationLensUI) {
    translationLensUi();
    return true;
  }
  const response = await chrome.runtime.sendMessage({ type: "INJECT_TRANSLATION_LENS" });
  if (!response || !response.ok) {
    throw new Error((response && response.error) || "Couldn't load Translation Lens.");
  }
  if (!globalThis.SNTranslationLens) {
    throw new Error("Translation Lens engine did not load.");
  }
  translationLensUi();
  return true;
}

async function getFormTranslationContext(fields, expectedIdentity) {
  const response = await chrome.runtime.sendMessage({
    type: "GET_FORM_TRANSLATION_CONTEXT",
    fields: Array.isArray(fields) ? fields : [],
    expectedIdentity: expectedIdentity || null,
  });
  if (!response || !response.ok) {
    throw new Error((response && response.error) || "Couldn't inspect the classic form.");
  }
  return response;
}

function translationFormFields(probe) {
  const table = String(probe && probe.table || "").toLowerCase();
  const seen = new Set();
  const fields = [];
  (probe && probe.labelIds || []).forEach((id) => {
    const parsed = parseClassicLabel({ id: String(id || "") });
    if (
      !parsed || String(parsed.table || "").toLowerCase() !== table ||
      !/^[a-z][a-z0-9_]*$/.test(String(parsed.field || "").toLowerCase())
    ) return;
    const field = String(parsed.field).toLowerCase();
    if (seen.has(field)) return;
    seen.add(field);
    fields.push({ field, label: field });
  });
  return fields;
}

/*
 * The question ids of the catalog variables a classic form carries. The
 * verified signal (customer case form, 2026-09-07) is the hidden
 * `#variable_map` element, whose `<item id>` children are the question
 * sys_ids the editor renders from; the worker probe lifts those as
 * `variableQuestionIds`. That editor's controls are `ni.QS<sys_id>` and its
 * label ids are `label_ni.QS<sys_id>`, so the `label.IO:<sys_id>` shape kept
 * below is only a fallback for an older editor and is not the reason this
 * works. None of these ids are fields, so translationFormFields drops them;
 * here they say the form carries variables this run does not check, and let
 * the engine find the owning item for the notice's link.
 */
function translationVariableQuestionIds(probe) {
  const seen = new Set();
  const ids = [];
  const add = (value) => {
    const questionId = String(value || "").toLowerCase();
    if (!/^[0-9a-f]{32}$/.test(questionId) || seen.has(questionId)) return;
    seen.add(questionId);
    ids.push(questionId);
  };
  (probe && probe.variableQuestionIds || []).forEach(add);
  (probe && probe.labelIds || []).forEach((id) => {
    const match = /^label\.(?:ni\.)?IO:([0-9a-f]{32})$/i.exec(String(id || ""));
    if (match) add(match[1]);
  });
  return ids;
}

function translationExpectedFormIdentity(probe) {
  return {
    table: String(probe.table || "").toLowerCase(),
    sysId: String(probe.sysId == null ? "" : probe.sysId).toLowerCase(),
    isNewRecord: Boolean(probe.isNewRecord),
    frameId: Number.isInteger(probe.frameId) ? probe.frameId : null,
  };
}

function translationContextFingerprint(value) {
  return [
    value.mode || "",
    value.surface || "",
    value.table || "",
    value.sysId || "",
    value.isNewRecord ? "new" : "saved",
    Number.isInteger(value.frameId) ? String(value.frameId) : "",
  ].join("\u0000");
}

function translationResponseRows(response, table) {
  if (!response || response.ok === false) {
    const error = new Error((response && response.error) || "Couldn't read " + table + ".");
    error.status = Number(response && response.status) || 0;
    throw error;
  }
  return Array.isArray(response.result) ? response.result : [];
}

async function corroborateCatalogTranslationContext(engine, sysId) {
  /* Accepted R1 residual limitation: this proves the candidate is an
   * sc_cat_item record, but it does not prove a stale URL cannot say item B
   * while the page-owned Angular model still shows item A. Reading that
   * uncontracted model is deferred to the later portal-specific slice. */
  if (!isSysId(sysId)) return null;
  const response = await engine.tableGet({
    table: "sc_cat_item",
    query: "sys_id=" + String(sysId).toLowerCase(),
    fields: "sys_id,name,sys_class_name",
    limit: 2,
    options: { displayAll: true, excludeRefLinks: true },
  });
  const row = translationResponseRows(response, "sc_cat_item").find(
    (item) => snFieldValue(item, "sys_id").toLowerCase() === String(sysId).toLowerCase()
  );
  if (!row) return null;
  const itemClass = snFieldValue(row, "sys_class_name") || "sc_cat_item";
  if (!/^[a-z][a-z0-9_]*$/.test(itemClass)) return null;
  const hierarchy = await engine.resolveHierarchy(itemClass, engine.tableGet);
  if (!hierarchy.tables.includes("sc_cat_item")) return null;
  return {
    sysId: String(sysId).toLowerCase(),
    table: itemClass,
    name: snFieldValue(row, "name"),
    hierarchy: hierarchy.tables,
  };
}

async function resolveTranslationLensContext(engine) {
  /* Refuse Workspace before any classic or catalog probe. A Workspace shell
   * can contain a real marker-matched classic frame, so checking later would
   * accidentally claim R1 support. Any record route counts, including an
   * unsaved one, which the saved-record parser would not recognise. */
  if (isWorkspaceRecordRoute(location.href)) {
    return { refused: true, message: TRANSLATION_LENS_WORKSPACE_MESSAGE };
  }

  const form = await getFormTranslationContext([], null);
  let catalogCandidate = currentCatalogItemDefinitionSysId();
  let formHierarchy = null;
  if (form.found) {
    formHierarchy = await engine.resolveHierarchy(form.table, engine.tableGet);
    if (
      !form.isNewRecord && formHierarchy.tables.includes("sc_cat_item") &&
      isSysId(form.sysId)
    ) {
      catalogCandidate = form.sysId;
    }
  }

  let catalog = null;
  if (isSysId(catalogCandidate)) {
    catalog = await corroborateCatalogTranslationContext(engine, catalogCandidate);
  }
  if (catalog && !form.found) {
    const resolved = {
      mode: "catalog",
      surface: "Service Portal catalog item",
      table: catalog.table,
      sysId: catalog.sysId,
      isNewRecord: false,
      frameId: 0,
      catalog,
      form: null,
    };
    resolved.fingerprint = translationContextFingerprint(resolved);
    return resolved;
  }
  if (catalog && form.found && formHierarchy && formHierarchy.tables.includes("sc_cat_item")) {
    const resolved = {
      mode: "catalog",
      surface: "Catalog definition form",
      table: catalog.table,
      sysId: catalog.sysId,
      isNewRecord: false,
      frameId: form.frameId,
      catalog,
      form,
    };
    resolved.fingerprint = translationContextFingerprint(resolved);
    return resolved;
  }
  if (form.found) {
    const resolved = {
      mode: "form",
      surface: "Classic form",
      table: form.table,
      sysId: form.sysId,
      isNewRecord: Boolean(form.isNewRecord),
      frameId: form.frameId,
      catalog: null,
      form,
    };
    resolved.fingerprint = translationContextFingerprint(resolved);
    return resolved;
  }
  if (form.probeInconclusive) {
    throw new Error("The classic form probe was inconclusive because a frame did not answer.");
  }
  return { refused: true, message: "Open a classic form or a catalog item first." };
}

function translationFormEngineContext(resolved) {
  const form = resolved.form;
  const expected = translationExpectedFormIdentity(form);
  return {
    mode: "form",
    surface: resolved.surface,
    table: form.table,
    sysId: form.sysId,
    isNewRecord: Boolean(form.isNewRecord),
    fields: translationFormFields(form),
    variableQuestionIds: translationVariableQuestionIds(form),
    loadValues: async (fields) => {
      const second = await getFormTranslationContext(fields, expected);
      if (!second.found) {
        const error = new Error("The form changed while Translation Lens was reading it.");
        error.code = "stale";
        throw error;
      }
      return { values: second.values || {} };
    },
  };
}

function translationEngineContext(resolved) {
  if (resolved.mode === "form") return translationFormEngineContext(resolved);
  const context = {
    mode: "catalog",
    surface: resolved.surface,
    table: resolved.catalog.table,
    sysId: resolved.catalog.sysId,
    catalogItemSysId: resolved.catalog.sysId,
  };
  if (resolved.form) context.formContext = translationFormEngineContext(resolved);
  return context;
}

async function translationContextStillCurrent(resolved) {
  if (isWorkspaceRecordRoute(location.href)) return false;
  if (resolved.form) {
    const expected = translationExpectedFormIdentity(resolved.form);
    const current = await getFormTranslationContext([], expected);
    return Boolean(current.found);
  }
  return currentCatalogItemDefinitionSysId().toLowerCase() === resolved.sysId;
}

function openTranslationUrl(url) {
  let target;
  try { target = new URL(String(url || ""), location.origin); } catch (error) {
    throw new Error("Translation link is invalid.");
  }
  if (target.origin !== location.origin) {
    throw new Error("Translation links must stay on this instance.");
  }
  return chrome.runtime.sendMessage({ type: "OPEN_URL", url: target.href });
}

const TRANSLATION_LENS_WORKSPACE_MESSAGE =
  "Translation Lens does not read Workspace forms yet. Open the record's " +
  "classic form and run it there.";

/*
 * Workspace fallback. The form probe needs a page-level g_form with the
 * record markers and label ids that encode table and field; a Workspace form
 * exposes neither, and reading it would need a per-surface shadow-DOM walker
 * verified the way Variable Values verifies each experience and table pair.
 * The route does name the record, so the palette notice carries a link to
 * its classic form in place of a bare unsupported message. Nothing opens
 * until the link is clicked: navigating away on the user's behalf read as
 * the command doing something other than what it says.
 *
 * Honest limits: the classic form renders its own view, so the audited field
 * set is the classic form's rather than the Workspace form's -- labels and
 * choices are per field and table, so every field both views share gets the
 * same answer. An unsaved Workspace record has no sys_id in the route and is
 * not offered a link.
 */
function classicFormUrlForWorkspaceRoute(route, origin) {
  if (!route) return "";
  const table = String(route.table || "").toLowerCase();
  const sysId = String(route.sysId || "").toLowerCase();
  if (!/^[a-z][a-z0-9_]*$/.test(table) || !/^[0-9a-f]{32}$/.test(sysId)) return "";
  return String(origin || "") + "/" + table + ".do?sys_id=" + sysId;
}

function showTranslationLensWorkspaceNotice() {
  const route = workspaceRecordContextFromText(location.href);
  const url = classicFormUrlForWorkspaceRoute(route, location.origin);
  if (!url || !paletteToast) {
    showToast(TRANSLATION_LENS_WORKSPACE_MESSAGE, true, 7000);
    return;
  }
  /* Same slot and lifetime as showCopyFallback: the notice stays until the
   * palette closes or another toast replaces it, so the link cannot vanish
   * mid-read. */
  clearTimeout(showToast._t);
  paletteToast.innerHTML = "";
  const lead = document.createElement("span");
  lead.textContent = "Translation Lens does not read Workspace forms yet. ";
  const link = document.createElement("a");
  link.href = url;
  link.textContent = "Open this record's classic form";
  link.addEventListener("click", (event) => {
    event.preventDefault();
    closePalette();
    Promise.resolve()
      .then(() => openTranslationUrl(url))
      .catch((error) => showToast(String(error.message || error), true, 7000));
  });
  const tail = document.createElement("span");
  tail.textContent = " and run Translation Lens there.";
  paletteToast.appendChild(lead);
  paletteToast.appendChild(link);
  paletteToast.appendChild(tail);
  paletteToast.className = "err";
  paletteToast.style.display = "block";
  link.focus();
}

async function showTranslationLens() {
  if (window !== window.top) return;
  if (isWorkspaceRecordRoute(location.href)) {
    showToast(TRANSLATION_LENS_WORKSPACE_MESSAGE, true, 7000);
    return;
  }
  showToast("Checking Translation Lens context…", false, 6000);
  try {
    await ensureTranslationLensLoaded();
  } catch (error) {
    showToast(String(error.message || error), true, 9000);
    return;
  }

  const engine = globalThis.SNTranslationLens;
  const ui = translationLensUi();
  let resolved;
  try {
    resolved = await resolveTranslationLensContext(engine);
  } catch (error) {
    showToast(String(error.message || error), true, 9000);
    return;
  }
  if (resolved.refused) {
    showToast(resolved.message, true, 7000);
    return;
  }

  const session = { latestResult: null, includeInactive: false };
  closePalette();
  ui.open({
    fingerprint: resolved.fingerprint,
    context: {
      mode: resolved.mode,
      surface: resolved.surface,
      table: resolved.table,
      isNewRecord: resolved.isNewRecord,
    },
    callbacks: {
      /* Bumping unconditionally cancels whatever read is still in flight; if
       * none is, the bump costs nothing. */
      onClose: () => { translationLensRunSequence++; },
      onOpenUrl: openTranslationUrl,
      onCopyReport: () => ui.formatResultsAsText(session.latestResult),
      onLookupMessage: async (key) => {
        if (!session.latestResult || !session.latestResult.languages) {
          throw new Error("Wait for active languages to finish loading.");
        }
        return engine.lookupMessage(
          key, session.latestResult.languages, engine.tableGet, location.origin
        );
      },
      /* Inactive variables and choices are filtered before a row exists, so
       * the panel cannot apply this to a finished result -- it has to be read
       * again. The context, and therefore the fingerprint, is unchanged, so
       * the results land in the panel that is already open. */
      onSetIncludeInactive: (flag) => {
        session.includeInactive = Boolean(flag);
        readTranslationLens(resolved, ui, engine, session);
      },
    },
  });
  await readTranslationLens(resolved, ui, engine, session);
}

const TRANSLATION_LENS_CONTEXT_CHANGED =
  "The page context changed while Translation Lens was reading it. Run it again.";

async function readTranslationLens(resolved, ui, engine, session) {
  const runId = ++translationLensRunSequence;
  const isCurrent = () => runId === translationLensRunSequence;
  ui.setProgress({
    fingerprint: resolved.fingerprint,
    phase: "starting",
    detail: "Reading active languages",
  });

  const engineContext = translationEngineContext(resolved);
  /* The engine builds every list and prefilled-new-record URL against this
   * origin and validates it as a ServiceNow host; without it a row simply
   * carries no link. It never navigates -- openTranslationUrl does, and
   * re-checks same-origin before OPEN_URL. */
  engineContext.origin = location.origin;
  engineContext.includeInactive = Boolean(session.includeInactive);
  engineContext.onProgress = (progress) => {
    if (!isCurrent()) return;
    ui.setProgress(Object.assign({ fingerprint: resolved.fingerprint }, progress));
  };
  /* A section is drawn only after the page is confirmed to still be the
   * record the run started on. The checks are serialised so sections land in
   * engine order, and a changed page discards everything drawn and cancels
   * the run's remaining results rather than leaving stale rows under an
   * error banner. */
  let sectionGate = Promise.resolve();
  const contextChanged = () => {
    if (!isCurrent()) return;
    translationLensRunSequence++;
    ui.showError({
      fingerprint: resolved.fingerprint,
      message: TRANSLATION_LENS_CONTEXT_CHANGED,
      discard: true,
    });
  };
  const deliver = (paint) => {
    sectionGate = sectionGate.then(async () => {
      if (!isCurrent()) return;
      let stillCurrent = false;
      try {
        stillCurrent = await translationContextStillCurrent(resolved);
      } catch (error) {
        stillCurrent = false;
      }
      if (!isCurrent()) return;
      if (!stillCurrent) {
        contextChanged();
        return;
      }
      paint();
    }).catch(() => {});
  };
  engineContext.onSection = (section) => {
    if (!isCurrent()) return;
    deliver(() => ui.showResults({
      fingerprint: resolved.fingerprint,
      section,
      partial: true,
    }));
  };
  /* A notice -- today, the variable editor this run does not check -- goes
   * through the same gate as a section, so it can never outlive the page it
   * describes. */
  engineContext.onNotice = (notice) => {
    if (!isCurrent()) return;
    deliver(() => ui.showResults({
      fingerprint: resolved.fingerprint,
      notice,
      partial: true,
    }));
  };

  try {
    const result = await translationLensWithTimeout(
      engine.run(engineContext, engine.tableGet)
    );
    if (!isCurrent()) return;
    await sectionGate;
    if (!isCurrent()) return;
    const stillCurrent = await translationContextStillCurrent(resolved);
    if (!isCurrent()) return;
    if (!stillCurrent) {
      contextChanged();
      return;
    }
    session.latestResult = result;
    ui.showResults({
      fingerprint: resolved.fingerprint,
      result,
      partial: false,
    });
  } catch (error) {
    if (!isCurrent()) return;
    ui.showError({
      fingerprint: resolved.fingerprint,
      message: String(error.message || error),
    });
    if (error && error.code === "translation-timeout") {
      translationLensRunSequence++;
    }
  }
}

/* =====================================================================
 * RECORD SEARCH
 *
 * The engine and panel are lazy because record lookup is occasional and needs
 * its own UI with separate table and term inputs. Reads use the single
 * token-bearing-frame transport in background.js, never the all-frame helper.
 * ===================================================================== */

let recordSearchSession = null;

async function ensureRecordSearchLoaded() {
  if (globalThis.SNRecordSearch && globalThis.SNRecordSearchUI) return true;
  const response = await chrome.runtime.sendMessage({ type: "INJECT_RECORD_SEARCH" });
  if (!response || !response.ok) {
    throw new Error((response && response.error) || "Couldn't load Record Search.");
  }
  return Boolean(globalThis.SNRecordSearch && globalThis.SNRecordSearchUI);
}

async function openRecordSearch() {
  await ensureRecordSearchLoaded();
  const engine = globalThis.SNRecordSearch;
  const ui = globalThis.SNRecordSearchUI;
  if (!recordSearchSession) recordSearchSession = engine.createSessionTracker();

  /* URL-only detection is deliberately conservative. The candidate is still
   * resolved through sys_db_object before it becomes selectable; no workspace
   * route discovery or guessed schema is involved. */
  const pageContext = recordContextFromText(location.href);
  const initialTable = pageContext.table && /^[a-z][a-z0-9_]*$/.test(pageContext.table)
    ? pageContext.table.toLowerCase()
    : null;

  const runCurrent = async (operation) => {
    const sessionId = recordSearchSession.next();
    const isStale = () => !recordSearchSession.isCurrent(sessionId);
    return operation(isStale);
  };

  /* Starred tables live in the worker, keyed by this tab's own instance; the
   * worker derives the instance from the sender, so none is sent. Reading the
   * list writes nothing. */
  const favoriteOp = (payload) => chrome.runtime.sendMessage(
    Object.assign({ type: "RECORD_LENS_FAVORITES" }, payload)
  );
  let favorites = [];
  let favoritesUnavailable = false;
  try {
    const listed = await favoriteOp({ op: "list" });
    if (listed && listed.ok && Array.isArray(listed.tables)) favorites = listed.tables;
    else favoritesUnavailable = true;
  } catch (_) {
    favoritesUnavailable = true;
  }
  /* One per panel: complete value lists are narrowed locally, and dropped
   * when the panel is opened again. */
  const filterValues = engine.createFilterValueLoader((table, field, term) =>
    engine.loadFilterValues(table, field, { origin: location.origin, term }));

  ui.open({
    initialTable,
    favorites,
    favoritesUnavailable,
    onFavoriteOp: favoriteOp,
    onCancel: () => recordSearchSession.cancel(),
    onFindTables: (input) => runCurrent(() => engine.findTables(input)),
    onResolveTable: (table, options) => runCurrent((isStale) => engine.resolveTableInfo(table, {
      origin: location.origin,
      shouldStop: isStale,
      rememberedFields: options && options.rememberedFields,
      rememberedColumns: options && options.rememberedColumns,
    })),
    /* Filter lookups are not session-tracked: they are read while choosing,
     * never alongside a search (the pickers are busy during one), and the
     * panel discards an answer for a table it no longer shows. */
    onFilterFields: (table) => engine.resolveFilterFields(table, { origin: location.origin }),
    onFilterValues: filterValues,
    onSearch: async (input) => {
      const filters = input && Array.isArray(input.filters) ? input.filters : [];
      const parsed = engine.parseSearch(input && input.table, input && input.term, {
        allowEmptyTerm: filters.length > 0,
      });
      if (!parsed.ok) {
        const error = new Error(parsed.error);
        error.code = parsed.code || "validation";
        throw error;
      }
      return runCurrent((isStale) => engine.runSearch(parsed, {
        origin: location.origin,
        shouldStop: isStale,
        fields: input && input.fields,
        rememberedFields: input && input.rememberedFields,
        columns: input && input.columns,
        rememberedColumns: input && input.rememberedColumns,
        filters,
      }));
    },
  });
}

/* =====================================================================
 * UPDATE SET LENS
 *
 * Orchestration only. The engine is update_set_lens.js and the panel is
 * update_set_lens_ui.js, both injected on first use. Same-instance reads go
 * through SN_UPDATE_SET_LENS_GET, which bounds each one. Check on another
 * instance goes through the worker's UPDATE_SET_REMOTE_CHECK, which hands
 * the reads to GlideLens's own content script in a tab of that instance:
 * exportUpdateSetStatus below, answering UPDATE_SET_EXPORT_STATUS there.
 * ===================================================================== */

const UPDATE_SET_LENS_UI_METHODS = ["open", "update", "setOrigins", "showRemote", "close", "isOpen"];
const UPDATE_SET_LENS_ENGINE_METHODS = [
  "resolveUpdateSetInput", "pageUpdateSet", "createSession", "remoteView", "remoteProblem",
];
/* The worker bounds the check itself. This only catches a reply that never
 * arrives, if the worker is torn down mid-read. */
const UPDATE_SET_REMOTE_REPLY_CEILING_MS = 240000;
let updateSetLensPanelSequence = 0;
/* The input row's chooser, while that row is open. */
let updateSetChooser = null;

/* The panel whose Check on is running, for the progress another instance's
 * tab relays: { kind, ui, token, remoteToken }. Update Set Lens and Version
 * Lens share the route, so a check claims this when it starts. The two
 * number their panels separately and can hold the same token, so a panel
 * releases it on close only when the ui and the token are both its own. */
let updateSetCheckPanel = null;

function claimUpdateSetCheckPanel(kind, ui, token, remoteToken) {
  updateSetCheckPanel = { kind, ui, token, remoteToken };
}

function releaseUpdateSetCheckPanel(ui, token) {
  if (updateSetCheckPanel && updateSetCheckPanel.ui === ui && updateSetCheckPanel.token === token) {
    updateSetCheckPanel = null;
  }
}

async function ensureUpdateSetLensLoaded() {
  if (!globalThis.SNUpdateSetLens || !globalThis.SNUpdateSetLensUI) {
    const response = await chrome.runtime.sendMessage({ type: "INJECT_UPDATE_SET_LENS" });
    if (!response || !response.ok) {
      throw new Error((response && response.error) || "Couldn't load Update Set Lens.");
    }
  }
  const engine = globalThis.SNUpdateSetLens;
  const ui = globalThis.SNUpdateSetLensUI;
  if (!engine || !ui) throw new Error("Update Set Lens did not load in this frame.");
  /* A half-loaded panel would take a click and do nothing with it. */
  const missing = UPDATE_SET_LENS_UI_METHODS.filter((name) => typeof ui[name] !== "function")
    .concat(UPDATE_SET_LENS_ENGINE_METHODS.filter((name) => typeof engine[name] !== "function"));
  if (missing.length) throw new Error("Update Set Lens is incomplete.");
  return true;
}

function updateSetLensContext(extra) {
  return Object.assign({ origin: location.origin, sysIdFromText }, extra || {});
}

function hidePaletteToast() {
  clearTimeout(showToast._t);
  if (paletteToast) {
    paletteToast.style.display = "none";
    paletteToast.dataset.final = "";
  }
}

/* The palette command. On a set's form it opens on that set without asking;
 * anywhere else it asks for one (§3.2 of the plan). */
async function openUpdateSetLens() {
  try {
    await ensureUpdateSetLensLoaded();
  } catch (error) {
    showToast(String((error && error.message) || error), true, 7000);
    return;
  }
  const engine = globalThis.SNUpdateSetLens;
  const paletteAtStart = paletteHost;
  showToast("Looking for an update set on this page…", false, 0, { busy: true });
  let found = { kind: "none" };
  try {
    found = await engine.pageUpdateSet(location.href, updateSetLensContext({
      pageTable: recordContextFromText(location.href).table,
      currentSysId: getCurrentRecordSysId,
    }));
  } catch (error) {
    found = { kind: "none" };
  }
  /* Closed or reopened meanwhile: the person has moved on. */
  if (!paletteHost || paletteHost !== paletteAtStart) return;
  if (found.kind === "set" || found.kind === "retrieved") {
    closePalette();
    startUpdateSetLens(found, { pageSysId: found.pageSysId });
    return;
  }
  hidePaletteToast();
  showArgInput(updateSetLensInputCommand());
}

function updateSetLensInputCommand() {
  return {
    id: "update-set-lens",
    label: "Update Set Lens",
    inputLabel: "Update set name, sys_id or link",
    placeholder: "update set name, sys_id, or a link to it",
    keepOpen: true,
    argExtras: mountUpdateSetChooser,
    run: runUpdateSetLensInput,
  };
}

/* U1: when a name matches several sets they are listed here, under the
 * input, and nothing opens until one is picked. They are listed once typing
 * pauses (scheduleUpdateSetLookup), and by Enter at once. */
function mountUpdateSetChooser({ row, input, keydown }) {
  if (updateSetChooser) clearTimeout(updateSetChooser.timer);
  const chooser = document.createElement("div");
  chooser.id = "arg-chooser";
  chooser.className = "usl-chooser";
  chooser.setAttribute("role", "group");
  chooser.hidden = true;
  const hint = document.createElement("div");
  hint.id = "arg-hint";
  hint.className = "cmd-input-hint";
  /* It says what a pause found ("Press Enter to open …"), so it is read out. */
  hint.setAttribute("aria-live", "polite");
  hint.textContent = "Type a set's name or a story number: matching sets are listed as you type. " +
    "A sys_id or the set's link works too.";
  row.appendChild(chooser);
  row.appendChild(hint);
  input.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowDown" || chooser.hidden) return;
    const first = chooser.querySelector("button");
    if (!first) return;
    event.preventDefault();
    first.focus();
  });
  /* `typed` and `lone` say which text the list or the lone match on screen
   * answers. Both are compared with the text before use, so typing need not
   * clear them: typed away and back, what is on screen still answers it. */
  const state = {
    chooser, hint, input, keydown, typed: null,
    /* What a pause found: the one set Enter would open, for this text. */
    lone: null,
    timer: null,
    /* Bumped by every keystroke and every lookup, so only the newest
     * answer lands: an Enter's answer for "Fix" is dropped once the person
     * types on, even before the next pause asks. */
    asked: 0,
    idleHint: hint.textContent,
    /* The hint that went with the answer on screen. */
    answeredHint: "",
  };
  input.addEventListener("input", () => {
    if (updateSetChooser !== state) return;
    state.asked += 1;
    /* An Enter's busy line or its "not found" was for older text. */
    hidePaletteToast();
    /* The line under the input follows the text at once, not after the
     * pause: back to what is on screen when the text is answered again, and
     * no longer naming a lone match that Enter would not open. Unchanged
     * text is not set again, because the line is read out. */
    const text = String(input.value || "").trim();
    let next = null;
    if (updateSetAnswerOnScreen(state, text)) next = state.answeredHint;
    else if (state.lone && hint.textContent === state.answeredHint) next = state.idleHint;
    if (next !== null && hint.textContent !== next) hint.textContent = next;
    scheduleUpdateSetLookup(state);
  });
  updateSetChooser = state;
}

function updateSetChoiceMeta(set) {
  return [
    set.stateLabel,
    set.scope,
    set.createdBy ? "created by " + set.createdBy : "",
    set.updatedOn ? "updated " + set.updatedOn : "",
  ].filter(Boolean).join(" · ");
}

/* Every listed set has a tick box beside its name: a name opens that set
 * alone, and two or more ticked sets can be checked together. A story
 * number's list comes oldest first with its live sets already ticked. */
function showUpdateSetChoices(result) {
  const state = updateSetChooser;
  if (!state || !state.chooser.isConnected) return;
  const { chooser, hint, keydown } = state;
  const story = result.kind === "story";
  /* A pause can replace the list while it is in use: removing the focused
   * control would drop focus out of the palette onto the page. Focus goes
   * back to the input, not onto the new list, where a key already on its way
   * (Space, Enter) would open a set the person never chose. */
  const hadFocus = focusInUpdateSetChoices(chooser);
  chooser.textContent = "";
  chooser.className = story ? "usl-chooser story" : "usl-chooser";
  chooser.setAttribute(
    "aria-label",
    story ? "Sets for " + result.story : result.kind === "choose" ? "Sets with this name" : "Sets whose names contain it"
  );
  const note = document.createElement("div");
  note.className = "usl-chooser-note";
  note.textContent = story
    ? result.sets.length + " sets for " + result.story + ", oldest first. Tick the ones to check together, or pick a name to open it alone."
    : result.kind === "choose"
      ? result.sets.length + " sets share this name. Pick one, or tick two or more to check together."
      : "No set is named exactly that. Sets whose names contain it:";
  chooser.appendChild(note);
  const ticked = new Set(story && Array.isArray(result.preselected) ? result.preselected : []);
  const together = document.createElement("button");
  together.type = "button";
  together.className = "usl-together";
  const refreshTogether = () => {
    const count = result.sets.filter((set) => ticked.has(set.sysId)).length;
    together.textContent = count >= 2
      ? "Check the " + count + " ticked sets together"
      : "Tick two or more sets to check them together";
    together.disabled = count < 2;
  };
  const rows = result.sets.map((set) => {
    const row = document.createElement("div");
    row.className = "usl-choice";
    const box = document.createElement("input");
    box.type = "checkbox";
    box.className = "usl-tick";
    box.checked = ticked.has(set.sysId);
    box.setAttribute("aria-label", "Include “" + (set.name || "Unnamed update set") + "”");
    box.addEventListener("change", () => {
      if (box.checked) ticked.add(set.sysId);
      else ticked.delete(set.sysId);
      refreshTogether();
    });
    const option = document.createElement("button");
    option.type = "button";
    option.className = "usl-option";
    const name = document.createElement("span");
    name.className = "usl-option-name";
    name.textContent = set.name || "Unnamed update set";
    if (set.isDefault) {
      const tag = document.createElement("span");
      tag.className = "usl-tag";
      tag.textContent = "Default";
      name.appendChild(tag);
    }
    const meta = document.createElement("span");
    meta.className = "usl-option-meta";
    meta.textContent = updateSetChoiceMeta(set);
    option.appendChild(name);
    option.appendChild(meta);
    option.addEventListener("click", () => pickUpdateSet(set));
    row.appendChild(box);
    row.appendChild(option);
    chooser.appendChild(row);
    return { box, option };
  });
  /* Up and Down move along a column (names, or tick boxes); Left and Right
   * cross between a row's tick box and its name. */
  const move = (event, index, column) => {
    if (event.key === "Escape") {
      keydown(event);
      return true;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      event.stopPropagation();
      const next = index + (event.key === "ArrowDown" ? 1 : -1);
      if (next < 0) state.input.focus();
      else if (rows[next]) rows[next][column].focus();
      else if (event.key === "ArrowDown" && !together.disabled) together.focus();
      return true;
    }
    if (event.key === "ArrowLeft" && column === "option") {
      event.preventDefault();
      event.stopPropagation();
      rows[index].box.focus();
      return true;
    }
    if (event.key === "ArrowRight" && column === "box") {
      event.preventDefault();
      event.stopPropagation();
      rows[index].option.focus();
      return true;
    }
    return false;
  };
  rows.forEach(({ box, option }, index) => {
    option.onkeydown = (event) => {
      if (move(event, index, "option")) return;
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        event.stopPropagation();
        option.click();
        return;
      }
      if (event.key !== "Tab") event.stopPropagation();
    };
    box.onkeydown = (event) => {
      if (move(event, index, "box")) return;
      /* Space ticks it, as a tick box does; Enter does too, here. */
      if (event.key === "Enter") {
        event.preventDefault();
        box.click();
      }
      if (event.key !== "Tab") event.stopPropagation();
    };
  });
  together.addEventListener("click", () => {
    const picked = result.sets.filter((set) => ticked.has(set.sysId));
    if (picked.length < 2) return;
    closePalette();
    startUpdateSetLens({ kind: "group", sets: picked, story: story ? result.story : "" }, {});
  });
  together.onkeydown = (event) => {
    if (event.key === "Escape") {
      keydown(event);
      return;
    }
    if (event.key === "ArrowUp" && rows.length) {
      event.preventDefault();
      event.stopPropagation();
      rows[rows.length - 1].option.focus();
      return;
    }
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      event.stopPropagation();
      together.click();
      return;
    }
    if (event.key !== "Tab") event.stopPropagation();
  };
  refreshTogether();
  chooser.appendChild(together);
  if (result.more) {
    const more = document.createElement("div");
    more.className = "usl-chooser-note";
    more.textContent = story
      ? "This story has more sets than shown; open a set's own link to check one of the rest."
      : "More sets share this name; type more of it or paste the sys_id.";
    chooser.appendChild(more);
  }
  chooser.hidden = false;
  hint.textContent = "Enter does nothing until a set is picked. Names match ignoring capitals and trailing spaces.";
  state.answeredHint = hint.textContent;
  if (hadFocus) state.input.focus();
}

/* Whether keyboard focus is on a control in the list. */
function focusInUpdateSetChoices(chooser) {
  const root = typeof chooser.getRootNode === "function" ? chooser.getRootNode() : document;
  for (let node = root && root.activeElement; node; node = node.parentNode) {
    if (node === chooser) return true;
  }
  return false;
}

/* Hidden and emptied: the palette's Tab trap skips only controls that are
 * hidden themselves, so rows left in a hidden list made Tab from the input
 * stop dead. Focus in the list goes back to the input. */
function hideUpdateSetChoices(state) {
  const hadFocus = focusInUpdateSetChoices(state.chooser);
  state.chooser.hidden = true;
  state.chooser.textContent = "";
  if (hadFocus) state.input.focus();
}

function pickUpdateSet(set) {
  closePalette();
  startUpdateSetLens({ kind: "set", set }, {});
}

async function runUpdateSetLensInput(value) {
  const engine = globalThis.SNUpdateSetLens;
  const state = updateSetChooser;
  const text = String(value || "").trim();
  /* Enter never picks: with the same text, the list on screen stands. */
  if (state && state.typed !== null && state.typed === text && !state.chooser.hidden) return;
  /* A pause already found the one set Enter would open. */
  const lone = state && state.lone && state.lone.text === text ? state.lone.result : null;
  if (state) {
    clearTimeout(state.timer);
    state.timer = null;
    state.asked += 1;
    state.typed = null;
    state.lone = null;
    hideUpdateSetChoices(state);
    state.hint.textContent = state.idleHint;
  }
  if (lone) {
    closePalette();
    startUpdateSetLens(lone, {});
    return;
  }
  const asked = state ? state.asked : 0;
  /* Typed on, Esc back to the commands, or the row opened again. */
  const superseded = () => Boolean(state) &&
    (state !== updateSetChooser || state.asked !== asked || !state.chooser.isConnected);
  const paletteAtStart = paletteHost;
  showToast("Looking up the update set…", false, 0, { busy: true });
  let result;
  try {
    result = await engine.resolveUpdateSetInput(text, updateSetLensContext({ shouldStop: superseded }));
  } catch (error) {
    result = { kind: "error", message: String((error && error.message) || error) };
  }
  if (!paletteHost || paletteHost !== paletteAtStart) return;
  if (superseded()) {
    /* After Esc the busy line is this Enter's alone. A newer row or a
     * newer lookup owns the line by now, so it is theirs to clear. */
    if (state === updateSetChooser && !state.chooser.isConnected) hidePaletteToast();
    return;
  }
  if (result.kind === "set" || result.kind === "retrieved") {
    closePalette();
    startUpdateSetLens(result, {});
    return;
  }
  if (result.kind === "choose" || result.kind === "suggest" || result.kind === "story") {
    hidePaletteToast();
    if (state) state.typed = text;
    showUpdateSetChoices(result);
    return;
  }
  showToast(result.message || "Couldn't find that update set.", true, 7000);
}

/*
 * Sets are listed once typing pauses, as Impersonate and Record Lens search.
 * Reported: that Enter was needed to see any set was not obvious. A pause
 * only ever lists. A lone match is named in the hint for Enter to open and is
 * never opened by the pause, because the name typed so far ("Fix") can be a
 * whole set's name while the person is still typing a longer one ("Fix login
 * V2"). Short text lists nothing: a name holding one or two letters is no
 * clue which set is meant. Enter still asks at any length.
 */
const UPDATE_SET_LOOKUP_DELAY_MS = 500;
const UPDATE_SET_LOOKUP_MIN_CHARS = 3;

function scheduleUpdateSetLookup(state) {
  clearTimeout(state.timer);
  state.timer = setTimeout(() => {
    state.timer = null;
    lookUpTypedUpdateSet(state);
  }, UPDATE_SET_LOOKUP_DELAY_MS);
}

/* Whether what is on screen already answers this text: the list a lookup
 * drew for it, or the lone match the hint names. */
function updateSetAnswerOnScreen(state, text) {
  return (state.typed === text && !state.chooser.hidden) || Boolean(state.lone && state.lone.text === text);
}

async function lookUpTypedUpdateSet(state) {
  if (state !== updateSetChooser || !state.chooser.isConnected) return;
  const text = String(state.input.value || "").trim();
  /* What is on screen already answers this text (a space typed and taken
   * back): asking again would cost the reads and reset the ticks. */
  if (updateSetAnswerOnScreen(state, text)) {
    state.hint.textContent = state.answeredHint;
    return;
  }
  const asked = ++state.asked;
  if (text.length < UPDATE_SET_LOOKUP_MIN_CHARS) {
    state.typed = null;
    state.lone = null;
    hideUpdateSetChoices(state);
    state.hint.textContent = text
      ? "Keep typing: sets are listed from " + UPDATE_SET_LOOKUP_MIN_CHARS + " characters."
      : state.idleHint;
    return;
  }
  const paletteAtStart = paletteHost;
  /* A newer keystroke, an Enter, or the palette closing drops this answer,
   * and stops its reads at the next one. */
  const superseded = () => state !== updateSetChooser || state.asked !== asked || !state.chooser.isConnected ||
    paletteHost !== paletteAtStart || String(state.input.value || "").trim() !== text;
  state.hint.textContent = "Looking for sets…";
  let result;
  try {
    result = await globalThis.SNUpdateSetLens.resolveUpdateSetInput(
      text, updateSetLensContext({ shouldStop: superseded })
    );
  } catch (error) {
    result = { kind: "error", message: String((error && error.message) || error) };
  }
  if (superseded()) return;
  if (result.kind === "choose" || result.kind === "suggest" || result.kind === "story") {
    state.typed = text;
    state.lone = null;
    showUpdateSetChoices(result);
    return;
  }
  state.typed = null;
  hideUpdateSetChoices(state);
  if (result.kind === "set" || result.kind === "retrieved") {
    state.lone = { text, result };
    const name = result.kind === "set" ? result.set && result.set.name : result.remote && result.remote.name;
    state.hint.textContent = "Press Enter to open " + (result.kind === "retrieved" ? "the retrieved set " : "") +
      "“" + (name || "Unnamed update set") + "”.";
    state.answeredHint = state.hint.textContent;
    return;
  }
  state.lone = null;
  state.hint.textContent = result.message || "Couldn't find that update set.";
}

async function loadUpdateSetCheckOrigins(ui, isCurrent) {
  try {
    const resp = await chrome.runtime.sendMessage({ type: "PREFILL_SOURCE_INSTANCES" });
    if (!isCurrent() || !resp || resp.ok !== true || !Array.isArray(resp.origins)) return;
    ui.setOrigins(resp.origins
      .filter((entry) => entry && typeof entry.origin === "string" && entry.origin !== location.origin)
      .map((entry) => ({ origin: entry.origin, label: String(entry.label || prefillInstanceLabel(entry.origin)) })));
  } catch (error) {
    /* No list is the same as no other instance open: the hint says how. */
  }
}

function startUpdateSetLens(resolution, options) {
  const engine = globalThis.SNUpdateSetLens;
  const ui = globalThis.SNUpdateSetLensUI;
  const token = ++updateSetLensPanelSequence;
  /* A run is bound to this panel: closing it, or opening another, drops
   * every late result. */
  const isCurrent = () => token === updateSetLensPanelSequence && ui.isOpen();
  const session = engine.createSession(
    resolution,
    updateSetLensContext({ shouldStop: () => !isCurrent() }),
    { pageSysId: (options && options.pageSysId) || "" }
  );
  const release = () => {
    if (token === updateSetLensPanelSequence) updateSetLensPanelSequence += 1;
    session.cancel();
    releaseUpdateSetCheckPanel(ui, token);
  };
  ui.open({
    view: session.view(),
    origins: [],
    /* This instance's name, as Check on names the other one. */
    here: prefillInstanceLabel(location.origin),
    callbacks: {
      onToggleBatch: (on) => session.setIncludeChildren(on),
      onToggleStory: (on) => session.setIncludeStory(on),
      onContinue: () => session.continue(),
      onCheckRemote: (origin, remoteToken) => checkUpdateSetElsewhere(session, origin, remoteToken, token),
      onOpenUrl: (url, opts) => openLensUrl(url, opts),
      onOpenRecord: (name, opts) => openUpdateRecord(name, opts),
      /* "Other sets holding it": Version Lens on that update's name, in
       * place of this panel. */
      onOpenVersionLens: async (name) => {
        try {
          await ensureVersionLensLoaded();
        } catch (error) {
          return { ok: false, message: String((error && error.message) || error) };
        }
        ui.close();
        release();
        return openVersionLensOnName(name);
      },
      onOpenRemote: (target, opts) => openOnCheckedInstance(target, opts),
      onCopy: (text) => copyText(text).then(() => true, () => false),
      onClose: release,
    },
  });
  session.onChange((view) => {
    if (isCurrent()) ui.update(view);
  });
  loadUpdateSetCheckOrigins(ui, isCurrent);
  session.prepare()
    .then(() => {
      if (isCurrent() && session.view().phase === "ready") return session.start();
      return null;
    })
    .catch(() => {});
}

async function checkUpdateSetElsewhere(session, origin, remoteToken, panelToken) {
  const engine = globalThis.SNUpdateSetLens;
  const ui = globalThis.SNUpdateSetLensUI;
  const live = () => panelToken === updateSetLensPanelSequence && ui.isOpen();
  const instance = prefillInstanceLabel(origin) || origin;
  let host = origin;
  try {
    host = new URL(origin).hostname;
  } catch (error) {}
  claimUpdateSetCheckPanel("update-set-lens", ui, panelToken, remoteToken);
  const request = session.remoteRequest();
  let backstop = null;
  let reply;
  try {
    reply = await Promise.race([
      chrome.runtime.sendMessage({
        type: "UPDATE_SET_REMOTE_CHECK",
        origin,
        setIds: request.setIds,
        records: request.records,
      }),
      new Promise((resolve) => {
        backstop = setTimeout(() => resolve({ ok: false, code: "timeout" }), UPDATE_SET_REMOTE_REPLY_CEILING_MS);
      }),
    ]);
  } catch (error) {
    reply = { ok: false, code: "failed" };
  } finally {
    clearTimeout(backstop);
  }
  if (!live()) return;
  if (!reply || reply.ok !== true) {
    ui.showRemote({ state: "error", message: engine.remoteProblem(reply, instance, host) }, remoteToken);
    return;
  }
  /* Rows that run another version there: where that version sits in each
   * update's own history, read here. A failure only leaves them unplaced. */
  let placed = null;
  try {
    placed = await session.placeRemote(reply, request, () => {
      if (live()) {
        ui.showRemote({
          state: "busy",
          message: "Finding what " + instance + " runs in " + (request.unit === "group" ? "these sets'" : "this set's") + " history…",
        }, remoteToken);
      }
    });
  } catch (error) {
    placed = null;
  }
  if (!live()) return;
  /* An answer that can't be drawn says so: left alone, the panel would stay
   * busy, with Check disabled, until another instance was chosen. */
  try {
    const shown = engine.remoteView(reply, request, session.view().rows, instance, origin, placed);
    ui.showRemote({
      state: "done",
      lines: shown.lines,
      sets: shown.sets,
      perRow: shown.perRow,
      parts: shown.parts,
      counts: shown.counts,
      links: shown.links,
    }, remoteToken);
  } catch (error) {
    if (live()) ui.showRemote({ state: "error", message: engine.remoteProblem({ ok: false, code: "malformed" }, instance, host) }, remoteToken);
  }
}

/* A lens link's OPEN_URL. `opts.background` (a middle-click or Ctrl-click)
 * opens the tab without switching to it; the flag is sent only then. */
function openLensUrl(url, opts) {
  const message = { type: "OPEN_URL", url };
  if (opts && opts.background === true) message.background = true;
  chrome.runtime.sendMessage(message).catch(() => {});
}

/* Open record: one lookup when clicked, then the same-origin OPEN_URL. */
async function openUpdateRecord(name, opts) {
  const engine = globalThis.SNUpdateSetLens;
  const found = await engine.recordUrl(name, updateSetLensContext());
  if (!found.ok) return found;
  openLensUrl(found.url, opts);
  return { ok: true };
}

/* A page on the instance checked. Only an origin and ids cross: the worker
 * builds the URL, and opens it only on an instance open in a tab here. */
async function openOnCheckedInstance(target, opts) {
  const instance = prefillInstanceLabel(target && target.origin) || "that instance";
  const message = { type: "UPDATE_SET_REMOTE_OPEN", origin: target && target.origin };
  if (target && target.name) message.name = target.name;
  else {
    message.table = target && target.table;
    message.sysId = target && target.sysId;
  }
  if (opts && opts.background === true) message.background = true;
  let reply;
  try {
    reply = await chrome.runtime.sendMessage(message);
  } catch (error) {
    reply = null;
  }
  if (reply && reply.ok === true) return { ok: true };
  if (reply && reply.code === "not-open") {
    return { ok: false, message: instance + " isn't open in a tab any more. Open it, sign in, then try again." };
  }
  return { ok: false, message: "GlideLens couldn't open that page on " + instance + "." };
}

/*
 * Check on, answered in a tab of the instance being checked
 * (UPDATE_SET_EXPORT_STATUS: from the worker only, top frame only).
 *
 * Update Set Lens may never have run in this tab, so this builds its seven
 * fixed reads itself and reads ONLY through SN_UPDATE_SET_LENS_GET, which
 * bounds each read: never snGetMany or the fan-out SN_TABLE_GET. Every read
 * carries this tab's origin and requires a token, because a token-less read
 * raises the browser's own sign-in dialog. It beats after every read itself:
 * snGetManyListeners hears only snGetMany. Record names are never echoed
 * back; each record's answer is its status, by index; for one that runs
 * something else there, when that version was saved and in which set,
 * that version's "guid:hash", and whether this update's own version was
 * there and has since been replaced; and the ids its links need: its
 * record's table and sys_id, and its version's.
 */
const UPDATE_SET_EXPORT_PROGRESS_MS = 250;
const UPDATE_SET_EXPORT_URL_CAP = 6000;
const UPDATE_SET_EXPORT_NAMES_PER_READ = 40;
const UPDATE_SET_EXPORT_SETS_PER_READ = 80;
const UPDATE_SET_EXPORT_COPIES_PER_SET = 20;
/* Retrieved copies one presence read asks for; a full answer is split. */
const UPDATE_SET_EXPORT_COPIES_PER_READ = 1000;
const UPDATE_SET_EXPORT_COPIES = 200;
const UPDATE_SET_EXPORT_RETRIEVED_FIELDS =
  "sys_id,state,remote_sys_id,origin_sys_id,update_set,commit_date,collisions,sys_created_on";
const UPDATE_SET_EXPORT_VERSION_FIELDS = "sys_id,name,state,update_guid,payload_hash,source,source_table,sys_created_on";
const UPDATE_SET_EXPORT_RECORD_FIELDS = "sys_id,sys_class_name,sys_update_name";
/* Where-saved notes, and the ids behind each row's links, stop at 64 KiB
 * each, well inside the worker's 256 KiB reply cap; the rows past either
 * keep their status and lose only the note or the links. */
const UPDATE_SET_EXPORT_SAVED_CHARS = 64 * 1024;
const UPDATE_SET_EXPORT_FOUND_CHARS = 64 * 1024;
/* Which version runs there, for a record that runs another one, as the
 * "guid:hash" an update's own history lists. The asking instance places it
 * in that history. Its own budget, smaller because each entry is: past it a
 * row keeps "runs another version" and loses only the placing. */
const UPDATE_SET_EXPORT_RUNNING_CHARS = 32 * 1024;
/* The worker refuses a reply over 256 KiB. Should every part fill its
 * budget at once, the placing goes first, so the check itself still lands. */
const UPDATE_SET_EXPORT_REPLY_ROOM = 248 * 1024;
/* Whether a record that runs another version there once had this update's
 * own version there: replaced (previous) or backed out. Read by name, never
 * by guid, few names a read because a record can have hundreds of versions;
 * one name alone may return more. No read starts this long into the export,
 * so the links still have their turn inside the worker's ceiling. */
const UPDATE_SET_EXPORT_REPLACED_STATES = "previous,backedout";
const UPDATE_SET_EXPORT_REPLACED_NAMES_PER_READ = 10;
const UPDATE_SET_EXPORT_REPLACED_PER_NAME = 250;
const UPDATE_SET_EXPORT_REPLACED_ONE_NAME = 1000;
const UPDATE_SET_EXPORT_REPLACED_BY_MS = 90 * 1000;
const UPDATE_SET_EXPORT_SAVED_FIELD = 200;
/* The record lookup only adds links, so it starts no read this long into
 * the export: with each read held to 30 s, the statuses still reach the
 * worker inside its 180 s ceiling, whatever the links cost. */
const UPDATE_SET_EXPORT_LINKS_BY_MS = 120 * 1000;

function updateSetExportRaw(row, field) {
  const value = row && row[field];
  if (value == null) return "";
  if (typeof value === "object") return value.value == null ? "" : String(value.value);
  return String(value);
}

function updateSetExportShown(row, field) {
  const value = row && row[field];
  if (value == null) return "";
  if (typeof value === "object") {
    if (value.display_value != null && value.display_value !== "") return String(value.display_value);
    return value.value == null ? "" : String(value.value);
  }
  return String(value);
}

function updateSetExportFailure(error) {
  const out = { code: error && error.status === 403 ? "refused" : "read-error" };
  if (error && typeof error.status === "number") out.status = error.status;
  if (out.code === "read-error") out.message = String((error && error.message) || "read failed").slice(0, 300);
  return out;
}

function updateSetExportChunks(names, limitFor, perRead = UPDATE_SET_EXPORT_NAMES_PER_READ) {
  const measure = (group) => {
    const params = new URLSearchParams();
    params.set("sysparm_query", "state=current^nameIN" + group.join(","));
    params.set("sysparm_fields", UPDATE_SET_EXPORT_VERSION_FIELDS);
    params.set("sysparm_limit", String(limitFor(group.length)));
    params.set("sysparm_display_value", "all");
    return location.origin.length + "/api/now/table/sys_update_version?".length + params.toString().length;
  };
  const chunks = [];
  let current = [];
  names.forEach((name) => {
    const next = current.concat([name]);
    if (current.length && (next.length > perRead || measure(next) > UPDATE_SET_EXPORT_URL_CAP)) {
      chunks.push(current);
      current = [name];
    } else {
      current = next;
    }
  });
  if (current.length) chunks.push(current);
  return chunks;
}

/* The verdict for one record against what runs there, by guid and hash
 * together. No newer or older claim: versions on two instances aren't
 * ordered. No current version is not absence. */
function updateSetExportStatus(record, versions) {
  if (!versions.length) return "none";
  if (versions.length > 1) return "unknown";
  const current = versions[0];
  if (!current.guid || !current.hash) return "unknown";
  if (current.guid === record.guid) return current.hash === record.hash ? "runs" : "conflict";
  return current.hash === record.hash ? "same" : "other";
}

/* When and where the version that runs there was saved, for a record that
 * runs something else there. A set shows as "<table label>: <name>", so
 * only the name is kept; any other source keeps its label. */
function updateSetExportSaved(version) {
  const out = {};
  if (version.savedOn) out.on = version.savedOn;
  if (version.source && version.sourceTable === "sys_update_set") {
    const at = version.source.indexOf(": ");
    out.set = at >= 0 ? version.source.slice(at + 2) : version.source;
  } else if (version.source) {
    out.from = version.source;
  }
  Object.keys(out).forEach((field) => { out[field] = out[field].slice(0, UPDATE_SET_EXPORT_SAVED_FIELD); });
  return Object.keys(out).length ? out : null;
}

async function exportUpdateSetStatus(msg) {
  const startedAt = Date.now();
  const requestId = typeof msg.requestId === "string" ? msg.requestId : "";
  const setIds = (Array.isArray(msg.setIds) ? msg.setIds : [])
    .filter((id) => typeof id === "string" && /^[0-9a-f]{32}$/.test(id))
    .slice(0, 1000);
  /* The worker checked these; a record that still fails is answered
   * "unknown" and never reaches a query. */
  const records = (Array.isArray(msg.records) ? msg.records : []).slice(0, 2000).map((record) => {
    const ok = record && typeof record.name === "string" && /^[A-Za-z0-9_.-]{1,250}$/.test(record.name) &&
      typeof record.guid === "string" && /^[0-9a-f]{32}$/.test(record.guid) &&
      typeof record.hash === "string" && /^-?[0-9]{1,10}$/.test(record.hash);
    return ok ? { name: record.name, guid: record.guid, hash: record.hash } : null;
  });
  let lastSentAt = 0;
  let pendingText = "";
  let timer = null;
  const send = () => {
    const payload = { type: "REMOTE_READ_PROGRESS", requestId };
    if (pendingText) payload.message = pendingText;
    pendingText = "";
    lastSentAt = Date.now();
    chrome.runtime.sendMessage(payload).catch(() => {});
  };
  /* At most one message per 250 ms, as Prefill's export; a heartbeat with no
   * text rides on the same message. */
  const report = (text) => {
    if (text) pendingText = text;
    if (timer) return;
    const wait = lastSentAt + UPDATE_SET_EXPORT_PROGRESS_MS - Date.now();
    if (wait <= 0) {
      send();
      return;
    }
    timer = setTimeout(() => {
      timer = null;
      send();
    }, wait);
  };
  /* These reads go to the route directly, not through the engine's readTable,
   * so they ask for the suppressed pagination header themselves: they are
   * built from the same long IN lists (set ids, 40 names a read), and can
   * meet the same HTTP 400. */
  const options = { expectedOrigin: location.origin, requireToken: true, suppressPagination: true };
  const read = async (table, query, fields, limit, displayAll) => {
    let resp;
    try {
      resp = await chrome.runtime.sendMessage({
        type: "SN_UPDATE_SET_LENS_GET",
        table,
        query,
        fields,
        limit,
        options: Object.assign({ displayAll: Boolean(displayAll) }, options),
      });
    } finally {
      report("");
    }
    if (!resp || resp.ok !== true) {
      const error = new Error((resp && resp.error) || "Couldn't read " + table);
      if (resp && typeof resp.status === "number") error.status = resp.status;
      throw error;
    }
    return Array.isArray(resp.result) ? resp.result : [];
  };
  const chunked = (ids, size) => {
    const out = [];
    for (let i = 0; i < ids.length; i += size) out.push(ids.slice(i, i + size));
    return out;
  };
  const inList = (field, ids) => (ids.length === 1 ? field + "=" + ids[0] : field + "IN" + ids.join(","));

  // Started, before the first read: the worker tells "nothing was listening"
  // from "the tab changed under the read" by whether this arrived.
  send();
  try {
    const copies = [];
    const perSet = new Map();
    const clones = [];
    let presenceFailure = null;
    const pushCopy = (row, index, match) => {
      const count = perSet.get(index) || 0;
      if (count >= UPDATE_SET_EXPORT_COPIES_PER_SET || copies.length >= UPDATE_SET_EXPORT_COPIES) return;
      perSet.set(index, count + 1);
      const updateSet = updateSetExportRaw(row, "update_set").toLowerCase();
      copies.push({
        set: index,
        match,
        sysId: updateSetExportRaw(row, "sys_id").toLowerCase(),
        state: updateSetExportRaw(row, "state").toLowerCase(),
        stateLabel: updateSetExportShown(row, "state"),
        retrievedOn: updateSetExportShown(row, "sys_created_on"),
        committedOn: updateSetExportShown(row, "commit_date"),
        collisions: updateSetExportShown(row, "collisions"),
        updateSet: /^[0-9a-f]{32}$/.test(updateSet) ? updateSet : "",
      });
    };
    /* Retrieved copies of `ids` by `field`, newest first. A full answer may
     * have left an older set's copies out, which would read as "not found",
     * so a full group is split and each half read again, down to one set,
     * whose newest copies are all that is kept anyway. */
    const readCopies = async (field, ids, take) => {
      const queue = chunked(ids, UPDATE_SET_EXPORT_SETS_PER_READ);
      while (queue.length) {
        const group = queue.shift();
        const rows = await read("sys_remote_update_set",
          inList(field, group) + "^ORDERBYDESCsys_created_on", UPDATE_SET_EXPORT_RETRIEVED_FIELDS,
          UPDATE_SET_EXPORT_COPIES_PER_READ, true);
        if (rows.length >= UPDATE_SET_EXPORT_COPIES_PER_READ && group.length > 1) {
          const middle = Math.ceil(group.length / 2);
          queue.unshift(group.slice(0, middle), group.slice(middle));
          continue;
        }
        take(group, rows);
      }
    };
    try {
      report("Reading retrieved copies…");
      /* 1. Retrieved copies of these sets, newest first. */
      await readCopies("remote_sys_id", setIds, (group, rows) => {
        rows.forEach((row) => {
          const index = setIds.indexOf(updateSetExportRaw(row, "remote_sys_id").toLowerCase());
          if (index < 0 || !group.includes(setIds[index])) return;
          pushCopy(row, index, "remote");
        });
      });
      /* 2. By origin, for the sets not found by id. */
      const missing = setIds.filter((id, index) => !perSet.has(index));
      await readCopies("origin_sys_id", missing, (group, rows) => {
        rows.forEach((row) => {
          const origin = updateSetExportRaw(row, "origin_sys_id").toLowerCase();
          if (!group.includes(origin)) return;
          pushCopy(row, setIds.indexOf(origin), "origin");
        });
      });
      /* 3. The local sets committed copies point at, validated first: a
       * missing link once built `sys_id=undefined`. */
      const localIds = Array.from(new Set(copies
        .filter((copy) => copy.state === "committed" && /^[0-9a-f]{32}$/.test(copy.updateSet))
        .map((copy) => copy.updateSet)));
      const locals = new Map();
      for (const group of chunked(localIds, UPDATE_SET_EXPORT_SETS_PER_READ)) {
        const rows = await read("sys_update_set", inList("sys_id", group), "sys_id,state,remote_sys_id", group.length + 1, true);
        rows.forEach((row) => {
          const id = updateSetExportRaw(row, "sys_id").toLowerCase();
          if (group.includes(id)) locals.set(id, row);
        });
      }
      copies.forEach((copy) => {
        const local = locals.get(copy.updateSet);
        if (!local) return;
        copy.localState = updateSetExportRaw(local, "state").toLowerCase();
        copy.localStateLabel = updateSetExportShown(local, "state");
        copy.linked = updateSetExportRaw(local, "remote_sys_id").toLowerCase() === copy.sysId;
      });
      /* 4. The same sys_id as a set here: clone lineage, not promotion. */
      for (const group of chunked(setIds, UPDATE_SET_EXPORT_SETS_PER_READ)) {
        const rows = await read("sys_update_set", inList("sys_id", group), "sys_id", group.length + 1, false);
        rows.forEach((row) => {
          const index = setIds.indexOf(updateSetExportRaw(row, "sys_id").toLowerCase());
          if (index >= 0 && group.includes(setIds[index]) && !clones.includes(index)) clones.push(index);
        });
      }
    } catch (error) {
      if (error && error.status === 401) throw error;
      presenceFailure = updateSetExportFailure(error);
    }

    /* 5. What runs there, 40 names a read under the URL cap. */
    const names = Array.from(new Set(records.filter(Boolean).map((record) => record.name)));
    const limitFor = (count) => count * 2 + 2;
    const queue = updateSetExportChunks(names, limitFor);
    const byName = new Map();
    const failedNames = new Set();
    const saturated = new Set();
    let refused = 0;
    let done = 0;
    while (queue.length) {
      const group = queue.shift();
      const limit = limitFor(group.length);
      let rows;
      try {
        rows = await read("sys_update_version",
          "state=current^" + inList("name", group), UPDATE_SET_EXPORT_VERSION_FIELDS, limit, true);
      } catch (error) {
        if (error && error.status === 401) throw error;
        if (error && error.status === 403) refused += 1;
        group.forEach((name) => failedNames.add(name));
        continue;
      }
      if (rows.length >= limit) {
        if (group.length === 1) saturated.add(group[0]);
        else queue.push(group.slice(0, Math.ceil(group.length / 2)), group.slice(Math.ceil(group.length / 2)));
        continue;
      }
      done += 1;
      report("Comparing versions… " + done + " read" + (done === 1 ? "" : "s"));
      rows.forEach((row) => {
        const name = updateSetExportRaw(row, "name");
        if (updateSetExportRaw(row, "state") !== "current" || !group.includes(name)) return;
        if (!byName.has(name)) byName.set(name, []);
        byName.get(name).push({
          sysId: updateSetExportRaw(row, "sys_id").toLowerCase(),
          guid: updateSetExportRaw(row, "update_guid"),
          hash: updateSetExportRaw(row, "payload_hash"),
          savedOn: updateSetExportShown(row, "sys_created_on"),
          source: updateSetExportRaw(row, "source") ? updateSetExportShown(row, "source") : "",
          sourceTable: updateSetExportRaw(row, "source_table"),
        });
      });
    }
    /* Every read failing is a failure of the check; some failing leaves those
     * records "unknown" and the rest stand. */
    let content = null;
    let saved = null;
    let running = null;
    let moved = null;
    let found = null;
    let contentFailure = null;
    if (names.length > 0 && failedNames.size === names.length) {
      contentFailure = refused ? { code: "refused", status: 403 } : { code: "read-error", message: "Version reads failed" };
    } else {
      content = records.map((record) => {
        if (!record || failedNames.has(record.name) || saturated.has(record.name)) return "unknown";
        return updateSetExportStatus(record, byName.get(record.name) || []);
      });
      let spent = 0;
      saved = content.map((status, index) => {
        if ((status !== "other" && status !== "same") || spent > UPDATE_SET_EXPORT_SAVED_CHARS) return null;
        const note = updateSetExportSaved(byName.get(records[index].name)[0]);
        if (note) spent += JSON.stringify(note).length;
        return note;
      });
      let runningSpent = 0;
      running = content.map((status, index) => {
        if (status !== "other" || runningSpent > UPDATE_SET_EXPORT_RUNNING_CHARS) return null;
        const version = byName.get(records[index].name)[0];
        if (!/^[0-9a-f]{32}$/.test(version.guid) || !/^-?[0-9]{1,10}$/.test(version.hash)) return null;
        const entry = version.guid + ":" + version.hash;
        runningSpent += entry.length + 3;
        return entry;
      });

      /* 6. For each record that runs another version: whether this update's
       * own version was here and has since been replaced or backed out. A
       * history is the order changes were committed on its own instance, so
       * a version it calls this set's parent can be newer work here; this is
       * what tells. true: it was here; false: read, and it wasn't; null: not
       * read (a failed or overfull read, or past the time limit), which the
       * asking instance must treat as unknown. Matched by guid in code. */
      const otherNames = Array.from(new Set(records
        .filter((record, index) => record && content[index] === "other")
        .map((record) => record.name)));
      const replacedLimitFor = (count) => (count === 1
        ? UPDATE_SET_EXPORT_REPLACED_ONE_NAME
        : count * UPDATE_SET_EXPORT_REPLACED_PER_NAME) + 1;
      const replacedQueue = updateSetExportChunks(otherNames, replacedLimitFor, UPDATE_SET_EXPORT_REPLACED_NAMES_PER_READ);
      const replacedGuids = new Map();
      const replacedRead = new Set();
      if (replacedQueue.length) report("Checking what was here before…");
      while (replacedQueue.length && Date.now() - startedAt < UPDATE_SET_EXPORT_REPLACED_BY_MS) {
        const group = replacedQueue.shift();
        const limit = replacedLimitFor(group.length);
        let rows;
        try {
          rows = await read("sys_update_version",
            "stateIN" + UPDATE_SET_EXPORT_REPLACED_STATES + "^" + inList("name", group), "name,state,update_guid", limit, false);
        } catch (error) {
          if (error && error.status === 401) throw error;
          continue;
        }
        if (rows.length >= limit) {
          if (group.length > 1) {
            replacedQueue.push(group.slice(0, Math.ceil(group.length / 2)), group.slice(Math.ceil(group.length / 2)));
          }
          continue;
        }
        rows.forEach((row) => {
          const name = updateSetExportRaw(row, "name");
          const state = updateSetExportRaw(row, "state");
          if (!group.includes(name) || (state !== "previous" && state !== "backedout")) return;
          if (!replacedGuids.has(name)) replacedGuids.set(name, new Set());
          replacedGuids.get(name).add(updateSetExportRaw(row, "update_guid"));
        });
        group.forEach((name) => replacedRead.add(name));
      }
      moved = content.map((status, index) => {
        if (status !== "other" || !replacedRead.has(records[index].name)) return null;
        const guids = replacedGuids.get(records[index].name);
        return Boolean(guids && guids.has(records[index].guid));
      });

      /* 7. Each record's own table and sys_id here, as ServiceNow's Show
       * Related Record finds them: sys_metadata by sys_update_name, latest
       * updated first. Its URL is shorter than the version read's, so the
       * same chunks fit. A failed read, or one the time limit leaves out,
       * costs only those records' links. */
      const own = new Map();
      const seen = new Set();
      const metaQueue = updateSetExportChunks(names, limitFor);
      if (metaQueue.length) report("Finding the records…");
      while (metaQueue.length && Date.now() - startedAt < UPDATE_SET_EXPORT_LINKS_BY_MS) {
        const group = metaQueue.shift();
        const limit = limitFor(group.length);
        let rows;
        try {
          rows = await read("sys_metadata", inList("sys_update_name", group) + "^ORDERBYDESCsys_updated_on",
            UPDATE_SET_EXPORT_RECORD_FIELDS, limit, false);
        } catch (error) {
          continue;
        }
        if (rows.length >= limit) {
          if (group.length > 1) metaQueue.push(group.slice(0, Math.ceil(group.length / 2)), group.slice(Math.ceil(group.length / 2)));
          continue;
        }
        const byFolded = new Map(group.map((name) => [name.trim().toLowerCase(), name]));
        rows.forEach((row) => {
          const name = byFolded.get(updateSetExportRaw(row, "sys_update_name").trim().toLowerCase());
          if (!name || seen.has(name)) return;
          seen.add(name);
          const table = updateSetExportRaw(row, "sys_class_name");
          const id = updateSetExportRaw(row, "sys_id").toLowerCase();
          if (/^[a-z][a-z0-9_]{0,79}$/.test(table) && /^[0-9a-f]{32}$/.test(id)) own.set(name, { table, id });
        });
      }
      let linkSpent = 0;
      found = records.map((record) => {
        if (!record || linkSpent > UPDATE_SET_EXPORT_FOUND_CHARS) return null;
        const out = {};
        const mine = own.get(record.name);
        if (mine) {
          out.table = mine.table;
          out.record = mine.id;
        }
        const versions = byName.get(record.name) || [];
        if (versions.length === 1 && /^[0-9a-f]{32}$/.test(versions[0].sysId)) out.version = versions[0].sysId;
        if (!Object.keys(out).length) return null;
        linkSpent += JSON.stringify(out).length;
        return out;
      });
    }
    const reply = {
      ok: true,
      copies: copies.map((copy) => {
        const out = {
          set: copy.set,
          match: copy.match,
          state: copy.state,
          stateLabel: copy.stateLabel,
          retrievedOn: copy.retrievedOn,
          committedOn: copy.committedOn,
          collisions: copy.collisions,
        };
        if (copy.localState) {
          out.localState = copy.localState;
          out.localStateLabel = copy.localStateLabel;
          out.linked = copy.linked;
        }
        return out;
      }),
      clones,
      content,
      saved,
      running,
      moved,
      found,
      presenceFailure,
      contentFailure,
    };
    /* Over the room, the placing goes first, then what was here before:
     * without either, no row can be shown as safe, only as different. */
    if (running && JSON.stringify(reply).length > UPDATE_SET_EXPORT_REPLY_ROOM) reply.running = null;
    if (moved && JSON.stringify(reply).length > UPDATE_SET_EXPORT_REPLY_ROOM) reply.moved = null;
    return reply;
  } catch (error) {
    // Every read here carried a token, so a 401 is the session, not the token.
    if (error && error.status === 401) {
      return { ok: false, error: { code: "signed-out", status: 401, message: "Not signed in" } };
    }
    const out = updateSetExportFailure(error);
    return { ok: false, error: out };
  } finally {
    clearTimeout(timer);
  }
}

/* =====================================================================
 * IMPERSONATE
 *
 * Orchestration only. The engine is impersonate.js, the panel is
 * impersonate_ui.js, and the single POST that changes the session lives in
 * background.js behind three narrow routes — this file never names a URL, a
 * method or a body, and never learns which account a Stop would return to.
 *
 * Reads go through the same bounded token-bearing-frame transport Record Lens
 * uses, which is why record_search.js is injected alongside.
 * ===================================================================== */

/* Pinned here so a rename in the panel cannot silently half-wire this flow. */
const IMPERSONATE_UI_METHODS = [
  "open",
  "showSearchBusy",
  "showResults",
  "showError",
  "showConfirmation",
  "showMutationState",
  "showCurrentState",
  "showRecent",
  "close",
  "isOpen",
];

let impersonateSession = null;
/*
 * A second tracker for the three pickers. Sharing one with the search would
 * mean a suggestion lookup silently discarding a search already in flight, and
 * a superseded lookup rendering "no matches" — which is a different and
 * untrue statement from "this was superseded".
 */
let impersonateLookupSession = null;
/* The list the panel is currently showing. A confirmed row is re-checked
 * against it before anything is sent, so a stale row from a superseded search
 * can never become the target. */
let impersonateRenderedResults = [];
/* ServiceNow's recent-impersonations list, as verified for this panel. A
 * confirmed row may come from here too: it was read through the same
 * eligibility gate as a search, in this panel's lifetime. */
let impersonateRecentUsers = [];
/* Loaded value lists, per attribute field, so typing filters what was already
 * read instead of re-reading it on every keystroke. Cleared with the panel. */
let impersonateValueCache = null;

async function ensureImpersonateLoaded() {
  if (globalThis.SNImpersonate && globalThis.SNImpersonateUI) return true;
  const response = await chrome.runtime.sendMessage({ type: "INJECT_IMPERSONATE" });
  if (!response || !response.ok) {
    throw new Error((response && response.error) || "Couldn't load Impersonate.");
  }
  const engine = globalThis.SNImpersonate;
  const ui = globalThis.SNImpersonateUI;
  if (!engine || !ui) throw new Error("Impersonate did not load in this frame.");
  /* Validate both globals after injection rather than assuming the files ran:
   * a half-loaded panel would take a click and do nothing with it. */
  const missing = IMPERSONATE_UI_METHODS.filter((name) => typeof ui[name] !== "function");
  if (missing.length) throw new Error("The Impersonate panel is incomplete.");
  return true;
}

/*
 * A definite success only. An indeterminate outcome never reaches here,
 * because reloading would destroy the one place the ambiguity is explained.
 * The top frame is what has to reload: the palette often runs in gsft_main,
 * and reloading that alone would leave the shell showing the old identity.
 */
function reloadAfterSessionChange() {
  setTimeout(() => {
    try {
      const top = window.top || window;
      top.location.reload();
    } catch (error) {
      /* Cross-origin top, which ServiceNow's own frames are not, but a portal
       * embedded elsewhere could be. Reloading this frame is still honest. */
      try { location.reload(); } catch (inner) { /* nothing left to try */ }
    }
  }, 700);
}

/*
 * ServiceNow's own recent-impersonations list, shown while the panel waits for
 * a question. The worker hands back ids only, and every account is re-read
 * through the search's eligibility gate, so one locked since it was last used
 * is left out rather than offered. A list that cannot be read is simply not
 * shown: it is a shortcut, and nothing else depends on it.
 */
async function loadImpersonateRecent(ui, engine, isClosed) {
  try {
    const recent = await chrome.runtime.sendMessage({ type: "SN_IMPERSONATE_RECENT" });
    if (isClosed() || !recent || !recent.ok || !Array.isArray(recent.sysIds)) return;
    if (!recent.sysIds.length) return;
    const found = await engine.readRecentUsers(recent.sysIds, {
      origin: location.origin,
      shouldStop: isClosed,
    });
    if (isClosed() || found.stale) return;
    impersonateRecentUsers = found.users || [];
    ui.showRecent(found);
  } catch (error) {
    /* Not being able to read the list is not worth a message. */
  }
}

async function refreshImpersonateState(ui) {
  try {
    const state = await chrome.runtime.sendMessage({ type: "SN_IMPERSONATE_STATE" });
    if (!ui.isOpen()) return;
    ui.showCurrentState(state || null);
  } catch (error) {
    /* Not knowing the state is not a reason to refuse the search. */
    if (ui.isOpen()) ui.showCurrentState(null);
  }
}

async function openImpersonate() {
  try {
    await ensureImpersonateLoaded();
  } catch (error) {
    showToast(String((error && error.message) || error), true, 7000);
    return;
  }
  const engine = globalThis.SNImpersonate;
  const ui = globalThis.SNImpersonateUI;
  if (!impersonateSession) impersonateSession = engine.createSessionTracker();
  if (!impersonateLookupSession) impersonateLookupSession = engine.createSessionTracker();
  impersonateRenderedResults = [];
  impersonateRecentUsers = [];
  impersonateValueCache = new Map();
  /* Per panel: a recent list still being read when this panel closes must
   * not land in the next one. */
  let panelClosed = false;

  /* Starting another search, changing or clearing the role or the group,
   * changing or clearing the attribute field or its value, and closing the
   * panel all supersede the search in flight, so a late result can never
   * repaint a newer question. */
  const runCurrent = (operation) => {
    const sessionId = impersonateSession.next();
    return operation(() => !impersonateSession.isCurrent(sessionId));
  };

  /* Picker lookups supersede each other, and nothing else. */
  const runLookup = (operation) => {
    const sessionId = impersonateLookupSession.next();
    return operation(() => !impersonateLookupSession.isCurrent(sessionId));
  };

  const schemaFor = (isStale) => engine.resolveUserSchema({
    origin: location.origin,
    shouldStop: isStale,
  });

  ui.open({
    onCancel: () => {
      panelClosed = true;
      impersonateSession.cancel();
      impersonateLookupSession.cancel();
      impersonateRenderedResults = [];
      impersonateRecentUsers = [];
      impersonateValueCache = null;
    },
    /* The engine's own rule, so the name field never sends a term the
     * search would refuse. */
    canSearchTerm: (term) => {
      const parsed = engine.parseSearch({ term });
      return parsed.ok ? { ok: true } : { ok: false, message: parsed.error };
    },
    onRoleChanged: () => impersonateSession.cancel(),
    onGroupChanged: () => impersonateSession.cancel(),
    onAttributeFieldChanged: () => impersonateSession.cancel(),

    onFindRoles: (input) => runLookup(async (isStale) => {
      const found = await engine.findRoles(input, { shouldStop: isStale });
      if (isStale() || found.stale) return { options: [] };
      return {
        options: (found.roles || []).map((role) => ({
          label: role.name,
          hint: role.description,
          value: role.sysId,
        })),
        note: found.truncated ? "More roles match — keep typing to narrow." : "",
      };
    }),

    onFindGroups: (input) => runLookup(async (isStale) => {
      const found = await engine.findGroups(input, { shouldStop: isStale });
      if (isStale() || found.stale) return { options: [] };
      return {
        options: (found.groups || []).map((group) => ({
          label: group.name,
          /* Still offered -- its members are still members -- but never
           * mistakable for an active group. */
          hint: group.active
            ? group.description
            : "Inactive group" + (group.description ? " · " + group.description : ""),
          value: group.sysId,
        })),
        note: found.truncated ? "More groups match — keep typing to narrow." : "",
      };
    }),

    onFindAttributeFields: (input) => runLookup(async (isStale) => {
      const schema = await schemaFor(isStale);
      if (isStale()) return { options: [] };
      const needle = String(input || "").trim().toLowerCase();
      /* Filtered locally and never truncated: the discovered list is short
       * enough to hold, and capping it could hide the one custom field an
       * instance actually stores what you are looking for in. */
      const options = (schema.attributeFields || [])
        .filter((field) => !needle ||
          field.label.toLowerCase().includes(needle) ||
          field.name.toLowerCase().includes(needle))
        .map((field) => ({
          label: field.label,
          hint: field.name,
          value: field.name,
          type: field.type,
        }));
      return { options };
    }),

    onFindAttributeValues: (fieldOption, input) => runLookup(async (isStale) => {
      if (!fieldOption) return { options: [], note: "Choose a field first." };
      const schema = await schemaFor(isStale);
      if (isStale()) return { options: [] };
      const field = (schema.attributeFields || [])
        .find((item) => item.name === fieldOption.value);
      if (!field) return { options: [], note: "That field is no longer offered here." };
      const term = String(input || "").trim();
      const cached = impersonateValueCache && impersonateValueCache.get(field.name);
      /* A complete list is filtered here; a capped one is re-read with the
       * term, because filtering the part that happened to fit would only ever
       * search that part. */
      const loaded = cached && !cached.truncated
        ? cached
        : await engine.loadAttributeValues(field, {
          schema,
          origin: location.origin,
          shouldStop: isStale,
          term,
        });
      if (isStale() || loaded.stale) return { options: [] };
      if (impersonateValueCache && !loaded.truncated) {
        impersonateValueCache.set(field.name, loaded);
      }
      const needle = term.toLowerCase();
      const values = needle
        ? (loaded.values || []).filter((item) => item.label.toLowerCase().includes(needle))
        : (loaded.values || []);
      return {
        options: values.map((item) => ({ label: item.label, value: item.value })),
        note: loaded.truncated
          ? "More values exist than can be listed — type to search them."
          : "",
      };
    }),

    onSearch: (request) => runCurrent(async (isStale) => {
      const parsed = engine.parseSearch(request);
      if (!parsed.ok) {
        const error = new Error(parsed.error);
        error.code = parsed.code || "validation";
        throw error;
      }
      const schema = await schemaFor(isStale);
      if (isStale()) return { stale: true };
      const result = await engine.runSearch(parsed, {
        origin: location.origin,
        shouldStop: isStale,
        schema,
      });
      if (isStale() || result.stale) return { stale: true };
      impersonateRenderedResults = result.results || [];
      return result;
    }),

    /* The confirmation's roles. Read-only, and the engine validates the
     * sys_id before any query is built from it. */
    onFindUserRoles: (user) => engine.readUserRoles(user && user.sysId, {
      origin: location.origin,
      shouldStop: () => panelClosed,
    }),

    onOpenUser: (user) => {
      try {
        chrome.runtime.sendMessage({
          type: "OPEN_URL",
          url: engine.buildUserUrl(location.origin, user),
        });
      } catch (error) {
        showToast("That result has no usable record link.", true);
      }
    },

    /*
     * The only thing that crosses to the worker is a username, and only after
     * the chosen row has been found again in a list this panel verified: the
     * current search's results, or the recent list. Nothing is re-read from
     * the DOM, and no table, URL, query or method is named here or anywhere
     * in this file.
     */
    onImpersonate: async (user) => {
      const chosen = (impersonateRenderedResults || [])
        .concat(impersonateRecentUsers || []).find((item) =>
        item.sysId === (user && user.sysId) && item.userName === (user && user.userName));
      if (!chosen) {
        return {
          ok: false,
          code: "validation",
          message: "That result is no longer part of the current list. Search again.",
        };
      }
      const valid = engine.validateUserName(chosen.userName);
      if (!valid.ok) return { ok: false, code: valid.code, message: valid.error };
      const outcome = await chrome.runtime.sendMessage({
        type: "SN_IMPERSONATE_START",
        userName: valid.userName,
      });
      if (outcome && outcome.ok) reloadAfterSessionChange();
      return outcome || { ok: false, code: "indeterminate", message: "" };
    },

    /* Carries no target. The worker knows where home is; this file does not. */
    onStop: async () => {
      const outcome = await chrome.runtime.sendMessage({ type: "SN_IMPERSONATE_STOP" });
      if (outcome && outcome.ok) reloadAfterSessionChange();
      return outcome || { ok: false, code: "indeterminate", message: "" };
    },

    /* The way round a refused Stop: ServiceNow's own dialog in a new tab,
     * where the user chooses their account. Opened, never submitted. */
    onOpenImpersonateDialog: () => {
      try {
        chrome.runtime.sendMessage({
          type: "OPEN_URL",
          url: engine.buildImpersonateDialogUrl(location.origin),
        });
      } catch (error) {
        showToast("GlideLens could not open ServiceNow's impersonation dialog.", true);
      }
    },
  });

  refreshImpersonateState(ui);
  loadImpersonateRecent(ui, engine, () => panelClosed || !ui.isOpen());
}

/* =====================================================================
 * VERSION LENS
 *
 * Orchestration only. The engine is version_lens.js and the panel is
 * version_lens_ui.js, injected on first use after update_set_lens.js, whose
 * reader and rule the engine reuses. Every read goes through
 * SN_UPDATE_SET_LENS_GET. Check on another instance goes through
 * UPDATE_SET_REMOTE_CHECK and the Update Set Lens exporter, both unchanged,
 * and its progress through the check slot the two panels share.
 *
 * This section stays after IMPERSONATE: the Update Set Lens suite lifts the
 * exporter out of the span that ends at IMPERSONATE's header.
 * ===================================================================== */

const VERSION_LENS_UI_METHODS = ["open", "update", "setOrigins", "showRemote", "close", "isOpen"];
const VERSION_LENS_ENGINE_METHODS = [
  "pageTarget", "resolveInput", "targetForName", "createSession", "collisionRemoteRequest",
  "collisionRemoteView", "remoteProblem",
];
const VERSION_LENS_INPUT_HINT =
  "A record's sys_id or link, or an update name. Names match ignoring capitals and trailing spaces.";
let versionLensPanelSequence = 0;

async function ensureVersionLensLoaded() {
  if (!globalThis.SNVersionLens || !globalThis.SNVersionLensUI) {
    const response = await chrome.runtime.sendMessage({ type: "INJECT_VERSION_LENS" });
    if (!response || !response.ok) {
      throw new Error((response && response.error) || "Couldn't load Version Lens.");
    }
  }
  const engine = globalThis.SNVersionLens;
  const ui = globalThis.SNVersionLensUI;
  if (!engine || !ui) throw new Error("Version Lens did not load in this frame.");
  /* A half-loaded panel would take a click and do nothing with it. */
  const missing = VERSION_LENS_UI_METHODS.filter((name) => typeof ui[name] !== "function")
    .concat(VERSION_LENS_ENGINE_METHODS.filter((name) => typeof engine[name] !== "function"));
  if (missing.length) throw new Error("Version Lens is incomplete.");
  return true;
}

function versionLensContext(extra) {
  return Object.assign({ origin: location.origin, sysIdFromText, recordContextFromText }, extra || {});
}

/* The palette command. On a record's page it opens on that record without
 * asking; anywhere else, or on a list, a new record or an update set, it
 * asks (§2.2 of the plan). */
async function openVersionLens() {
  try {
    await ensureVersionLensLoaded();
  } catch (error) {
    showToast(String((error && error.message) || error), true, 7000);
    return;
  }
  const engine = globalThis.SNVersionLens;
  const paletteAtStart = paletteHost;
  showToast("Identifying the record on this page…", false, 0, { busy: true });
  let found = { kind: "none", hint: "" };
  try {
    found = await engine.pageTarget(location.href, versionLensContext({
      pageTable: recordContextFromText(location.href).table,
      currentSysId: getCurrentRecordSysId,
    }));
  } catch (error) {
    found = { kind: "none", hint: "" };
  }
  /* Closed or reopened meanwhile: the person has moved on. */
  if (!paletteHost || paletteHost !== paletteAtStart) return;
  if (found.kind === "target" || found.kind === "identity") {
    closePalette();
    startVersionLens(found);
    return;
  }
  hidePaletteToast();
  showArgInput(versionLensInputCommand(found.hint));
}

function versionLensInputCommand(hint) {
  return {
    id: "version-lens",
    label: "Version Lens",
    inputLabel: "Record link, sys_id or update name",
    placeholder: "a record's link (its table is in it), its sys_id, or an update name",
    keepOpen: true,
    argExtras: ({ row }) => {
      const note = document.createElement("div");
      note.id = "arg-hint";
      note.className = "cmd-input-hint";
      note.textContent = hint ? hint + " " + VERSION_LENS_INPUT_HINT : VERSION_LENS_INPUT_HINT;
      row.appendChild(note);
    },
    run: runVersionLensInput,
  };
}

async function runVersionLensInput(value) {
  const engine = globalThis.SNVersionLens;
  const paletteAtStart = paletteHost;
  showToast("Looking up the record…", false, 0, { busy: true });
  let result;
  try {
    result = await engine.resolveInput(String(value || "").trim(), versionLensContext());
  } catch (error) {
    result = { kind: "error", message: String((error && error.message) || error) };
  }
  if (!paletteHost || paletteHost !== paletteAtStart) return;
  if (result.kind === "target" || result.kind === "identity") {
    closePalette();
    startVersionLens(result);
    return;
  }
  showToast(result.message || "Couldn't find that record.", true, 7000);
}

/* "Other sets holding it" on an Update Set Lens row: that update's own
 * name, so nothing needs identifying. */
async function openVersionLensOnName(name) {
  try {
    await ensureVersionLensLoaded();
  } catch (error) {
    return { ok: false, message: String((error && error.message) || error) };
  }
  startVersionLens(globalThis.SNVersionLens.targetForName(name, "update"));
  return { ok: true };
}

function startVersionLens(resolution) {
  const engine = globalThis.SNVersionLens;
  const ui = globalThis.SNVersionLensUI;
  const token = ++versionLensPanelSequence;
  /* A run is bound to this panel: closing it, or opening another, drops
   * every late result. */
  const isCurrent = () => token === versionLensPanelSequence && ui.isOpen();
  const session = engine.createSession(resolution, versionLensContext({ shouldStop: () => !isCurrent() }));
  const release = () => {
    if (token === versionLensPanelSequence) versionLensPanelSequence += 1;
    session.cancel();
    releaseUpdateSetCheckPanel(ui, token);
  };
  ui.open({
    view: session.view(),
    origins: [],
    /* This instance's name, as Check on names the other one. */
    here: prefillInstanceLabel(location.origin),
    callbacks: {
      onCheckRemote: (origin, remoteToken) => checkVersionsElsewhere(session, origin, remoteToken, token),
      onOpenUrl: (url, opts) => openLensUrl(url, opts),
      /* "Check this set": Update Set Lens on the set already read, in place
       * of this panel. */
      onOpenSetLens: async (set) => {
        try {
          await ensureUpdateSetLensLoaded();
        } catch (error) {
          return { ok: false, message: String((error && error.message) || error) };
        }
        ui.close();
        release();
        startUpdateSetLens({ kind: "set", set }, {});
        return { ok: true };
      },
      onOpenRemote: (target, opts) => openOnCheckedInstance(target, opts),
      onCopy: (text) => copyText(text).then(() => true, () => false),
      onClose: release,
    },
  });
  session.onChange((view) => {
    if (isCurrent()) ui.update(view);
  });
  loadUpdateSetCheckOrigins(ui, isCurrent);
  session.run().catch(() => {});
}

async function checkVersionsElsewhere(session, origin, remoteToken, panelToken) {
  const engine = globalThis.SNVersionLens;
  const ui = globalThis.SNVersionLensUI;
  const live = () => panelToken === versionLensPanelSequence && ui.isOpen();
  const instance = prefillInstanceLabel(origin) || origin;
  let host = origin;
  try {
    host = new URL(origin).hostname;
  } catch (error) {}
  const view = session.view();
  const request = engine.collisionRemoteRequest(view);
  if (request.blocked) {
    ui.showRemote({ state: "error", message: request.blocked }, remoteToken);
    return;
  }
  claimUpdateSetCheckPanel("version-lens", ui, panelToken, remoteToken);
  let backstop = null;
  let reply;
  try {
    reply = await Promise.race([
      chrome.runtime.sendMessage({
        type: "UPDATE_SET_REMOTE_CHECK",
        origin,
        setIds: request.setIds,
        records: request.records,
      }),
      new Promise((resolve) => {
        backstop = setTimeout(() => resolve({ ok: false, code: "timeout" }), UPDATE_SET_REMOTE_REPLY_CEILING_MS);
      }),
    ]);
  } catch (error) {
    reply = { ok: false, code: "failed" };
  } finally {
    clearTimeout(backstop);
  }
  if (!live()) return;
  if (!reply || reply.ok !== true) {
    ui.showRemote({ state: "error", message: engine.remoteProblem(reply, instance, host) }, remoteToken);
    return;
  }
  /* Another version there: where it sits in the history of the update that
   * runs here, read here. A failure only leaves it unplaced. */
  let placed = null;
  try {
    placed = await session.placeRemote(reply, request, () => {
      if (live()) ui.showRemote({ state: "busy", message: "Finding what " + instance + " runs in this update's history…" }, remoteToken);
    });
  } catch (error) {
    placed = null;
  }
  if (!live()) return;
  /* An answer that can't be drawn says so, rather than leave the panel busy. */
  try {
    const shown = engine.collisionRemoteView(reply, request, view, instance, origin, placed);
    ui.showRemote({
      state: "done",
      lines: shown.lines,
      perRow: shown.perRow,
      parts: shown.parts,
      tally: shown.tally,
      links: shown.links,
      copyLine: shown.copyLine,
    }, remoteToken);
  } catch (error) {
    ui.showRemote({ state: "error", message: engine.remoteProblem({ ok: false, code: "malformed" }, instance, host) }, remoteToken);
  }
}

/* =====================================================================
 * CODE SEARCH
 *
 * Orchestration only — the engine is code_search.js and the panel is
 * code_search_ui.js, both injected on demand rather than shipped in
 * content_scripts (they are the largest scripts here, for a feature used
 * occasionally).
 * ===================================================================== */

let codeSearchSession = null;

async function ensureCodeSearchLoaded() {
  if (globalThis.SNCodeSearch && globalThis.SNCodeSearchUI) return true;
  const response = await chrome.runtime.sendMessage({ type: "INJECT_CODE_SEARCH" });
  if (!response || !response.ok) {
    throw new Error((response && response.error) || "Couldn't load code search.");
  }
  return Boolean(globalThis.SNCodeSearch && globalThis.SNCodeSearchUI);
}

async function runCodeSearch(rawTerm) {
  try {
    await ensureCodeSearchLoaded();
  } catch (error) {
    showToast(String(error.message || error), true);
    return;
  }

  const engine = globalThis.SNCodeSearch;
  const ui = globalThis.SNCodeSearchUI;

  const parsed = engine.parseQuery(rawTerm);
  if (!parsed.ok) {
    showToast(parsed.error, true, 7000);
    return;
  }

  /* One tracker for the page, so a second search invalidates the first rather
   * than racing it into the panel. */
  if (!codeSearchSession) codeSearchSession = engine.createSessionTracker();
  const sessionId = codeSearchSession.next();
  const isStale = () => !codeSearchSession.isCurrent(sessionId);

  ui.open({
    term: parsed.term,
    tables: parsed.filters.tables,
    onCancel: () => codeSearchSession.cancel(),
  });

  try {
    /* The probe is per-origin and cached for a week; a failure means "unknown",
     * so the search still runs against everything the registry declares. The
     * coverage map is the same deal for Tier 1: unreadable config means the
     * instance's own code search is unavailable here, which is a normal state
     * and not an error — the adapters cover the ground either way. */
    const [probeResult, coverage] = await Promise.all([
      engine.loadProbe(location.origin),
      engine.loadCoverage(location.origin),
    ]);
    if (isStale()) return;

    /*
     * The panel renders what each source hands it, so overlap has to be
     * removed on the way IN — deduping the final result would leave the
     * already-painted duplicates on screen.
     *
     * Tier 1 finishes before the adapters start, so first-writer-wins here
     * means the instance's own hit is kept and the adapter's copy of the same
     * record is dropped. Overlap is expected wherever a table is only
     * partially covered: sys_ui_action is indexed as name,script, so its
     * adapter still runs for `condition` and re-finds the `script` hits.
     */
    const seenHits = Object.create(null);
    const onSource = (summary, hits) => {
      if (isStale()) return;
      const fresh = (hits || []).filter((hit) => {
        const key = engine.dedupeKey(hit.table, hit.sysId, hit.field);
        if (seenHits[key]) return false;
        seenHits[key] = true;
        return true;
      });
      ui.addSource(Object.assign({}, summary, { count: fresh.length }), fresh);
    };

    /* Tier 1 first, because what it managed to search decides which adapters
     * are redundant. It streams its own sources into the panel as it goes. */
    const tier1 = await engine.runApiSearch(parsed, {
      coverage,
      shouldStop: isStale,
      onSource,
    });
    if (isStale()) return;

    /* Tier 1 being unavailable is routine, not an error — but it has to be
     * SAID. Silence would leave the impression the instance's own index was
     * consulted and came back empty. */
    if (!tier1.available) {
      onSource(
        {
          id: "instance-search",
          label: "Instance code search",
          table: "",
          kind: "instance",
          status: engine.SOURCE_STATUS.ABSENT,
          count: 0,
          missingFields: [],
          unverified: false,
          error: tier1.reason || "",
        },
        []
      );
    }

    const result = await engine.runSearch(parsed, {
      probe: probeResult,
      skipTargets: engine.adaptersCoveredBy(tier1, coverage, engine.SEARCH_TARGETS),
      shouldStop: isStale,
      onSource,
    });
    if (isStale()) return;

    ui.complete(result);
  } catch (error) {
    if (isStale()) return;
    ui.showError(String(error.message || error));
  }
}

/*
 * What code search can reach is cached per origin for a week — the dictionary
 * probe and the instance's own coverage map both. That is right for a search
 * run many times a day and wrong the moment someone adds a table to a search
 * group: until this command existed, the only way out was clearing extension
 * storage by hand.
 *
 * The symptom is missing hits, not an error, so the command is named after the
 * symptom rather than after the caches it happens to clear.
 */
async function refreshCodeSearchCoverage() {
  try {
    await ensureCodeSearchLoaded();
  } catch (error) {
    showToast(String(error.message || error), true);
    return;
  }

  const engine = globalThis.SNCodeSearch;
  showToast("Rechecking code search coverage…", false, 30000);
  try {
    const result = await engine.refreshCapabilities(location.origin);
    showToast(result.change.summary, !result.ok, result.ok ? 9000 : 11000);
  } catch (error) {
    showToast(
      "Couldn't recheck coverage: " + String(error.message || error),
      true,
      9000
    );
  }
}

const PALETTE_GROUP_ORDER = [
  "Favorite",
  "Tools",
  "Record",
  "Catalog",
  "Navigate",
  "Dev Links",
];

function paletteFavoriteKey(cmd) {
  return cmd && (cmd.favoriteKey || cmd.id);
}

function normalizePaletteFavoriteKey(value) {
  if (value === "start-debug-timeline" || value === "stop-debug-timeline") {
    return "debug-timeline";
  }
  return value;
}

function validatePaletteCommands(cmds) {
  const labels = new Map();
  for (const cmd of cmds) {
    const label = String(cmd && cmd.label || "").trim();
    const description = String(cmd && cmd.description || "").trim();
    if (!cmd || !cmd.id || !label || !description) {
      throw new Error("Every palette command needs an id, label, and description.");
    }
    if (cmd.input && !String(cmd.inputLabel || "").trim()) {
      throw new Error("Input command " + cmd.id + " needs an explicit inputLabel.");
    }
    const key = label.toLowerCase();
    if (labels.has(key)) {
      throw new Error(
        "Duplicate palette label \"" + label + "\" on " + labels.get(key) + " and " + cmd.id + "."
      );
    }
    labels.set(key, cmd.id);
  }
  return cmds;
}

/*
 * How well a command answers the query, lowest is best.
 *
 * Descriptions and keywords are searched as well as labels, so a command's own
 * complete label can also match some OTHER command through that command's
 * description. Without this, ordering was declaration order alone, and typing
 * "Variable Values" made Variable Prefill the active row -- its description
 * reads "Copy variable values from another ticket", which contains the whole
 * query, and it is declared first. Enter then ran the wrong command.
 * A label match must outrank a description or keyword match.
 */
function paletteMatchTier(cmd, query) {
  const label = String(cmd && cmd.label || "").toLowerCase();
  if (label === query) return 0;
  if (label.startsWith(query)) return 1;
  if (label.includes(query)) return 2;
  return 3;
}

/*
 * Groups must stay CONTIGUOUS: the renderer opens a new group header whenever
 * cmd.group changes as it walks this list, so interleaving groups by relevance
 * would repeat headers. Rank each group by its best-matching member, keep the
 * declared PALETTE_GROUP_ORDER as the tiebreak between equally good groups, and
 * sort within a group by tier and then declaration order.
 */
function orderPaletteCommands(cmds, query) {
  const q = String(query || "").trim().toLowerCase();
  const ranks = new Map(PALETTE_GROUP_ORDER.map((group, index) => [group, index]));
  const groupRank = (cmd) => (ranks.has(cmd.group) ? ranks.get(cmd.group) : ranks.size);
  const entries = cmds.map((cmd, index) => ({
    cmd,
    index,
    tier: q ? paletteMatchTier(cmd, q) : 0,
  }));

  const bestTier = new Map();
  for (const entry of entries) {
    const current = bestTier.get(entry.cmd.group);
    if (current === undefined || entry.tier < current) bestTier.set(entry.cmd.group, entry.tier);
  }

  return entries
    .sort((left, right) => (
      bestTier.get(left.cmd.group) - bestTier.get(right.cmd.group) ||
      groupRank(left.cmd) - groupRank(right.cmd) ||
      left.tier - right.tier ||
      left.index - right.index
    ))
    .map((entry) => entry.cmd);
}

function paletteCommandMatches(cmd, query) {
  const q = String(query || "").trim().toLowerCase();
  if (!q) return true;
  return [cmd.label, cmd.description, ...(cmd.keywords || [])]
    .some((value) => String(value || "").toLowerCase().includes(q));
}

function preparePaletteCommands(cmds, query, favoriteKey) {
  const q = String(query || "").trim().toLowerCase();
  const matches = orderPaletteCommands(cmds.filter((cmd) => paletteCommandMatches(cmd, q)), q);
  if (!q && favoriteKey) {
    const favorite = cmds.find((cmd) => paletteFavoriteKey(cmd) === favoriteKey);
    if (favorite) {
      return [
        Object.assign({}, favorite, { group: "Favorite" }),
        ...matches.filter((cmd) => paletteFavoriteKey(cmd) !== favoriteKey),
      ];
    }
  }
  return matches;
}

function paletteOptionId(cmd) {
  return "snh-command-option-" + String(cmd.id).replace(/[^a-z0-9_-]+/gi, "-");
}

/* ---- Palette state ---- */
let paletteHost = null;
let paletteShadow = null;
let paletteInput = null;
let paletteList = null;
let paletteToast = null;
let paletteCount = null;
let paletteFavoriteButton = null;
let paletteActiveShortcut = null;
let palettePreviousFocus = null;
let palettePosition = null;
let paletteDragCleanup = null;
let activeIndex = 0;
let filteredCmds = [];
let activeInputCmd = null; // command waiting for a text argument
let paletteAwaitingAccess = false; // the first open on a page, until the access check answers
let paletteAccessWaitExpired = false; // a wait on this page ran out; later opens don't wait
let paletteFavoriteReady = false; // this open's favourite has loaded
let paletteEnterPending = false; // Enter pressed before both had
const PALETTE_ACCESS_WAIT_MS = 1500;
const PALETTE_CHECKING_TEXT = "Checking this account's access…";
const PALETTE_FAVORITE_STORAGE_KEY = "paletteFavoriteCommandId";
let paletteFavoriteCommandId = null;

const PALETTE_CSS = `
  *{box-sizing:border-box;margin:0;padding:0}
  :host{
    all:initial;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;
    /* Two-accent system: teal = structure/selection/focus, pink = brand/pinned. */
    --teal:#31d4c4;
    --pink:#ff6fae;
    --palette-bg:#181a24;
    --palette-input:#10121a;
    --palette-raised:#252938;
    --palette-border:#4a5066;
    --palette-border-subtle:#343a4d;
    --palette-text:#f5f7ff;
    --palette-body:#d8dbea;
    --palette-secondary:#b4bbcc;
    --palette-muted:#a3aabe;
    --palette-placeholder:#929aae;
    --palette-accent:var(--teal);
    --palette-favorite:var(--pink);
    --palette-selected:#34385a;
    --palette-hover:#262a3a;
  }
  #overlay{
    position:fixed;inset:0;z-index:2147483647;
    background:rgba(10,10,18,.18);display:flex;
    align-items:flex-start;justify-content:center;padding:clamp(48px,10vh,112px) 16px 24px;
  }
  #box{
    position:relative;background:var(--palette-bg);border:1px solid var(--palette-border);border-radius:12px;
    width:600px;max-width:calc(100vw - 20px);
    box-shadow:0 28px 80px rgba(0,0,0,.65);overflow:hidden;
  }
  #palette-head{
    display:flex;align-items:center;justify-content:space-between;
    padding:14px 16px 10px;gap:16px;cursor:grab;
    user-select:none;touch-action:none;
  }
  #palette-head.dragging{cursor:grabbing}
  #palette-kicker{
    color:var(--pink);font-size:10px;font-weight:800;letter-spacing:.12em;
    line-height:1.2;text-transform:uppercase;
  }
  #palette-title{
    color:var(--palette-text);font-size:15px;font-weight:650;line-height:1.35;margin-top:2px;
  }
  #palette-title-row{display:flex;align-items:center;gap:5px}
  #drag-indicator{
    display:block;width:18px;height:18px;flex:0 0 18px;
    opacity:.88;transition:opacity .08s;
  }
  #palette-head:hover #drag-indicator,#palette-head.dragging #drag-indicator{opacity:1}
  #palette-drag-hint{color:var(--palette-muted);font-size:10px;line-height:1.35;margin-top:2px}
  #shortcut-key{
    display:inline-flex;align-items:center;justify-content:center;min-width:28px;height:26px;
    padding:0 8px;border:1px solid var(--palette-border);border-bottom-color:#687087;border-radius:6px;
    background:var(--palette-raised);color:var(--palette-body);font:12px ui-monospace,SFMono-Regular,Consolas,monospace;
    box-shadow:0 1px 0 rgba(255,255,255,.06);
  }
  #search-wrap{
    display:flex;align-items:center;margin:0 12px 10px;padding:0 4px 0 12px;
    min-height:42px;border:1px solid var(--palette-border);border-radius:8px;
    background:var(--palette-input);gap:10px;
  }
  #search-wrap:focus-within{
    border-color:var(--teal);box-shadow:0 0 0 3px color-mix(in srgb, var(--teal) 22%, transparent);
  }
  #search{
    flex:1;background:transparent;border:none;outline:none;
    min-width:0;color:var(--palette-text);font-size:14px;caret-color:var(--palette-accent);
  }
  #search::placeholder{color:var(--palette-placeholder)}
  #kbd-hint{color:var(--palette-muted);font-size:10px;white-space:nowrap;padding:0 7px}
  #results{
    max-height:min(420px,55vh);overflow-y:auto;padding:4px 8px 8px;
    scrollbar-color:#596078 transparent;scrollbar-width:thin;
  }
  .group-label{
    display:flex;align-items:center;gap:11px;
    color:color-mix(in srgb, var(--teal) 74%, #d2d6e2);font-size:11px;font-weight:800;
    letter-spacing:.14em;text-transform:uppercase;padding:13px 10px 6px;
  }
  .group-label::after{
    content:"";flex:1;height:1px;
    background:linear-gradient(90deg, color-mix(in srgb, var(--teal) 34%, transparent), transparent);
  }
  .command-group{display:block}
  .cmd-row{display:block}
  .cmd{
    position:relative;display:flex;align-items:center;height:42px;padding:4px 58px 4px 10px;
    cursor:pointer;color:var(--palette-body);font-size:13px;border:1px solid transparent;
    border-radius:7px;transition:background .08s,border-color .08s,color .08s;
  }
  .cmd.active{
    background:color-mix(in srgb, var(--teal) 12%, var(--palette-selected));
    border-color:color-mix(in srgb, var(--teal) 42%, var(--palette-border));
    color:#fff;box-shadow:inset 3px 0 0 var(--palette-accent);
  }
  .cmd:hover:not(.active){background:var(--palette-hover)}
  .cmd-content{
    display:grid;grid-template-columns:minmax(94px,132px) minmax(0,1fr);
    align-items:center;gap:10px;width:100%;min-width:0;
  }
  .cmd-label{
    display:block;justify-self:start;width:max-content;max-width:100%;min-width:0;
    padding:3px 7px;border:1px solid #4d5570;border-radius:5px;
    background:#2b3041;color:#f2f5ff;font-size:11px;font-weight:700;line-height:15px;
    white-space:nowrap;overflow:hidden;text-overflow:ellipsis;text-align:left;
  }
  .cmd.active .cmd-label{
    border-color:color-mix(in srgb, var(--teal) 58%, #4d5570);
    background:color-mix(in srgb, var(--teal) 13%, #2b3041);color:#fff;
  }
  .cmd-description{
    min-width:0;color:var(--palette-secondary);font-size:12px;line-height:15px;
    white-space:nowrap;overflow:hidden;text-overflow:ellipsis;
  }
  .cmd.active .cmd-description{
    display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;
    white-space:normal;color:#f4f7ff;overflow:hidden;
  }
  .cmd-input-row{
    display:flex;flex-direction:column;align-items:stretch;padding:14px 16px 16px;
    border-top:1px solid var(--palette-border-subtle);gap:8px;
  }
  .cmd-input-label{color:var(--palette-accent);font-size:11px;font-weight:650}
  #arg-input{
    width:100%;background:var(--palette-input);border:1px solid var(--palette-border);border-radius:7px;outline:none;
    color:var(--palette-text);font-size:13px;padding:9px 10px;
  }
  #arg-input:focus{border-color:var(--teal);box-shadow:0 0 0 3px color-mix(in srgb, var(--teal) 22%, transparent)}
  #arg-input::placeholder{color:var(--palette-placeholder)}
  #arg-source{
    width:100%;background:var(--palette-input);border:1px solid var(--palette-border);border-radius:7px;outline:none;
    color:var(--palette-text);font-size:13px;padding:9px 10px;color-scheme:dark;
  }
  #arg-source:focus{border-color:var(--teal);box-shadow:0 0 0 3px color-mix(in srgb, var(--teal) 22%, transparent)}
  .cmd-input-row [hidden]{display:none}
  .cmd-input-hint{color:var(--palette-muted);font-size:11px;line-height:1.45}
  #palette-confirm{
    padding:12px 16px 14px;border-top:1px solid var(--palette-border-subtle);
    color:var(--palette-body);font-size:12px;line-height:1.45;
  }
  #palette-confirm-title{color:var(--palette-text);font-weight:650}
  #palette-confirm ol{margin:6px 0 8px;padding-left:20px}
  #palette-confirm .confirm-note{margin-top:6px;color:#efc48f}
  #palette-confirm .confirm-lead{margin-top:6px}
  #palette-confirm .confirm-actions{display:flex;justify-content:flex-end;gap:8px;margin-top:10px}
  #palette-confirm button{
    padding:6px 12px;border:1px solid var(--palette-border);border-radius:6px;
    background:var(--palette-raised);color:var(--palette-text);font-size:12px;cursor:pointer;
  }
  #palette-confirm button.primary{
    border-color:var(--teal);background:color-mix(in srgb, var(--teal) 18%, var(--palette-raised));
  }
  #palette-confirm button:focus{outline:2px solid var(--teal);outline-offset:2px}
  /* The bottom padding keeps a row focused by arrow key clear of the
     sticky "check together" button. A story's list is taller: with ten
     sets, 260 px showed two of them. */
  .usl-chooser{
    display:flex;flex-direction:column;gap:4px;max-height:260px;overflow:auto;padding:5px;
    background:#171724;border:1px solid #565681;border-radius:8px;scroll-padding-bottom:48px;
  }
  .usl-chooser.story{max-height:min(55vh,460px)}
  .usl-chooser-note{padding:6px 9px 4px;color:#9999b1;font-size:11px;line-height:1.4}
  .usl-choice{display:grid;grid-template-columns:auto minmax(0,1fr);align-items:center;gap:2px}
  .usl-tick{width:15px;height:15px;margin:0 4px 0 7px;accent-color:var(--teal);cursor:pointer}
  .usl-tick:focus-visible{outline:2px solid var(--teal);outline-offset:2px}
  /* Held at the bottom of the scrolling list: a story can list ten sets, and
     a button below them all was out of sight on the live instance. */
  .usl-together{
    position:sticky;bottom:0;z-index:1;
    margin:4px 0 2px;padding:7px 10px;border:1px solid var(--teal);border-radius:6px;cursor:pointer;
    background:color-mix(in srgb, var(--teal) 18%, #171724);color:#ececf7;font:inherit;font-size:12px;text-align:left;
    box-shadow:0 -6px 10px #171724;
  }
  .usl-together:disabled{border-color:#4d5079;background:#171724;color:#9a9ab3;cursor:default}
  .usl-together:focus-visible{outline:2px solid var(--teal);outline-offset:2px}
  .usl-option{
    display:grid;gap:3px;width:100%;padding:9px;border:1px solid transparent;border-radius:6px;
    background:transparent;color:#ececf7;text-align:left;cursor:pointer;font:inherit;
  }
  .usl-option:hover,.usl-option:focus{
    background:#2c2d49;border-color:#4d5079;outline:none;box-shadow:inset 3px 0 0 var(--teal);
  }
  .usl-option-name{font-size:12.5px;font-weight:650;overflow-wrap:anywhere}
  .usl-option-meta{color:#9a9ab3;font-size:11px;overflow-wrap:anywhere}
  .usl-tag{
    display:inline-block;margin-left:6px;padding:0 5px;border:1px solid #6d5b34;border-radius:4px;
    color:#e2b864;font-size:10px;font-weight:600;line-height:1.5;
  }
  #toast{
    display:none;padding:10px 16px;font-size:12px;line-height:1.5;white-space:pre-line;
    border-top:1px solid var(--palette-border-subtle);color:#a8e6b8;
  }
  #toast.err{color:#ff9d9d}
  #toast.busy{color:var(--palette-body)}
  #toast.busy::before{
    content:"";display:inline-block;width:10px;height:10px;margin-right:8px;vertical-align:-1px;
    border:2px solid color-mix(in srgb, var(--teal) 28%, transparent);border-top-color:var(--teal);
    border-radius:50%;animation:snh-toast-spin .8s linear infinite;
  }
  #toast.done::before{content:"✓";display:inline-block;margin-right:8px;font-weight:800;color:var(--teal)}
  #toast .toast-note{color:var(--palette-body)}
  #toast .toast-hint{color:var(--palette-muted)}
  /* A finished run: the headline carries the tick, and what follows it sits
     under its text, past the tick. A step list carries its own marks. */
  #toast.lines::before,#toast.steps::before{content:none;display:none}
  #toast .toast-head{color:#a8e6b8;font-size:13px;font-weight:650}
  #toast.done .toast-head::before{content:"✓";display:inline-block;width:12px;margin-right:8px;
    font-weight:800;color:var(--teal)}
  #toast.done .toast-head~.toast-line,#toast.done .toast-head~.toast-facts{margin-left:20px}
  #toast .toast-head~.toast-hint{margin-top:6px}
  #toast .toast-facts{display:grid;grid-template-columns:max-content minmax(0,1fr);gap:3px 14px;
    margin:7px 0 6px}
  #toast .toast-facts dt{color:var(--palette-muted)}
  #toast .toast-facts dd{color:var(--palette-body);overflow-wrap:anywhere}
  #toast .toast-said{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;
    clip:rect(0,0,0,0);white-space:nowrap;border:0}
  #toast .toast-steps{list-style:none;margin:0;padding:0}
  #toast .toast-steps~.toast-line,#toast .toast-steps~.toast-facts{margin-top:8px}
  #toast .toast-steps li{display:grid;grid-template-columns:18px minmax(0,1fr);column-gap:6px;padding:2px 0;
    color:var(--palette-muted)}
  #toast .toast-steps .step-mark{text-align:center}
  #toast .toast-steps .step-done{color:var(--palette-body)}
  #toast .toast-steps .step-done .step-mark{color:var(--teal);font-weight:800}
  #toast .toast-steps .step-current{color:var(--palette-text);font-weight:650}
  #toast .toast-steps .step-failed{color:#ff9d9d;font-weight:650}
  #toast .toast-steps .step-message{grid-column:2;color:#ff9d9d;font-weight:400}
  #toast .step-spinner{display:inline-block;width:10px;height:10px;vertical-align:-1px;border-radius:50%;
    border:2px solid color-mix(in srgb, var(--teal) 28%, transparent);border-top-color:var(--teal);
    animation:snh-toast-spin .8s linear infinite}
  @keyframes snh-toast-spin{to{transform:rotate(360deg)}}
  @media (prefers-reduced-motion:reduce){#toast.busy::before,#checking::before,#toast .step-spinner{animation:none}}
  #toast a{color:var(--teal);text-decoration:underline;cursor:pointer}
  #toast a:focus{outline:2px solid var(--teal);outline-offset:2px}
  #empty,#checking{padding:34px 16px;color:var(--palette-secondary);font-size:13px;text-align:center}
  #checking::before{
    content:"";display:inline-block;width:10px;height:10px;margin-right:8px;vertical-align:-1px;
    border:2px solid color-mix(in srgb, var(--teal) 28%, transparent);border-top-color:var(--teal);
    border-radius:50%;animation:snh-toast-spin .8s linear infinite;
  }
  #palette-footer{
    display:flex;align-items:center;justify-content:space-between;gap:16px;
    min-height:38px;padding:8px 16px;border-top:1px solid var(--palette-border-subtle);
    color:var(--palette-muted);font-size:11px;
  }
  #active-shortcut{
    color:var(--palette-secondary);font:10px ui-monospace,SFMono-Regular,Consolas,monospace;
    white-space:nowrap;overflow:hidden;text-overflow:ellipsis;
  }
  #favorite-command{
    position:absolute;z-index:4;right:25px;display:inline-flex;align-items:center;justify-content:center;
    width:28px;height:28px;transform:translateY(-50%);border:1px solid transparent;border-radius:6px;
    background:color-mix(in srgb, var(--palette-raised) 88%, transparent);color:var(--palette-muted);
    cursor:pointer;font-size:17px;line-height:1;
  }
  #favorite-command:hover,#favorite-command:focus{
    border-color:var(--palette-favorite);color:var(--palette-favorite);outline:none;
  }
  #favorite-command[aria-pressed="true"]{color:var(--palette-favorite)}
  #favorite-command:disabled{opacity:.45;cursor:default;border-color:var(--palette-border);color:var(--palette-muted)}
  #favorite-command[hidden]{display:none}
  #key-help{display:flex;align-items:center;gap:12px;flex-wrap:wrap;justify-content:flex-end}
  #key-help span{display:inline-flex;align-items:center;gap:5px;white-space:nowrap}
  kbd{
    min-width:22px;padding:2px 5px;border:1px solid var(--palette-border);border-radius:4px;
    background:var(--palette-raised);color:#c1c7d8;text-align:center;
    font:9px ui-monospace,SFMono-Regular,Consolas,monospace;
  }
  @media (max-width:520px){
    #overlay{padding:24px 10px}
    #palette-footer{align-items:flex-start;flex-direction:column;gap:6px}
    #key-help{justify-content:flex-start}
    #results{max-height:58vh}
    .cmd-content{grid-template-columns:minmax(86px,108px) minmax(0,1fr);gap:7px}
  }
`;

/*
 * options.busy: work in progress, shown with a spinner.
 * options.done: a finished run, shown with a tick.
 * Both stay until something replaces them, as does options.sticky: a spinner
 * that vanished while the work went on, or a result gone before it was read,
 * would leave the person guessing whether it is safe to close the palette.
 * A done or sticky message is a run's last word, after which Esc in a
 * command's input closes the palette (paletteShowsFinalMessage).
 * options.lines: [{ text, kind, label }] draws each line as its own block, so
 * a kind can set its colour: "head" is a finished run's headline (the tick and
 * the success colour), "fact" a label and its value, drawn together as one
 * fact list, "note" plain and "hint" muted. Every line is set as text: labels
 * in them come from the instance.
 * options.steps: [{ state, text, message }] draws Prefill's session-switch
 * steps above the lines: a tick when done, a spinner when current, a cross and
 * its message when failed, its number while pending. The list is for sight;
 * the status region speaks msg (or the lines), as it did before the list.
 */
function showToast(msg, isErr, durationMs, options) {
  if (!paletteToast) return;
  const opts = options || {};
  const steps = Array.isArray(opts.steps) && opts.steps.length ? opts.steps : null;
  const lines = Array.isArray(opts.lines) ? opts.lines.filter(Boolean) : [];
  if (steps || lines.length) {
    paletteToast.textContent = "";
    if (steps) paletteToast.appendChild(toastStepList(steps));
    if (lines.length) appendToastLines(paletteToast, lines);
    else {
      const said = document.createElement("span");
      said.className = "toast-said";
      said.textContent = msg;
      paletteToast.appendChild(said);
    }
  } else {
    paletteToast.textContent = msg;
  }
  paletteToast.className = [
    isErr ? "err" : "", opts.busy ? "busy" : "", opts.done ? "done" : "",
    lines.length ? "lines" : "", steps ? "steps" : "",
  ]
    .filter(Boolean)
    .join(" ");
  paletteToast.dataset.final = opts.done || opts.sticky ? "true" : "";
  paletteToast.style.display = "block";
  clearTimeout(showToast._t);
  if (opts.busy || opts.done || opts.sticky) return;
  showToast._t = setTimeout(() => {
    if (paletteToast) paletteToast.style.display = "none";
  }, durationMs || 2200);
}

// Consecutive facts share one list, so their labels line up.
function appendToastLines(toast, lines) {
  let facts = null;
  lines.forEach((line) => {
    if (line.kind === "fact") {
      if (!facts) {
        facts = document.createElement("dl");
        facts.className = "toast-facts";
        toast.appendChild(facts);
      }
      const label = document.createElement("dt");
      label.textContent = line.label;
      const value = document.createElement("dd");
      value.textContent = line.text;
      facts.appendChild(label);
      facts.appendChild(value);
      return;
    }
    facts = null;
    const block = document.createElement("div");
    const kind = line.kind === "back" ? "note" : line.kind;
    block.className = "toast-line" + (kind ? " toast-" + kind : "");
    block.textContent = line.text;
    toast.appendChild(block);
  });
}

function toastStepList(steps) {
  const list = document.createElement("ol");
  list.className = "toast-steps";
  // The status region already says each step as it starts; the list is for sight.
  list.setAttribute("aria-hidden", "true");
  steps.forEach((step, index) => {
    const item = document.createElement("li");
    item.className = "step-" + step.state;
    const mark = document.createElement("span");
    mark.className = "step-mark";
    if (step.state === "done") mark.textContent = "✓";
    else if (step.state === "failed") mark.textContent = "✕";
    else if (step.state === "current") {
      const spinner = document.createElement("span");
      spinner.className = "step-spinner";
      mark.appendChild(spinner);
    } else mark.textContent = String(index + 1);
    const text = document.createElement("span");
    text.className = "step-text";
    text.textContent = step.text;
    item.appendChild(mark);
    item.appendChild(text);
    if (step.message) {
      const message = document.createElement("span");
      message.className = "step-message";
      message.textContent = step.message;
      item.appendChild(message);
    }
    list.appendChild(item);
  });
  return list;
}

function paletteShowsFinalMessage() {
  return Boolean(
    paletteToast &&
      paletteToast.dataset.final === "true" &&
      paletteToast.style.display !== "none"
  );
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch (e) {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.cssText = "position:fixed;left:-9999px;top:0;opacity:0;";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    if (!ok) throw e;
    return true;
  }
}

function showCopyFallback(text) {
  if (!paletteToast) return;
  paletteToast.innerHTML = "";
  const label = document.createElement("span");
  label.textContent = "Copy blocked. sys_id: ";
  const code = document.createElement("input");
  code.value = text;
  code.readOnly = true;
  code.style.cssText =
    "width:100%;margin-top:6px;background:#151522;border:1px solid #3a3a5c;" +
    "color:#e0e0f0;border-radius:4px;padding:5px;font:12px monospace;";
  paletteToast.appendChild(label);
  paletteToast.appendChild(code);
  paletteToast.className = "err";
  paletteToast.style.display = "block";
  code.focus();
  code.select();
}

function getPaletteStorage() {
  if (
    typeof chrome === "undefined" ||
    !chrome.storage ||
    !chrome.storage.local
  ) {
    return null;
  }
  return chrome.storage.local;
}

function loadPaletteFavorite(callback) {
  const storage = getPaletteStorage();
  if (!storage) {
    callback();
    return;
  }
  storage.get(PALETTE_FAVORITE_STORAGE_KEY, (result) => {
    if (!chrome.runtime.lastError) {
      const value = result && result[PALETTE_FAVORITE_STORAGE_KEY];
      const stored = typeof value === "string" ? value : null;
      paletteFavoriteCommandId = normalizePaletteFavoriteKey(stored);
      if (stored && stored !== paletteFavoriteCommandId) {
        savePaletteFavorite(paletteFavoriteCommandId);
      }
    }
    callback();
  });
}

function savePaletteFavorite(commandId) {
  const storage = getPaletteStorage();
  if (!storage) return;
  if (commandId) {
    const update = {};
    update[PALETTE_FAVORITE_STORAGE_KEY] = commandId;
    storage.set(update);
  } else {
    storage.remove(PALETTE_FAVORITE_STORAGE_KEY);
  }
}

function commandsForPalette(cmds, query) {
  return preparePaletteCommands(cmds, query, paletteFavoriteCommandId);
}

function toggleFavoriteCommand(cmd) {
  if (!cmd || !cmd.id) return;
  const commandKey = paletteFavoriteKey(cmd);
  const isFavorite = paletteFavoriteCommandId === commandKey;
  paletteFavoriteCommandId = isFavorite ? null : commandKey;
  savePaletteFavorite(paletteFavoriteCommandId);
  renderResults(paletteInput ? paletteInput.value : "");
  const nextIndex = filteredCmds.findIndex(
    (candidate) => paletteFavoriteKey(candidate) === commandKey
  );
  if (nextIndex >= 0) {
    activeIndex = nextIndex;
    highlightActive();
  }
  showToast(
    paletteFavoriteCommandId
      ? "Favorite command set: " + cmd.label
      : "Favorite command cleared"
  );
}

function updateActivePaletteControls() {
  const cmd = filteredCmds[activeIndex] || null;
  if (paletteInput) {
    if (cmd) paletteInput.setAttribute("aria-activedescendant", paletteOptionId(cmd));
    else paletteInput.removeAttribute("aria-activedescendant");
  }
  if (paletteFavoriteButton) {
    const isFavorite = Boolean(
      cmd && paletteFavoriteCommandId === paletteFavoriteKey(cmd)
    );
    paletteFavoriteButton.disabled = !cmd;
    paletteFavoriteButton.textContent = isFavorite ? "★" : "☆";
    paletteFavoriteButton.title = isFavorite ? "Clear favorite command" : "Favorite command";
    paletteFavoriteButton.setAttribute("aria-pressed", isFavorite ? "true" : "false");
    paletteFavoriteButton.setAttribute(
      "aria-label",
      cmd
        ? (isFavorite ? "Clear favorite command " : "Favorite command ") + cmd.label
        : "Favorite command"
    );
    positionPaletteFavoriteButton();
  }
  if (paletteActiveShortcut) {
    paletteActiveShortcut.textContent = cmd && cmd.hint ? "Shortcut: " + cmd.hint : "";
    paletteActiveShortcut.hidden = !(cmd && cmd.hint);
  }
}

function positionPaletteFavoriteButton() {
  if (!paletteFavoriteButton || !paletteList || !paletteShadow) return;
  const active = paletteList.querySelector(".cmd.active");
  const box = paletteShadow.getElementById("box");
  if (!active || !box) {
    paletteFavoriteButton.hidden = true;
    return;
  }

  const activeRect = active.getBoundingClientRect();
  const listRect = paletteList.getBoundingClientRect();
  const boxRect = box.getBoundingClientRect();
  const visible = activeRect.bottom > listRect.top && activeRect.top < listRect.bottom;
  paletteFavoriteButton.hidden = !visible;
  if (visible) {
    paletteFavoriteButton.style.top =
      (activeRect.top - boxRect.top + activeRect.height / 2) + "px";
  }
}

function renderResults(query) {
  if (!paletteList) return;
  if (paletteAwaitingAccess) {
    renderPaletteWaiting();
    return;
  }
  paletteList.removeAttribute("aria-busy");
  const cmds = buildCommands();
  filteredCmds = commandsForPalette(cmds, query);

  paletteList.innerHTML = "";

  if (!filteredCmds.length) {
    paletteList.innerHTML = '<div id="empty">No commands match</div>';
    activeIndex = 0;
    setPaletteCount("0 commands");
    updateActivePaletteControls();
    return;
  }

  activeIndex = Math.min(activeIndex, filteredCmds.length - 1);

  setPaletteCount(filteredCmds.length + (filteredCmds.length === 1 ? " command" : " commands"));

  let lastGroup = null;
  let groupElement = null;
  filteredCmds.forEach((cmd, i) => {
    if (cmd.group && cmd.group !== lastGroup) {
      groupElement = document.createElement("div");
      groupElement.className = "command-group";
      groupElement.setAttribute("role", "group");
      const gl = document.createElement("div");
      gl.className = "group-label";
      gl.id = "snh-command-group-" + String(cmd.group).toLowerCase().replace(/[^a-z0-9]+/g, "-");
      gl.textContent = cmd.group;
      groupElement.setAttribute("aria-labelledby", gl.id);
      groupElement.appendChild(gl);
      paletteList.appendChild(groupElement);
      lastGroup = cmd.group;
    }
    const row = document.createElement("div");
    row.className = "cmd-row";
    const el = document.createElement("div");
    el.className = "cmd" + (i === activeIndex ? " active" : "");
    el.id = paletteOptionId(cmd);
    el.dataset.idx = i;
    el.setAttribute("role", "option");
    el.setAttribute("aria-selected", i === activeIndex ? "true" : "false");
    const content = document.createElement("span");
    content.className = "cmd-content";
    const label = document.createElement("span");
    const labelId = el.id + "-label";
    label.id = labelId;
    label.className = "cmd-label";
    label.textContent = cmd.label;
    const description = document.createElement("span");
    const descriptionId = el.id + "-description";
    description.id = descriptionId;
    description.className = "cmd-description";
    description.textContent = cmd.description;
    el.setAttribute("aria-labelledby", labelId + " " + descriptionId);
    content.appendChild(label);
    content.appendChild(description);
    el.appendChild(content);
    el.addEventListener("mouseenter", () => {
      activeIndex = i;
      highlightActive();
    });
    el.addEventListener("click", () => selectCommand(filteredCmds[i]));
    row.appendChild(el);
    (groupElement || paletteList).appendChild(row);
  });

  highlightActive();
}

function highlightActive() {
  if (!paletteList) return;
  paletteList.querySelectorAll(".cmd").forEach((el) => {
    const isActive = Number(el.dataset.idx) === activeIndex;
    el.classList.toggle("active", isActive);
    el.setAttribute("aria-selected", isActive ? "true" : "false");
  });
  const active = paletteList.querySelector(".cmd.active");
  if (active) active.scrollIntoView({ block: "nearest" });
  updateActivePaletteControls();
}

/* The list's placeholder while the first open on a page waits for the
 * access check. The line in the list is for sight only: a listbox may hold
 * options and groups alone, so the words go to the footer's live count, and
 * the list says it is busy. */
function renderPaletteWaiting() {
  filteredCmds = [];
  activeIndex = 0;
  paletteList.innerHTML = "";
  paletteList.setAttribute("aria-busy", "true");
  const note = document.createElement("div");
  note.id = "checking";
  note.setAttribute("aria-hidden", "true");
  note.textContent = PALETTE_CHECKING_TEXT;
  paletteList.appendChild(note);
  setPaletteCount(PALETTE_CHECKING_TEXT);
  updateActivePaletteControls();
}

/* #result-count is a polite live region and #toast a status region. A redraw
 * that leaves the count as it was (setting or clearing the favourite, a late
 * access answer) must not rewrite it, or that one action is announced twice:
 * once by the count, once by its toast. */
function setPaletteCount(text) {
  if (paletteCount && paletteCount.textContent !== text) paletteCount.textContent = text;
}

/*
 * The first open on a page waits for checkUpdateHistoryAccess, up to
 * PALETTE_ACCESS_WAIT_MS, so the list is drawn once and right. Typing goes on
 * meanwhile. Once a wait has run out, or a check on this page has finished
 * without an answer, later opens draw the full list at once, and an answer
 * arriving later redraws it with the same command highlighted where it can.
 */
function waitForPaletteAccess() {
  const check = checkUpdateHistoryAccess();
  if (!check) return;
  const host = paletteHost;
  paletteAwaitingAccess = !updateHistoryAsked && !paletteAccessWaitExpired;
  let timer = null;
  const settle = (expired) => {
    if (timer) clearTimeout(timer);
    timer = null;
    /* A check that hangs (a frame that never answers) must not make every
     * later open on this page wait as well. */
    if (expired) paletteAccessWaitExpired = true;
    if (!paletteHost || paletteHost !== host) return;
    const waited = paletteAwaitingAccess;
    paletteAwaitingAccess = false;
    /* A late redraw can drop rows above the highlight: keep the command,
     * not the row number. */
    const active = waited ? null : filteredCmds[activeIndex];
    renderResults(paletteInput ? paletteInput.value : "");
    if (active) {
      const index = filteredCmds.findIndex((cmd) => cmd.id === active.id);
      activeIndex = index >= 0 ? index : 0;
      highlightActive();
    }
    runPendingPaletteEnter();
  };
  if (paletteAwaitingAccess) timer = setTimeout(() => settle(true), PALETTE_ACCESS_WAIT_MS);
  check.then(() => settle(false));
}

/* Enter on the command list. One pressed before the list is first drawn
 * with both the access answer and the favourite in is kept, and runs then. */
function runActivePaletteCommand() {
  if (paletteAwaitingAccess || !paletteFavoriteReady) {
    paletteEnterPending = true;
    return;
  }
  selectCommand(filteredCmds[activeIndex]);
}

/* Called once the access wait and the favourite load have each finished;
 * the second of them runs a kept Enter. */
function runPendingPaletteEnter() {
  if (!paletteEnterPending || paletteAwaitingAccess || !paletteFavoriteReady) return;
  paletteEnterPending = false;
  /* An input row took the keyboard meanwhile: the Enter was not for it. */
  if (activeInputCmd) return;
  selectCommand(filteredCmds[activeIndex]);
}

function selectCommand(cmd) {
  if (!cmd) return;
  if (cmd.input) {
    showArgInput(cmd);
    return;
  }
  Promise.resolve(cmd.run()).catch((error) => {
    showToast(String(error && error.message ? error.message : error), true);
  });
  if (!cmd.keepOpen) closePalette();
}

function showArgInput(cmd) {
  if (!paletteShadow || !paletteList || !paletteInput) return;

  activeInputCmd = cmd;
  const shadow = paletteShadow;
  // Hide results, show arg input row
  paletteList.style.display = "none";
  const existingRow = shadow.getElementById("arg-row");
  if (existingRow) existingRow.remove();
  const box = shadow.getElementById("box");
  const toast = shadow.getElementById("toast");
  if (!box || !toast) return;

  const row = document.createElement("div");
  row.id = "arg-row";
  row.className = "cmd-input-row";
  const inputLabel = document.createElement("label");
  inputLabel.className = "cmd-input-label";
  inputLabel.htmlFor = "arg-input";
  inputLabel.textContent = cmd.inputLabel;
  const argInput = document.createElement("input");
  argInput.id = "arg-input";
  argInput.placeholder = cmd.placeholder || "";
  argInput.autocomplete = "off";
  argInput.spellcheck = false;
  row.appendChild(inputLabel);
  row.appendChild(argInput);
  box.insertBefore(row, toast);

  argInput.value = "";
  argInput.focus();
  /*
   * Esc in any control of the row goes back to the command list, or closes
   * the palette once a run has ended. Each control stops its own Esc, because
   * the box closes the whole palette on any Esc that reaches it. Tab is let
   * through to the box's focus trap, so it moves between the row's controls
   * and wraps instead of leaving the palette.
   */
  const leaveArgInput = (e) => {
    e.stopPropagation();
    // A finished run's message says Esc closes the palette, so here it does,
    // instead of going back to the command list.
    if (paletteShowsFinalMessage()) {
      e.preventDefault();
      closePalette();
      return;
    }
    activeInputCmd = null;
    clearPaletteConfirmation();
    if (row.isConnected) row.remove();
    if (paletteList) paletteList.style.display = "";
    if (paletteInput) paletteInput.focus();
  };
  argInput.onkeydown = (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      const cmd = activeInputCmd;
      const value = argInput.value.trim();
      if (!cmd) return;
      Promise.resolve(cmd.run(value)).catch((error) => {
        showToast(String(error && error.message ? error.message : error), true);
      });
      if (!cmd.keepOpen) closePalette();
    }
    if (e.key === "Escape") {
      leaveArgInput(e);
      return;
    }
    if (e.key !== "Tab") e.stopPropagation();
  };
  // A command's own controls under the input. Only the input runs: Enter in
  // any other control does nothing.
  if (typeof cmd.argExtras === "function") {
    cmd.argExtras({
      row,
      input: argInput,
      keydown: (e) => {
        if (e.key === "Escape") {
          leaveArgInput(e);
          return;
        }
        if (e.key === "Enter") e.preventDefault();
        if (e.key !== "Tab") e.stopPropagation();
      },
    });
  }
}

/*
 * A step that changes something beyond the page, offered for an explicit
 * click. Focus stays where it was, so Enter in the input never confirms it:
 * only the button does, reached by mouse or by Tab. Returns false when the
 * palette has closed and there is nowhere to ask, and then nothing runs.
 *
 * Drawn in this order: the title (the reason), the note (the consequence, in
 * the amber that says "this changes your session"), the lead-in, the steps.
 */
function showPaletteConfirmation({ title, note, lead, steps, confirmLabel, onConfirm, onCancel }) {
  clearPaletteConfirmation();
  if (!paletteShadow) return false;
  const box = paletteShadow.getElementById("box");
  const toast = paletteShadow.getElementById("toast");
  if (!box || !toast) return false;

  const panel = document.createElement("div");
  panel.id = "palette-confirm";
  panel.setAttribute("role", "group");
  panel.setAttribute("aria-labelledby", "palette-confirm-title");
  panel.setAttribute("aria-live", "polite");
  const heading = document.createElement("p");
  heading.id = "palette-confirm-title";
  heading.textContent = title;
  panel.appendChild(heading);
  if (note) {
    const noteEl = document.createElement("p");
    noteEl.className = "confirm-note";
    noteEl.textContent = note;
    panel.appendChild(noteEl);
  }
  if (lead) {
    const leadEl = document.createElement("p");
    leadEl.className = "confirm-lead";
    leadEl.textContent = lead;
    panel.appendChild(leadEl);
  }
  if (steps && steps.length) {
    const list = document.createElement("ol");
    steps.forEach((step) => {
      const item = document.createElement("li");
      item.textContent = step;
      list.appendChild(item);
    });
    panel.appendChild(list);
  }
  const actions = document.createElement("div");
  actions.className = "confirm-actions";
  const cancel = document.createElement("button");
  cancel.type = "button";
  cancel.textContent = "Cancel";
  const confirm = document.createElement("button");
  confirm.type = "button";
  confirm.className = "primary";
  confirm.textContent = confirmLabel;
  actions.appendChild(cancel);
  actions.appendChild(confirm);
  panel.appendChild(actions);

  let settled = false;
  const settle = (callback) => {
    if (settled) return;
    settled = true;
    panel.remove();
    // The clicked button went with the panel, which would drop focus onto the
    // page, out of reach of the palette's Esc.
    returnPaletteFocusToInput();
    if (typeof callback === "function") callback();
  };
  confirm.addEventListener("click", () => settle(onConfirm));
  cancel.addEventListener("click", () => settle(onCancel));

  clearTimeout(showToast._t);
  toast.style.display = "none";
  box.insertBefore(panel, toast);
  return true;
}

function clearPaletteConfirmation() {
  const panel = paletteShadow && paletteShadow.getElementById("palette-confirm");
  if (panel) panel.remove();
}

// Focus back where typing goes: the open command's input, else the search box.
function returnPaletteFocusToInput() {
  if (!paletteShadow) return;
  const target = paletteShadow.getElementById("arg-input") || paletteInput;
  if (target) target.focus();
}

/*
 * Variable Prefill's "Read from": this instance, or another ServiceNow
 * instance open in this browser, from the worker's PREFILL_SOURCE_INSTANCES.
 * It shows only when another instance is open, and nothing is remembered
 * between openings: each opening starts on this instance, while repeated runs
 * from one opening keep the choice. The prerequisite is explained in the hint
 * under it before anyone needs to know it.
 */
const PREFILL_SOURCE_HINT_OTHERS =
  "Another instance appears here once it is open in a tab and signed in. Reopen Variable Prefill to see it.";
const PREFILL_SOURCE_HINT_NONE =
  "To copy from another instance, open it in a tab and sign in, then reopen Variable Prefill.";

function prefillSourceHasOption(select, origin) {
  return Array.from(select.options || []).some((option) => option.value === origin);
}

function mountPrefillSourcePicker({ row, input, keydown }) {
  const here = location.origin;
  const label = document.createElement("label");
  label.className = "cmd-input-label";
  label.htmlFor = "arg-source";
  label.textContent = "Read from";
  const select = document.createElement("select");
  select.id = "arg-source";
  const own = document.createElement("option");
  own.value = here;
  own.textContent = "This instance (" + prefillInstanceLabel(here) + ")";
  select.appendChild(own);
  select.value = here;
  select.onkeydown = keydown;
  label.hidden = true;
  select.hidden = true;
  const hint = document.createElement("div");
  hint.id = "arg-hint";
  hint.className = "cmd-input-hint";
  hint.textContent = PREFILL_SOURCE_HINT_NONE;
  row.appendChild(label);
  row.appendChild(select);
  row.appendChild(hint);

  /* A link shows the instance it will be read from as soon as it is in the
   * input. Only a link to an instance in the list moves it, and text that is
   * not a link leaves the person's own choice alone. The run parses again
   * and decides, so this is only ever a convenience. */
  const followLink = () => {
    const link = prefillLinkIn(input.value);
    if (link && !link.refused && prefillSourceHasOption(select, link.origin)) select.value = link.origin;
  };
  input.addEventListener("input", followLink);

  // A page left open across an extension reload throws here, synchronously;
  // the row then simply stays on this instance.
  let request;
  try {
    request = Promise.resolve(chrome.runtime.sendMessage({ type: "PREFILL_SOURCE_INSTANCES" }));
  } catch (e) {
    return;
  }
  request
    .then((resp) => {
      if (!select.isConnected || !resp || resp.ok !== true || !Array.isArray(resp.origins)) return;
      const others = resp.origins.filter(
        (entry) => entry && typeof entry.origin === "string" && entry.origin !== here
      );
      if (!others.length) return;
      others.forEach((entry) => {
        const option = document.createElement("option");
        option.value = entry.origin;
        option.textContent = String(entry.label || prefillInstanceLabel(entry.origin));
        try {
          option.title = new URL(entry.origin).hostname;
        } catch (e) {}
        select.appendChild(option);
      });
      label.hidden = false;
      select.hidden = false;
      hint.textContent = PREFILL_SOURCE_HINT_OTHERS;
      followLink();
    })
    .catch(() => {});
}

// The run's view of Read from, or null when the palette has none.
function prefillSourcePicker() {
  const select = paletteShadow && paletteShadow.getElementById("arg-source");
  if (!select) return null;
  return {
    // Until the list arrives, the select is hidden and the run is local.
    chosenOrigin: () => (select.hidden ? "" : select.value),
    show: (origin) => {
      if (prefillSourceHasOption(select, origin)) select.value = origin;
    },
    othersOpen: () => !select.hidden && Array.from(select.options || []).length > 1,
  };
}

function clampPalettePosition(box, left, top, dimensions) {
  const gutter = 8;
  const size = dimensions || box.getBoundingClientRect();
  const maxLeft = Math.max(gutter, window.innerWidth - size.width - gutter);
  const maxTop = Math.max(gutter, window.innerHeight - size.height - gutter);
  return {
    left: Math.min(Math.max(gutter, left), maxLeft),
    top: Math.min(Math.max(gutter, top), maxTop),
  };
}

function positionPaletteBox(box, left, top, dimensions) {
  if (!box) return;
  const next = clampPalettePosition(box, left, top, dimensions);
  box.style.position = "fixed";
  box.style.left = next.left + "px";
  box.style.top = next.top + "px";
  box.style.margin = "0";
  palettePosition = next;
}

function resetPalettePosition(box) {
  palettePosition = null;
  if (!box) return;
  box.style.position = "";
  box.style.left = "";
  box.style.top = "";
  box.style.margin = "";
}

function makePaletteDraggable(box, handle) {
  if (!box || !handle) return () => {};
  let drag = null;
  let pendingPosition = null;
  let dragFrame = 0;

  const flushDragPosition = () => {
    dragFrame = 0;
    if (!drag || !pendingPosition) return;
    positionPaletteBox(
      box,
      pendingPosition.left,
      pendingPosition.top,
      { width: drag.width, height: drag.height }
    );
    pendingPosition = null;
  };

  const stopDragging = (e) => {
    if (!drag) return;
    if (dragFrame) {
      window.cancelAnimationFrame(dragFrame);
      dragFrame = 0;
    }
    flushDragPosition();
    drag = null;
    pendingPosition = null;
    handle.classList.remove("dragging");
    try {
      if (e && handle.hasPointerCapture(e.pointerId)) {
        handle.releasePointerCapture(e.pointerId);
      }
    } catch (error) {}
  };

  const onPointerDown = (e) => {
    if (e.button !== 0) return;
    const rect = box.getBoundingClientRect();
    drag = {
      pointerId: e.pointerId,
      offsetX: e.clientX - rect.left,
      offsetY: e.clientY - rect.top,
      width: rect.width,
      height: rect.height,
    };
    handle.classList.add("dragging");
    try {
      handle.setPointerCapture(e.pointerId);
    } catch (error) {}
    e.preventDefault();
  };

  const onPointerMove = (e) => {
    if (!drag || e.pointerId !== drag.pointerId) return;
    pendingPosition = {
      left: e.clientX - drag.offsetX,
      top: e.clientY - drag.offsetY,
    };
    if (!dragFrame) {
      dragFrame = window.requestAnimationFrame(flushDragPosition);
    }
  };

  const onPointerUp = (e) => {
    if (!drag || e.pointerId !== drag.pointerId) return;
    stopDragging(e);
  };

  const onDoubleClick = (e) => {
    e.preventDefault();
    stopDragging(e);
    resetPalettePosition(box);
  };

  const onResize = () => {
    if (!palettePosition) return;
    positionPaletteBox(box, palettePosition.left, palettePosition.top);
  };

  handle.addEventListener("pointerdown", onPointerDown);
  handle.addEventListener("pointermove", onPointerMove);
  handle.addEventListener("pointerup", onPointerUp);
  handle.addEventListener("pointercancel", onPointerUp);
  handle.addEventListener("dblclick", onDoubleClick);
  window.addEventListener("resize", onResize);

  return () => {
    if (dragFrame) window.cancelAnimationFrame(dragFrame);
    handle.removeEventListener("pointerdown", onPointerDown);
    handle.removeEventListener("pointermove", onPointerMove);
    handle.removeEventListener("pointerup", onPointerUp);
    handle.removeEventListener("pointercancel", onPointerUp);
    handle.removeEventListener("dblclick", onDoubleClick);
    window.removeEventListener("resize", onResize);
  };
}

function trapPaletteFocus(event) {
  if (event.key !== "Tab" || !paletteShadow) return;
  const focusable = Array.from(
    paletteShadow.querySelectorAll(
      'input:not([disabled]),select:not([disabled]),button:not([disabled]),[tabindex]:not([tabindex="-1"])'
    )
  ).filter((element) => !element.hidden);
  if (!focusable.length) return;

  const current = paletteShadow.activeElement;
  const currentIndex = focusable.indexOf(current);
  const nextIndex = event.shiftKey
    ? (currentIndex <= 0 ? focusable.length - 1 : currentIndex - 1)
    : (currentIndex < 0 || currentIndex === focusable.length - 1 ? 0 : currentIndex + 1);
  event.preventDefault();
  focusable[nextIndex].focus();
}

function openPalette() {
  if (paletteHost) {
    paletteInput && paletteInput.focus();
    return;
  }

  palettePreviousFocus = document.activeElement;
  paletteHost = document.createElement("div");
  paletteHost.id = "snh-palette-host";
  document.body.appendChild(paletteHost);
  paletteShadow = paletteHost.attachShadow({ mode: "closed" });

  paletteShadow.innerHTML = `
    <style>${PALETTE_CSS}</style>
    <div id="overlay">
      <div id="box" role="dialog" aria-modal="true" aria-labelledby="palette-title">
        <div id="palette-head" title="Drag to move. Double-click to recenter.">
          <div>
            <div id="palette-kicker">GlideLens</div>
            <div id="palette-title-row">
              <img id="drag-indicator" src="${chrome.runtime.getURL("icons/drag-indicator.svg")}" alt="" aria-hidden="true" />
              <div id="palette-title">Command palette</div>
            </div>
            <div id="palette-drag-hint">Drag header to move. Double-click to recenter.</div>
          </div>
          <span id="shortcut-key" aria-label="Backslash shortcut">\\</span>
        </div>
        <div id="search-wrap">
          <input id="search" role="combobox" aria-label="Search commands" aria-autocomplete="list" aria-controls="results" aria-expanded="true" placeholder="Search commands…" autocomplete="off" spellcheck="false" />
          <span id="kbd-hint">Type to filter</span>
        </div>
        <div id="results" role="listbox" aria-label="Available commands"></div>
        <button id="favorite-command" type="button" aria-pressed="false" hidden>☆</button>
        <div id="toast" role="status"></div>
        <div id="palette-footer">
          <span id="active-shortcut" hidden></span>
          <span id="result-count" aria-live="polite"></span>
          <div id="key-help" aria-label="Keyboard controls">
            <span><kbd>Up / Down</kbd> Navigate</span>
            <span><kbd>Enter</kbd> Run</span>
            <span><kbd>Esc</kbd> Close</span>
          </div>
        </div>
      </div>
    </div>
  `;

  paletteInput = paletteShadow.getElementById("search");
  paletteList  = paletteShadow.getElementById("results");
  paletteToast = paletteShadow.getElementById("toast");
  paletteCount = paletteShadow.getElementById("result-count");
  paletteFavoriteButton = paletteShadow.getElementById("favorite-command");
  paletteActiveShortcut = paletteShadow.getElementById("active-shortcut");
  const paletteBox = paletteShadow.getElementById("box");
  const paletteHead = paletteShadow.getElementById("palette-head");
  paletteDragCleanup = makePaletteDraggable(paletteBox, paletteHead);
  if (palettePosition) {
    positionPaletteBox(paletteBox, palettePosition.left, palettePosition.top);
  }

  activeIndex = 0;
  activeInputCmd = null;
  waitForPaletteAccess();
  loadPaletteFavorite(() => {
    if (!paletteHost || !paletteInput) return;
    activeIndex = 0;
    paletteFavoriteReady = true;
    renderResults(paletteInput.value);
    runPendingPaletteEnter();
  });
  paletteInput.focus();

  paletteInput.addEventListener("input", () => {
    activeIndex = 0;
    renderResults(paletteInput.value);
  });

  paletteInput.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (filteredCmds.length) activeIndex = (activeIndex + 1) % filteredCmds.length;
      highlightActive();
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (filteredCmds.length) {
        activeIndex = (activeIndex - 1 + filteredCmds.length) % filteredCmds.length;
      }
      highlightActive();
    } else if (e.key === "Enter") {
      e.preventDefault();
      runActivePaletteCommand();
    }
  });

  if (paletteFavoriteButton) {
    paletteFavoriteButton.addEventListener("click", () => {
      toggleFavoriteCommand(filteredCmds[activeIndex]);
    });
  }

  if (paletteList) {
    paletteList.addEventListener("scroll", positionPaletteFavoriteButton, { passive: true });
  }

  if (paletteBox) {
    paletteBox.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        closePalette();
        return;
      }
      trapPaletteFocus(event);
    });
  }

  const overlay = paletteShadow.getElementById("overlay");
  if (overlay) overlay.addEventListener("click", (e) => {
    if (e.target === overlay) closePalette();
  });
}

function closePalette() {
  if (paletteHost) {
    if (paletteDragCleanup) paletteDragCleanup();
    paletteDragCleanup = null;
    paletteHost.remove();
    paletteHost = null;
    paletteShadow = null;
    paletteInput = null;
    paletteList = null;
    paletteToast = null;
    paletteCount = null;
    paletteFavoriteButton = null;
    paletteActiveShortcut = null;
    activeInputCmd = null;
    paletteAwaitingAccess = false;
    paletteFavoriteReady = false;
    paletteEnterPending = false;
    if (palettePreviousFocus && typeof palettePreviousFocus.focus === "function") {
      try {
        palettePreviousFocus.focus({ preventScroll: true });
      } catch (e) {
        palettePreviousFocus.focus();
      }
    }
    palettePreviousFocus = null;
  }
}

// Bare \ listener — attached in EVERY frame, because in the classic UI the
// keypress usually lands inside the gsft_main iframe, not the top frame.
// The top frame owns the single palette; sub-frames route the trigger up
// through the background worker. Editable controls are ignored so users can
// still type a backslash into fields and code editors.
const handledPaletteKeyEvents = new WeakSet();

function isEditablePaletteShortcutTarget(e) {
  const path = typeof e.composedPath === "function" ? e.composedPath() : [e.target];
  return path.some((node) => {
    if (!node || node.nodeType !== Node.ELEMENT_NODE) return false;
    const tag = String(node.tagName || "").toLowerCase();
    if (tag === "input" || tag === "textarea" || tag === "select") return true;
    if (node.isContentEditable) return true;
    if (typeof node.matches !== "function") return false;
    return node.matches(
      '[contenteditable=""],[contenteditable="true"],[role="textbox"],' +
      ".CodeMirror,.CodeMirror-code,.monaco-editor,.ace_editor"
    );
  });
}

function handlePaletteShortcut(e) {
  if (handledPaletteKeyEvents.has(e) || e.repeat) return;
  const isBareBackslash =
    e.key === "\\" && !e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey;
  if (isBareBackslash && !isEditablePaletteShortcutTarget(e)) {
    handledPaletteKeyEvents.add(e);
    e.preventDefault();
    e.stopPropagation();
    if (window === window.top) {
      togglePalette();
    } else {
      chrome.runtime.sendMessage({ type: "TOGGLE_PALETTE" });
    }
  }
}

window.addEventListener("keydown", handlePaletteShortcut, true);
document.addEventListener("keydown", handlePaletteShortcut, true);

/*
 * Orphan cleanup, for one release only.
 *
 * The translation icons and field-name badges were removed in this version,
 * but a tab that was already open when the extension updated still has them
 * in its DOM, and nothing left in the code would ever take them down. Delete
 * this call in the release after the one that ships it.
 */
removeSnhElements(".snh-trans-icon, .snh-fieldname");

// Alt+double-click toggles the per-variable insight icons on a Service Portal
// catalog form. Gated: turning them ON requires an open catalog item, so a
// stray Alt+double-click anywhere else is a silent no-op. Turning them OFF works
// anywhere. The command palette entry is the discoverable alternative.
if (window === window.top) {
  document.addEventListener(
    "dblclick",
    (event) => {
      if (!event.altKey) return;
      const turningOn = !SNH.varInsightOn;
      if (turningOn && !isSysId(currentCatalogItemDefinitionSysId())) return;
      toggleVariableInsightIcons().catch(() => {});
    },
    true
  );
}
