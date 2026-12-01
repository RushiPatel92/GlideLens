# GlideLens architecture

GlideLens is a dependency-free Manifest V3 extension. ServiceNow's frame model
and Chrome's separated JavaScript worlds determine its runtime design.

## Frames and JavaScript worlds

ServiceNow classic UI usually hosts the application inside an iframe named
`gsft_main`, while the toolbar and shell occupy the top frame. The form DOM
lives in `gsft_main`.

A Chrome content script runs in an isolated world. It can inspect and modify the
DOM but cannot read page globals such as `g_form`, `g_user`, or `g_ck`. Code that
needs those globals is injected with `chrome.scripting.executeScript` using
`world: "MAIN"`; DOM-only behavior remains in isolated content scripts.

Content scripts and context discovery run across frames. Runtime code must use
the frame that actually supplies the required ServiceNow context, not assume the
top frame or broadcast expensive work indiscriminately.

## Message and REST flow

- The popup talks only to the service worker (`GET_TAB_FRAMES`); it sends
  nothing to content scripts.
- Content scripts ask the service worker to open tabs with the `OPEN_URL`
  message because content scripts cannot call `chrome.tabs.create`.
  `openUrlTabOptions` derives the new tab's placement from `sender.tab` so the
  destination opens in the originating tab's window, at its index plus one, with
  it as `openerTabId`. Every one of those values is validated first: a missing
  `sender.tab`, a non-integer id or window, or a negative index falls back to
  Chrome's default placement rather than passing a guess to `tabs.create`.
- `content.js` Table API reads use `snGetMany`/`snGet`, which delegate to the
  service worker and a MAIN-world request so `X-UserToken` can come from `g_ck`.
  The content-script side awaits `sendMessage` with no timeout of its own, so a
  worker handler that never answers strands the caller — every worker read must
  therefore be time-bounded per frame.

Never fetch the Table API directly from an isolated content script. Although
the session cookie may accompany a same-origin request, the CSRF token does
not. Instances that enforce the token answer 401, and callers can mistakenly
turn that failure into an apparently empty result.

Code Search uses dedicated request routes:

- `SN_CODE_SEARCH_GET` sends Table API search requests through one resolved
  token-bearing frame per tab.
- `SN_CODE_SEARCH_API_GET` uses the same frame resolution, stale-frame retry,
  and 401 re-resolution behavior for ServiceNow's Code Search endpoint.

Do not route Code Search through a handler that fans requests out to every
frame; doing so multiplies every source query on classic pages.

No worker path injects with `allFrames`. `executeScript({ allFrames: true })`
does not fail on a frame it cannot inject into — it never settles at all, so a
`.catch()` is not a timeout and a handler awaiting it never reaches
`sendResponse`. One shared discovery replaced it: content scripts answer a
`DISCOVER_FRAME` broadcast with `FRAME_AVAILABLE`, the worker collects each
`sender.frameId`, and every injection then targets one concrete frame with its
own timeout. A frame that hangs costs its own result and nothing else.

Those ceilings exist only to turn "never settles" into "eventually errors", so
each is sized well above what its operation really takes: the 5s default suits a
synchronous DOM read, and a Table API read gets 30s because it waits on the
instance. Do not put a new caller on the default without checking what it waits
for — a ceiling near the expected duration trades the hang for a spurious
failure.

Prefill is bound by inactivity rather than by a runtime budget, with a
ten-minute backstop for a page that emits progress forever. It has no bounded
runtime, and `Promise.race` does not cancel `executeScript`: abandoning a fill
leaves it typing into the form while the caller believes nothing happened, and a
retry would overlap it. So the progress message the fill emits per variable is
the heartbeat, a stall is reported as "may still be running" rather than as an
empty result, and only one fill runs per tab — the lock held until the injection
settles, not until the answer is sent. Any future long-running mutation needs
the same treatment, not a bigger number.

A read that got no usable answer while some frame never answered is
**inconclusive**, not empty. A negative answer from one frame says nothing about
a frame that timed out: the shell can report "no form here" while the frame
holding the form never replies. Never let other frames' negative answers turn a
timeout into a conclusive no.

Caching a discovered frame list is **opt-in**, and only `SN_TABLE_GET` opts in:
one user action can issue a dozen reads and each discovery costs a fixed wait. A
cached list is a stale list, so anything one-shot, context-sensitive, or mutating
— Debug Timeline start, prefill, `sys_id`, the popup probe — must discover
fresh, or it acts on a frame list that predates the frame it needed. The cache is
dropped when a load starts in that tab. Token-frame resolution layers on top: it
probes the discovered frames individually and caches the first that exposes
`g_ck`.

Reads resolve `{ results, failures }`. A frame that timed out or threw is
recorded rather than dropped, because "no form on this page" and "no frame ever
answered" are different answers and callers have to tell them apart. Reads may
also pass an `accept` predicate to resolve at the first frame that answers;
without one, a hung sibling holds a successful read for the whole ceiling.

Record Lens follows the same single-frame rule through
`SN_RECORD_SEARCH_GET`. Its metadata and result reads are bounded but repeated,
so they must not use the fan-out `SN_TABLE_GET` path either. Impersonate reads
through that same route rather than adding a fourth: its reads have the same
bounded, repeated shape, which is why `record_search.js` is injected alongside
it. Update Set Lens has its own route, `SN_UPDATE_SET_LENS_GET`, because
`tokenFrameGet` has no ceiling and `SN_RECORD_SEARCH_GET` adds none: its
reader is wrapped in `withTimeout` the way Translation Lens's is. Version Lens
reads through that same route, with `update_set_lens.js` injected alongside it.

## Command palette

The palette is mounted only in the top frame, inside a closed shadow root. Every
frame listens for a bare `\`; sub-frames route the trigger up through the
service worker rather than mounting a second palette.

`buildCommands()` returns the command list for the current page, so
state-dependent entries (Debug Timeline Start versus Stop, playbook-only
commands) are decided per open. It ends in `validatePaletteCommands`, which
throws on a command missing an id, label, or description, on an `input` command
without an explicit `inputLabel`, and on any duplicate visible label
(case-insensitively). Two commands that can appear together must be
distinguishable by label alone; a description may not be the only thing telling
them apart.

**Admin-only commands.** Update Set Lens, Version Lens, Customer Updates and
Playbook Updates read or list `sys_update_xml`, and stock ServiceNow answers a
non-admin 403 on every update table (measured as the PDI's `itil` user,
2026-11-01; `sys_metadata` alone answers 200 with no rows). The same read stands
in for admin for the rest of the set, each measured as `itil` the same day:

- **Playbooks** and eight Dev Links (Background Scripts, Script Includes,
  Business Rules, Client Scripts, UI Actions, Update Sets, Fix Scripts, REST
  Explorer) open on "Security constraints prevent access".
- **System Logs, Scheduled Jobs and Sys Properties** open with 19 or 20 of every
  20 rows "removed by Security constraints", and Flow Designer draws nothing.
- **Search Sources** is refused `sn_codesearch_table`.

`ADMIN_ONLY_COMMANDS` names those commands by id and `ADMIN_ONLY_GROUPS` covers
Dev Links by group, so a new link is covered too. `commandsForAccess` drops
both while `updateHistoryAccess` is `"refused"`.

The Dev Links are hidden as a group on this one proxy, not link by link. That
is an accepted cost for an account that is not stock: a delegated developer
whose scope grants Script Includes or Business Rules but not update history, or
a holder of a Flow Designer role, loses links that would work for them, and so
does a non-admin given a playbook role but not update history, for Playbooks.

Commands that need other access stay listed, because each reports what it
lacked:

- **Translation Lens and Code Search** work in part. Code Search marks each
  refused source "access denied".
- **Record Lens** says it lacks the table metadata, because `sys_dictionary`
  answers `itil` 200 with no rows.
- **Catalog Logic and Variable Insight** toast the 403 on
  `catalog_script_client`.
- **Impersonate** needs the impersonator role, which this read cannot stand in
  for.

The answer comes from `checkUpdateHistoryAccess`, a one-row `SN_TABLE_GET` of
`sys_update_xml` with `expectedOrigin`, `requireToken`, `noCount` and
`settleOnRefusal`, not from a role:

- No surface names the session's roles reliably. `/api/now/ui/user/current_user`
  returns none, `g_user` is classic-only, and Workspace and Portal carry a
  `NOW.user` without them. The read is also the very thing the four need, and it
  follows impersonation.
- `expectedOrigin` keeps the answer to this instance's frames. A frame embedded
  from another instance reads as that instance's session, so its 403 would hide
  the commands from an admin here, and its rows would show them to a non-admin.
  Such a frame answers `wrongOrigin`, which settles nothing. Prefill passes the
  same option for the same reason.
- `noCount` sends `sysparm_no_count=true`: 0.2 s against 0.77 s with the count,
  measured on a large customer instance.
- `settleOnRefusal` lets one frame's 403 end the fan-out (`tableReadSettles`).
  Without it a refusal waits for every frame, and a hung one holds it for the
  30 s ceiling. Other callers keep waiting for a success.
- Only a 403 is an answer. A timeout, a 401, a server fault or a page with no
  token leaves the state `"unknown"`, the commands stay, and the next open asks
  again. An admin on a slow instance must never lose them.
- The answer lives for the page, never in storage. The palette is mounted in the
  top frame, which survives in-shell navigation, and Impersonate's start and
  stop reload it, so impersonating from this tab never leaves a stale list. A
  session change made in another tab (impersonation ended there, or signing in
  as someone else) shows here only after this tab reloads, because nothing
  crosses tabs into the content script's state.

`waitForPaletteAccess` makes the first open on a page wait for the answer, up to
`PALETTE_ACCESS_WAIT_MS` (1.5 s), so the list is drawn once and right. Meanwhile
`renderResults` draws `#checking`, a line for sight only (`aria-hidden`, because
a listbox may own only options and groups), marks `#results` `aria-busy`, and
puts the same words in `#result-count`, the footer's polite live region. Typing
continues. Once a wait has run out (`paletteAccessWaitExpired`, held for the
page) or a check on this page has finished without an answer, later opens draw
the full list at once, so a check held by a hung frame costs one wait, not one
per open. An answer arriving after the list is drawn redraws it and keeps the
highlighted command by id, falling back to the first row when that command was
the one removed.

`runActivePaletteCommand` keeps an Enter pressed before the list is first drawn
with both the access answer and the favourite in (`paletteFavoriteReady`, set by
`loadPaletteFavorite`'s callback, which runs even when storage fails), and
`runPendingPaletteEnter` runs it from whichever of the two finishes last. If an
input row took the keyboard in between, the kept Enter is dropped, not run.

Presentation rules that must survive future commands:

- **Labels are one or two words; the description carries the action.** Both are
  searched, along with the legacy `keywords` array, so renaming a command does
  not strand the term people already type.
- **A label match outranks a description match.** Because descriptions and
  keywords are searched too, a command's own complete label can also match some
  *other* command through that command's description — "Variable Values" matches
  Variable Prefill, whose description reads "Copy variable values from another
  ticket". `paletteMatchTier` therefore scores exact label, label prefix,
  label substring, then everything else, and `orderPaletteCommands` sorts by it.
  Without this, ordering was declaration order alone and Enter ran the wrong
  command. `tests/command_palette.test.js` asserts every built-in command ranks
  first for its own label; keep that passing when adding commands.
- **Grouping is declared, not adjacency-based.** `PALETTE_GROUP_ORDER` ranks
  Favorite, Tools, Record, Catalog, Navigate, Dev Links, and
  `orderPaletteCommands` sorts by that rank with a stable index tiebreak. The
  command array itself returns to Tools after Catalog, so rendering group
  headers as the array is walked repeats headers and breaks under filtering.
  Do not reintroduce that. Relevance ranks whole groups rather than individual
  rows across groups, for the same reason: the group holding the best match
  leads, but its members stay together.
- **A favourite is a logical key, not a command id.** `paletteFavoriteKey`
  prefers `cmd.favoriteKey`, so Debug Timeline's Start and Stop commands share
  one key and the favourite survives recording state changes.
  `normalizePaletteFavoriteKey` migrates an already-stored `start-debug-timeline`
  or `stop-debug-timeline` value on load and rewrites it. Give any future
  stateful command the same treatment.
- **The favourite appears once.** `preparePaletteCommands` clones the favourite
  into the `Favorite` group and filters the original out of the rest, and only
  while the query is empty.

Accessibility invariants:

- `#results` is the `listbox`; the search input is the `combobox` and points at
  the active option with `aria-activedescendant`, so arrow navigation is
  announced without moving DOM focus.
- Options carry stable ids from `paletteOptionId` and take their accessible name
  from their label and description elements via `aria-labelledby`.
- **Nothing interactive goes inside an option.** The favourite control is a
  single `<button>` positioned against whichever row is active, and the active
  command's shortcut hint lives in the footer. A button nested in a
  `role="option"` is not a valid listbox.
- Group labels are wrapped in a `role="group"` element referenced by
  `aria-labelledby` rather than being emitted as bare rows in the listbox.
- `trapPaletteFocus` keeps Tab and Shift+Tab inside the palette, and
  `closePalette` restores `palettePreviousFocus`. Escape closes from anywhere in
  the dialog; inside an inline argument row it returns to the command list
  instead.
- `.cmd` has a fixed height and only the active row's description expands, to a
  clamped two lines. Moving the selection must not resize rows, or the list
  jumps under the pointer during arrow navigation.

The inline argument row is rebuilt for each command rather than reused, so a
label or placeholder cannot survive from the previously selected command.

## Record Lens

Record Lens is the palette label and panel heading for the Record Search
feature; `record_search.js` and `record_search_ui.js` keep their file names.

It performs read-only Table API lookup against one verified table.
Its combobox sends query-safe contains needles, including a complete label
phrase and underscore-normalized technical-name form for clean multi-word
input. User-facing table labels are read from table-level `sys_documentation`
rows, with `sys_db_object.label` as an access fallback; technical names come
from `sys_db_object`. The label and technical-name queries receive separate
bounded 50-row candidate windows so one cannot crowd out the other. Results are
merged, verified, relevance-ranked, and the scrollable combobox returns at most
50; the feature never downloads the full table catalog.
A returned suggestion must also contain that anchor in its label or name, so an
ignored server condition cannot populate the combobox with unrelated tables.
A third read runs alongside the other two and is allowed to fail. It names the
candidates whose `super_class.name` is `sys_import_set_row`. Its window holds
100 rows. When it comes back full, it is an arbitrary slice, so one follow-up
`nameIN` read asks about the untagged candidates on screen. The menu tags
those import set staging tables, and lists them after the other matches unless
their exact technical name was typed. That rule compares the name directly,
because a table labelled with its own name ranks as an exact label first. A
staging table can carry the exact label
of the table its rows are loaded into, and is usually empty once they are. A
user searching one by that label sees no results and concludes Record Lens is
broken. The resolved hierarchy sets the same flag on a chosen table, and the
field summary and an empty result both name it. The two flags differ, and that
is accepted. The menu tags only direct children of `sys_import_set_row`.
Starred tables carry no flag, so they are untagged in the menu. The chosen
table's flag covers any descendant.
A table parsed conservatively from the current URL can be offered initially,
but it still has to resolve through live metadata before use. Workspace opening
and workspace discovery are intentionally outside this feature.

`recordContextFromText` is that URL parser, and it is shared with sys_id
lookup. It tries each of up to three decoded variants of the text, matches a
Workspace `/now/…/record/<table>/<sys_id>` route first, then a classic
`/<table>.do` route. A classic route ending in `_list` has that suffix stripped,
because `<table>_list.do` is the list view of `<table>`, not a table named
`<table>_list` — without that, the one page that names its table unambiguously
preselected a table that resolves to nothing. Keep the parser conservative: it
only ever produces a candidate, and `sys_db_object` still decides whether that
candidate is real and readable.

Text search never guesses columns. It walks `sys_db_object.super_class`, reads
the hierarchy's bounded `sys_dictionary` rows, and classifies each confirmed
field by `internal_type`:

- **text**: `TEXT_TYPES`, searchable and showable;
- **reference**: searchable and showable;
- **other**: `SHOW_ONLY_TYPES`, showable only.

The other list holds booleans, numbers, currency and price, dates and times,
durations, `choice`, `glide_list`, and a few name types. Every one was
confirmed as a `sys_glide_object` name on a live instance. The legacy `numeric`
is not one, so it stays out. HTML, script, journal, password, encrypted,
condition and variable types are never listed.

**Search and Show are separate pickers.** The owner reported that a
many-to-many supplier-company table offered none of its useful columns. It had
four references, no display field, and opened with nothing selected. Its
references could only filter, and choosing a field to show meant searching it.

- **Searching a reference** sends `refLIKE<anchor>`. That matches the
  referenced record's display value: verified read-only on a customer instance,
  where a name fragment matched every row on two reference fields and a sys_id
  fragment matched none. The row check already compares display values. A
  reference search is a join on the instance, so it counts toward the six.
- **Defaults.** Known-table presets are intersected with the live rows, then
  display fields, then generic summary fallbacks, all searchable. A table with
  none of these gets its first four references (`DEFAULT_REFERENCE_FIELDS`).
  Show starts as what is searched.
- **Show** holds up to six columns in tick order; the first is the row's title.
  `selectVerifiedColumns` accepts any listed field. When no columns are named,
  a row shows what was searched, as before the split. The panel reaches that
  state only when a table opens with nothing to search, and its button then
  reads "Show searched fields" rather than zero. The last column cannot be
  unticked.
- **One rule for searchability.** `isSearchable` lets the kind decide when
  there is one, so a flag cannot contradict it. The panel calls the engine's
  rule rather than copying it. Remembered columns are capped by
  `MAX_SHOW_COLUMNS`, not by the search-field cap.
- **Pickers are checkbox groups.** Each list is a `role="group"` of checkboxes
  under a disclosure button (`aria-expanded`, `aria-controls`), not a
  listbox, because its children are not options. A column's position badge and
  a row's "match" tag are each their own word when read aloud.
- **Ticked rows are sorted on opening, never while open.** Opening a picker
  moves its ticked rows into a Selected group above the rest. Columns go in
  shown order, so the badges read 1, 2, 3 down the list, and search fields go in
  list order. A row ticked while the list is open stays where it was pressed,
  so nothing moves under the pointer. Opening also empties the find box and
  puts the cursor in it. The box matches a field's label or technical name.
  Enter in it is swallowed, because it would submit the search form, and
  Escape hands focus back to the picker's button. A search that took focus
  from a row in a list closed meanwhile also returns it to that button, since
  a row in a hidden list is connected and enabled but cannot hold focus. The
  no-match note is a `role="status"` that is always present and empty while
  rows match, so it is announced when written.
- **The lists are sized to the panel.** The panel clips with
  `overflow:hidden`, so a list is `min(600px, 100vw − 260px)` wide. That keeps
  the Show list, which starts further right, inside the panel at any width
  above the narrow layout. The narrow layout stacks the buttons, so each list
  spans the panel. Height is bounded by the window as well as capped at 380px,
  so on a short window the last rows stay scrollable instead of sitting below
  the panel's clip.
- **A display field of a show-only type**, such as a date, is not added to the
  default columns, because Show starts as what is searched. It can be ticked in
  Show. This is a decision, not a gap.
- **A searched reference the session cannot read** comes back with its
  `sys_id` and a blank display value, so the server's by-name match cannot be
  verified. The search reports an access problem, as a filter's blank
  read-back does, when all three hold: nothing verified, a searched reference
  has no display value on any returned row, and at least one row holds its
  `sys_id`. A reference that is simply empty is not an access answer. That
  matters because nothing verifying is routine: the server matches one word
  of the term, and verification checks the whole of it. When only some rows
  are blank, they are dropped as unverified. Filter-only and `sys_id` searches
  never take this path.
  The blank read-back itself has not been observed live. A text field blanked
  by a field ACL is not covered: the rule is limited to references, whose
  display depends on another table's access.
- **A match in an unshown field** is appended to the row and marked
  `matched`, so no row appears without what it matched on. Relevance ranking
  comes from the searched fields (`matchRank`), never from the shown values.
- **Remembered columns** are verified exactly as remembered fields are: asked
  for by name in the bounded candidate read, absent or unverifiable on the same
  rules, and part of the cache key. A remembered search field must still be
  searchable; a column need only still be listable.

Value, body, content, credential and similar fields are never selected
automatically. The `sys_properties` preset explicitly excludes `value`.

Record Lens reads time out instead of leaving the panel busy indefinitely.
The broad optional dictionary read has a shorter timeout and may degrade to the
separately verified display and preset fields rather than block table selection.

Only a query-safe anchor reaches the encoded query. Every returned row is then
checked for the user's complete case-insensitive term in the retrieved summary
values. Invalid or unexpected metadata field names are rejected rather than
sent to ServiceNow.

The server returns at most 50 candidate rows and the panel shows at most 20
verified results. Only `sys_id`, the searched fields, the shown columns and the
filter fields are retrieved; full record contents are neither requested nor
stored. Exact `sys_id` lookup can
fall back to `sys_id` alone when dictionary metadata is unreadable.

Verified record results sort by match quality (exact value, prefix, word-start,
then contains) in the searched fields. Ties fall to the row's title, which is
its first non-empty shown column, and then to `sys_id`. The results status names
this order, including the first shown column, so it is not mistaken for an
instance-defined sort.

Result rows provide form opening plus Copy sys_id and Copy URL actions. A copy
is confirmed on the pressed button (✓ Copied or Copy failed, for two seconds)
as well as on the status line. The status line alone was reported as easy to
miss, because it sits above the results. The panel can open only the verified
result sys_ids as a normal platform list; it does not replay the broader server
prefilter or open a Workspace route.

The Table and Text or sys_id boxes carry the filter pickers' ✕. While a search
runs, the Table ✕ is inert and the Text ✕ stays live, as the text box does.
Clearing the table is `clearTableSelection` plus a cancelled
lookup. It shows the starred tables, or the opening prompt when there are
none. It never runs the empty-box lookup that hand deletion triggers, which
would ask for two characters.

Table metadata caches only in page memory. A newer search or a closed panel
invalidates older work so stale results cannot replace the current search.

### Starred tables

A user can star a table, and a starred table remembers its search fields,
filter fields and shown columns. These are **user data, not a cache**: there
is no expiry, and nothing writes them except starring, unstarring, or changing
a starred table's search fields, filter fields or columns.
Opening the panel and selecting a favourite write nothing, and there is no
automatic "recent tables" list — that would be the search history the panel
promises not to keep.

- **Storage.** One `chrome.storage.local` key per instance,
  `snhRecordLensFavorites:<origin>`, holding at most 20 tables. Never
  `storage.sync`, which would send customer table names to the browser vendor.
- **The worker owns every operation**, through `RECORD_LENS_FAVORITES` with an
  `op` of `list`, `star`, `unstar`, `fields`, `filterFields` or `columns`. A
  favourite remembers filter field *names*, never values: a value is a record
  identifier, and no key of the stored shape could carry one. `columns` are
  names too, at most six, kept in order. A favourite stored before filters or
  columns existed still reads, with empty lists, and a star that omits a list
  keeps what was stored. The Code Search cache lock
  serialises writes, not read-modify-write, and a star adds to what is stored,
  so a tab sending its finished list could overwrite another tab's star. Each
  operation is therefore applied to the stored value inside the worker's own
  lock, the cap is checked against what is stored, and every answer carries
  the resulting list so each open panel converges.
- **The instance comes from the sender**, as `OPEN_URL` derives it, never from
  the message; a message carrying any key its operation does not list is
  refused. Values are refused rather than coerced.
- **At most 100 instances.** Only a first star on a new instance can cross
  that; the instance changed longest ago is dropped and the panel says so
  without naming it, since another customer's hostname must not appear on
  screen.

In the table combobox, favourites are real `role="option"` rows on every
path that opens the menu on an empty box, ranked first and once among live
results. While a lookup runs, only favourites matching the text remain
options, so Enter can never take a stale one; the active option is kept by
name when results arrive. The star control is its own grid cell beside the
selected table, never inside the ellipsis-clipped summary, enabled only once
the table has resolved live.

A remembered field is only a name until its own row in the bounded candidate
read confirms it — never the optional 250-row read, which can degrade to an
empty list and is cached. With no row it is reported as gone and dropped at the
next save; if the candidate window came back full it is unverifiable, defaults
apply, and nothing is saved for that favourite until the panel is reopened, so
a passing failure is never persisted as a loss. The remembered list is part of
the metadata cache key, and a search passes the same list so it verifies
against the same read.

### Value filters

Up to three exact `field=value` conditions on reference and choice fields,
AND-ed, one per field. Impersonate's attribute filter is the model, but it is
deliberately **not shared**: Impersonate only ever filters `sys_user`, and two
of its shortcuts are wrong on a generic table. So the generic version lives in
`record_search.js`, Impersonate is unchanged, and the combobox builder is
copied into `record_search_ui.js` (`FEATURE-BLUEPRINT.md` §13.4).

- **Fields come from their own dictionary read**, `nameIN<chain>^active=true`
  with `choice`, `choice_table`, `choice_field` and `reference.name`, never
  from the optional 250-row read that degrades to an empty list. The nearest
  definition decides. A reference needs a named table; a choice needs a
  string or **integer** type (State, Priority) with a choice list, where
  `"none"` counts as none. Sensitive names and types are never offered. A full
  read says "more fields exist than were read"; a timeout is an error.
- **A reference's display column** follows the order verified on the PDI: the
  nearest `display_override` row in `sys_dictionary_override` (a flag with no
  paired value, so its `element` is the column), else the nearest
  `display=true` row, else `name` only when the hierarchy defines `name` —
  the platform's own fallback for `sys_user`, `sys_user_group` and `cmdb_ci`
  — else none, and the picker takes a pasted sys_id. Never `number` or any
  other guess. When an override disagrees with the walk, the walk's column is
  shown as a hint, because which one renders could not be observed. A wrong
  column costs labels only: the condition is `field=<sys_id>` either way.
  Impersonate's resolver checks only the table itself and then assumes `name`.
- **Choices come from the table being searched.** The source is decided by
  Translation Lens's resolution — a `choice_table` redirect, else the nearest
  table on the chain with any `sys_choice` row for the element — **before** a
  language is chosen, from one-row existence reads per chain table in any
  language. Deciding after a language filter would let a parent's translation
  outrank a child table's own list, and a single capped all-language read can
  be crowded out on an instance with many languages. Incident's `state` is
  inherited from Task but its choices are not; Impersonate reads the defining
  table, which would offer Task's states on an Incident list. Labels are then
  read from the source in the instance language (`glide.sys.language`),
  falling back to English when that has none.
- **Complete value lists are cached per panel** (`createFilterValueLoader`),
  so typing narrows them locally rather than re-reading on every pause; a
  capped list, a pasted sys_id and a table with no display column always go
  back to the instance.
- **Values that cannot be filtered correctly are never offered**: anything
  naming `javascript:`, a `^` or newline, empty or over 255 characters, the
  `NULL_OVERRIDE` sentinel, `null` in any case (the platform's keyword for
  "is empty"), and whitespace at either end (its round trip could not be
  observed). `=`, `,`, `<` and `!` round-trip exactly.
- **More than 300 values** turns a reference picker into a type-ahead that
  narrows on the server, never a truncated list presented as complete. The
  reference qualifier is ignored, and the picker says so.
- **The builder binds every filter to the discovered list** and asserts that
  filters precede the text chain, because `^OR` binds to what precedes it.
- **Every returned row is re-verified against every filter**, sys_id compared
  in lower case and a choice as the exact string. A filter field that reads
  back blank on every row is an access answer, not "no matches"; the same
  holds for a reference picker whose display column reads back blank.
- **Filter-only results keep the server's order**, `ORDERBYDESCsys_updated_on`
  when that field is verified in the bounded candidate read, else
  `ORDERBYsys_id`, and the status names the order used. The relevance sort
  needs a term, and applied without one it would alphabetise.

### Searching as the question changes

Record Lens searched only on Enter or Search until the owner asked for
Impersonate's behaviour. The rules are Impersonate's (see its picker rules
below), applied to a generic table:

- **What asks.** Picking or clearing a filter value, clearing a field that
  carried a value, removing a complete row, the text ✕, and choosing a table
  under text already typed all ask at once. Typing, search-field changes and
  shown-column changes wait for a **500 ms** pause. A column change asks again
  even with an answer on screen, since the new column's values were never read;
  the column order is part of the question, because it chooses the title.
  Picking a filter field opens its values instead, because a field alone is
  half a condition. Enter and Search always ask,
  changed or not; every other trigger is skipped when the question matches the
  one last asked. A question is the table, the trimmed term, the sorted fields,
  the shown columns in order, and the complete filter rows.
- **Withdrawing.** The term is judged by the engine's own `parseSearch`. A term
  too short to anchor says what is needed, neutrally, and withdraws the answer
  on screen. So does text with no field selected. Emptying the last criterion
  goes back to the table's ready state. A **table change** clears the results
  at once (`resetResults`). The owner reported that switching tables left the
  old table's records on screen. A starred table chosen under typed text is
  asked only after its remembered filter rows are restored. Asking earlier
  took the status line from the restore, so a filter field found gone was
  never announced, and the favourite stopped saving. A warning on the ready
  line, from the fields or the filters, is not searched past, so it stays on
  screen to be read.
- **One search at a time.** This is where Record Lens departs from
  Impersonate. Any table can be searched, a LIKE read on a large one can take
  seconds, and a superseded read still runs on the instance. A question asked
  while a read is out drops that read's answer and waits for it. Only the
  latest waiting question is asked. In-flight reads are counted, not tied to
  the winning sequence, so a superseded one still releases the controls.
- **Busy.** A search disables every control except the text box and its ✕, as
  in Impersonate. A focus orphaned by a disabled control is handed back after
  the last read, quietly, so neither a filter picker nor the table menu
  reopens. A control the search replaced or removed hands focus to the text
  box instead. That covers a result row, or a filter row a table change
  dropped. Focusing a detached node would leave focus on the page behind the
  panel.
- **A withdrawal during a read looks idle. That is a deliberate choice.**
  Suppose the text is cut too short while a read is out. The status shows what
  is needed, without a spinner, and the other controls unlock when that read
  returns. A spinner beside "Enter at least 3 characters" would read as if that
  text were being searched.
- **The search owns the status line over a save.** On a starred table, a
  filter change saves before it searches, so the save's note is not shown. A
  search-field change shows its "Saved…" note until the pause's search
  replaces it.

## Impersonate

`impersonate.js` (a DOM-free engine exporting `globalThis.SNImpersonate`) and
`impersonate_ui.js` (the panel) are injected on first use through
`INJECT_IMPERSONATE`, after `record_search.js`, whose anchor extraction,
ranking, session tracker and Table API transport the engine reuses rather than
copying. `record_search_ui.js` is deliberately **not** injected: a generic
table picker and read-only record actions do not belong in a flow that changes
the session.

**This is the only write in the extension**, together with Variable Prefill's
confirmed session switch, which reuses this block's Start and Stop (see
*Prefill while impersonating* below). Everything else is a GET on the
token-bearing-frame path. What this changes is the operator's ServiceNow
session on the instance — not a record, and not something a reload undoes.

**A pick searches, and so does a pause in the name field.** The four pickers
report *how* their value changed.
- A **pick** from the list, or a **clear**, is a finished question and runs
  the search at once. The ✕ button and deleting the text by hand are the same
  clear. Either one clears as a finished question when a choice was bound, or
  was until an edit unbound it. Text that never became a choice clears quietly
  and looks nothing up.
- An **edit** is the first keystroke that stops the text naming the chosen
  option. It is someone halfway through typing another value, so it only
  unbinds the old one. Searching there would fire on every correction, which
  is why the clear that follows must still withdraw the old answer.
- **Leaving** the picker ends the edit. A choice that typing unbound is cleared
  as the ✕ would, unfinished text and all. Text that never replaced a choice
  stays, with its list closed. It is judged once focus has settled, so the
  search it starts can give focus back to the control that took it. A window
  losing focus, or the panel locking the picker for a search, is not leaving.
- Choosing an attribute **field** is half a condition, so it opens that
  field's value list instead of searching. Clearing the field searches only if
  a whole condition went with it. That is either a value held now, or one that
  was asked and then dropped, without a search, by typing over or re-picking
  the field.
- Clearing the last criterion puts the panel back at its start state rather
  than leaving an answer to a question nobody is asking.

The name field searches once typing has paused for **500 ms**; Enter and
Search still ask at once and cancel the pending pause. It used to wait for
Enter, which stopped being obvious once every picker searched on a pick. The
term is judged by the engine's own `parseSearch` rule, passed in as
`canSearchTerm`, not by a copy of it. A pause on a term the engine would refuse
(fewer than three consecutive safe characters) sends nothing and says what is
needed, in the neutral status style rather than as a validation error. It also
withdraws the list on screen, because that list answered a longer term.
Emptying the field is the same finished question as clearing a picker. A pause
that changed nothing, such as a trailing space, asks nothing. The comparison is
the whole trimmed request, so a picker edited in the meantime still counts as a
change.

A search disables every control **except the name field**, which only a
session-changing request locks. Locking it would swallow the keystrokes that
follow a pause, and the next pause supersedes the read in flight anyway. A
disabled control loses focus, so focus is handed back to a picker afterwards
without reopening the list just used.

### The verified endpoint

```
POST /api/now/ui/impersonate/<user_name>
headers: Accept: application/json, Content-Type: application/json, X-UserToken: <g_ck>
no request body
→ 201 Created
{"result":{"user":"<original>","impersonatedUser":"<now>"}}
```

A configured customer instance answers the same request with **200** rather
than 201, so success is any 2xx (`res.ok`), never one status code.

It is keyed by **`user_name`**, not by a sys_id, and needs no body at all. The
username is `encodeURIComponent`-ed because ServiceNow user IDs are commonly
email-shaped. `result.user` names the **true original** even when impersonating
a second user while already impersonating, so the way home survives chaining;
when there was no original it is the **string** `"null"`, which is never stored
and never POSTed. There is no "unimpersonate" endpoint: Stop is the same
operation aimed at the original account.

### Four routes, and none of them is a proxy

| Route | Takes | Returns |
| --- | --- | --- |
| `SN_IMPERSONATE_STATE` | nothing | `{ ok, isImpersonating, currentUserName, displayName, hasStopTarget, inconclusive }` |
| `SN_IMPERSONATE_RECENT` | nothing | `{ ok, sysIds }` |
| `SN_IMPERSONATE_START` | `{ userName }` | `{ ok, status, code, message }` |
| `SN_IMPERSONATE_STOP` | nothing | `{ ok, status, code, message }` |

No URL, method, table, query or body crosses that boundary. The worker builds
the one fixed same-origin URL itself, and **Stop carries no target**: the
destination is resolved from the worker's own state, keyed per origin in
`chrome.storage.session`, so content code cannot direct a "stop" at an
arbitrary account. `result.user` is extracted and kept inside the worker; the
panel learns only a `hasStopTarget` boolean.

Username validation exists to catch **bugs**, not to sanitise — encoding is
what makes the URL safe. It is deliberately not a character allowlist:
`[A-Za-z0-9._-]+` would reject email-shaped and non-Latin user IDs, both of
which ServiceNow issues routinely, and the failure would surface first on a
customer instance with international users. Non-empty, at most 40 characters
(the verified `max_length`), no control characters, never `"null"`, and passed
through byte for byte — this platform distinguishes identifiers differing only
by a trailing space.

### Fresh frame, exactly once, never retried

A mutation must **not** reuse the cached token-frame resolution that is safe
for repeated reads, and must not go through `tokenFrameGet`, whose 401
re-resolution and stale-frame recovery would send a second request. The frame
is discovered fresh per confirmed action and exactly one is targeted, so a
click is structurally incapable of producing two POSTs.

**Once `executeScript` begins, anything other than a response is
`indeterminate`** — a throw, a timeout, a worker teardown, a navigation, a lost
result, a page-side fetch that threw. Never retry: not on another frame, not on
401, not after cache eviction. The one second request is Stop's dialog
fallback, which runs only after a definite 403 has left the session untouched
(see below). The user is told the impersonation may have
started and to check the ServiceNow user menu. Only a **definite** success
reloads the tab; an indeterminate one must not, because the reload would
destroy the one place the ambiguity is explained.

### The two frames disagree about identity

`NOW.user.isImpersonating` is a real boolean and is present in **both** the top
window and `gsft_main`. The current **username** (`g_user.userName`) and the
`user.impersonation` preference are `gsft_main`-only. So
`SN_IMPERSONATE_STATE` discovers concrete frames, probes them in the MAIN world
(never `allFrames`), and chooses with the pure
`selectImpersonationStateFrame(outcomes)` — the same idiom as
`selectTranslationFormFrame` and `selectLfAssistantFrame`, so the rule is
unit-testable. A frame that returned identity wins; the top window's boolean is
the fallback and names nobody. A frame that **carries identity and never
answered is `inconclusive`, not "no Stop target"** — reading that silence as an
absence would strand someone inside an impersonated session with no offered way
back.

**A Service Portal page has no frame that can answer.** Measured on `/sp` and
`/esc`: no `NOW.user`, no `g_user`, and `NOW.user_impersonating` is present but
`undefined` whether or not the session is impersonated. The page does name the
current user ID as `NOW.user_name`, which the reader takes as the identity. The
boolean and the way home come from `fetchImpersonationStateInPage`, which runs
only when the page cannot answer. It GETs a `.do` name that does not exist,
because every classic page's server-rendered header carries
`window.NOW.user.isImpersonating = <bool>;` and
`CustomEvent.fireTop('user.impersonation', '<original>')`, and a missing page is
the cheapest one that does: about 30 KB in about 190 ms, where a real form was
126–184 KB and up to 2.8 s. It returns those two parsed facts, never the page.
A login redirect, an error status or a missing marker leaves the state unknown,
never "no", so it cannot clear a stored way home. Before this, the portal read
came back unknown, unknown displayed as "not impersonating", and Stop vanished.

**A Workspace page answers half.** Measured on `/now/sow/home` (one frame, no
`gsft_main`): `NOW.user` holds `isImpersonating` and `userID` and nothing else,
and there is no `g_user`. So the page says *that* you are impersonating but
names neither who you are now nor the way home. The header fetch therefore also
runs when a frame reports `isImpersonating: true` and no frame supplied the
way home. It is asked for the way home **only**: the frame's boolean stands
even if the header, read a moment later, disagrees. The fetch's "no" clears
nothing in that case. Before this, Stop was never offered on a Workspace page
after a first impersonation. The endpoint's `user` is `"null"` then, so nothing
had been stored either, and the panel told the user to find the ServiceNow user
menu. The panel still names nobody there ("another user"), because the page
exposes no user ID. A live run on the PDI covered this path end to end: typed
search, Impersonate, and Stop, all from the Workspace page.

The way home has two sources and the **live platform state wins**: the
`user.impersonation` preference is fresher than anything we stored, because
another tool can re-impersonate between our write and our next read. Stored
state is cleared on a successful Stop and whenever a probe reports
`isImpersonating: false`, but **not** on an indeterminate Stop — we do not know
that it succeeded, and the next probe settles it.

**A Stop refused with 403 goes round through ServiceNow's classic dialog.**
Reported on a customer instance: while impersonating an external supplier
contact, Stop's POST came back 403, and the platform's own End Impersonation
failed there too. The PDI's external account does **not** reproduce the 403
(its Stop is accepted with 201), so the cause is that instance's configuration.
The stock `impersonate_dialog` UI page does not use the REST endpoint. It is
baseline and unmodified on both instances, with the same sys_id. While you
impersonate, its recent list always offers the account the session started
from **first**, valued with `gs.getImpersonatingUserName()`. Every other entry
is valued with a sys_id. Its processing script calls
`session.onlineUnimpersonate()` when that first value comes back.

So `stopThroughDialog` runs after a **definite 403 only**, and at most once
per Stop. That refusal changed nothing, so this is a second, different request,
not a retry of an ambiguous one. An indeterminate Stop never reaches it.
`unimpersonateThroughDialogInPage` reads the dialog and submits only if its
first entry is the worker's stored way home. The form goes back as rendered,
token included, with that entry chosen and the user search empty, which is what
choosing it and pressing OK sends. The destination must be the same origin's
`ui_page_process.do`, and the redirect is not followed. Nothing submitted
leaves the 403 standing. Once something was submitted, only the session header
decides: "not impersonating" is success, "still impersonating" is a definite
failure, and no answer is indeterminate. A live PDI run of this exact page
function ended an impersonation of the external account, confirmed by the
header and the portal's own `NOW.user_name`. The owner then confirmed the
whole path on the customer instance: a Stop refused with 403 ended the
impersonation in one click.

A refusal that still reaches the panel is worded as a Stop's, never as the
start's "You do not have permission to impersonate", which is wrong from
someone who just did. After any **definite** refusal, and whenever there is no
Stop at all, the panel also offers the dialog in a new tab through `OPEN_URL`
as the last resort. That button only opens it, and the user chooses their own
account there. An indeterminate Stop offers nothing, because the panel stays
locked until the outcome is known.

**snUtils' detection must not be copied as it is.** It regex-scrapes a
`<script>` tag and, on a miss, fires a **synchronous** XHR at a deliberate 404
and regexes the response. Our reader runs in the page, where a blocking call
freezes the tab. So the in-page reader reads the already-parsed DOM and never
calls out. The portal fallback reads the same kind of page, but as a separate,
async, timeout-bounded GET that runs only when the page itself cannot answer.

### Recent impersonations are the platform's list

While no question is being asked, the panel shows the people you recently
impersonated, as the platform's own Impersonate dialog does. GlideLens keeps no
copy. The list is read when the panel opens, from
`GET /api/now/ui/impersonate/recent`, which is backed by the
`recent.impersonations` user preference. That preference holds a comma-separated
list of user IDs. On a customer instance the endpoint returned
`{ result: [ { user_sys_id, user_name, user_display_value } ] }` (six rows, no
duplicates), and it omits `avatar` entirely when that is empty. GlideLens's own
Stop impersonates back to the original account. On the PDI test account, whose
list the harness's POSTs had filled, a Stop did **not** add the account to its
own list.

`SN_IMPERSONATE_RECENT` is a fixed GET that takes nothing. It returns only
validated, deduplicated sys_ids, at most ten. Names do not cross back, because
the list records whoever you impersonated, not whoever is still safe to
impersonate. `readRecentUsers` re-reads those ids through the search's own
`sys_user` read, so the query carries eligibility clauses and every row is
re-checked. An account deactivated or locked since then is counted in a note
and never named. The endpoint's order is kept, so the list reads as the
platform's own dialog does; the two were compared side by side on a customer
instance. That is **not** the preference's order. The preference is
newest-first, and ServiceNow rewrites it when an impersonation **ends**, not
when it starts. On the PDI it read `B,A` while the endpoint returned `A,B`.
While you are impersonating, the endpoint still returns the **original**
account's list (measured on a Workspace page), so the list stays correct then.

A recent row is built by the same function as a result row, and has the same
confirmation. `onImpersonate` accepts a row from either list, the current
search's results or the verified recent list. Both are cleared with the panel.
The list lands only on the start state. If it arrives after a search began, or
while a confirmation is open, it is held until the panel returns to the start.
A list that cannot be read is simply not shown.

### Why the searching is shaped the way it is

`sys_user_has_role` is the **effective** membership table — direct grants, role
containment and group-derived grants alike. `sys_user.roles` is direct-only,
incomplete even at that, and substring-prone (`rolesLIKEitil` hits
`itil_admin`), so it is never read. `accumulated_roles` is unusable in two
different ways: querying it 403s the whole request, and requesting it as a
field is **silently omitted** — a third behaviour beyond the known
blank-versus-missing rule. `sys_user_role` has no `active` field, so no
active-role filter may be invented.

Eligibility is a **safety rule, not a filter**: ServiceNow documents that
impersonating an inactive or locked account can terminate the operator's own
session, so there is no "include unavailable users" toggle and an ineligible
account must never look selectable. `user_nameISNOTEMPTY` is doubly required
now that the endpoint is keyed by that field.

The clause list is `active=true^locked_out=false^user_nameISNOTEMPTY^web_service_access_only=false^ORweb_service_access_onlyISEMPTY`,
and that last term is not pedantry. **`web_service_access_only=false` alone is
wrong in the direction that hides almost everybody.** Measured on the PDI: 642
active users, but only 83 match `=false` — on more than 500 of them the field
is **empty**, not false, and `=false` does not match empty. Neither does
`!=true`, which returns the same 83. With the naive clause, a search for
`abel.tuter` — the canonical demo user — returned nothing at all, and a role
search reported 14 holders where there were 29.

**A read cannot reveal this.** `sysparm_display_value=all` renders the empty
field as the string `"false"`, so the row looks exactly like one that would
match; only a query tells the two apart. That is the blank-versus-omitted trap
in a third form, alongside the two `accumulated_roles` shows. `active` and
`locked_out` are *not* affected — neither is ever empty on this instance — so
the OR group is needed for this one field only.

Because `^OR` binds to the condition immediately before it, that OR group must
be the **last** thing in the query: anything appended after it falls inside the
OR and stops being required. So every builder emits
`<selector> ^ <attribute> ^ <eligibility>` in that order, and
`eligibilityClauses` throws if the OR-group clause is ever not last.

A typed identity term is anchored on its longest safe run, as Record Lens
does — except that an **email-shaped term anchors on its local part**. The
longest run of `t.okonkwo@example.com` is the domain, which every colleague
shares, so the unordered 50-row window would fill with other people and the
complete-term check would then find nobody; user IDs are routinely
email-shaped, so this is the ordinary case. Only the anchor moves: rows are
still verified against the complete term.

Four query orders, and one rule behind them: **every condition narrows before
the one cap.** **group-first** whenever a group is chosen, **role-first** for a
role without a group, **user-first** for text alone, and **attribute-first**
for an attribute alone. An exact `sys_id` is one row that nothing can crowd
out, so it is always user-first. A membership read carries the text, the
attribute and eligibility as dot-walks through `user`
(`<selector> ^ <text> ^ <attribute> ^ <eligibility>`), so its window is spent
only on rows that can appear. The following `sys_user` read by id applies
eligibility and the attribute again, and every row is checked for the complete
term, because a misspelt dot-walk is silently ignored rather than refused.

Text used to win whenever it was present: a 50-row unordered text read,
followed by asking which of those held the role or sat in the group. **That
lost people.** Measured on a customer instance, one common surname matched
237 eligible users. The one member of the chosen group was not among the 50 read, so a
group whose own member list showed him answered "nobody". With the text
dot-walked onto the member read, it returned exactly him, which matches the
ground truth checked against all 237. For `itil` it returned exactly the 26
holders a full intersection finds. A nonsense term returned zero rows, so the
dot-walked text is applied, not ignored, and after `group=` or
`role=…^state=active` every row stayed inside that group or role. The same
check verified eligibility dot-walks on `sys_user_has_role` for three surnames:
26 of 41, 31 of 67 and 5 of 7 holders were eligible, each set identical to a
direct `sys_user` read.

The attribute is an exact condition, never a `LIKE`, so the three-character
minimum never applies to it. It enters the first read of every order, never as
a post-filter after a cap, which would quietly shrink a capped page.

A capped membership read means **opposite things** depending on whether it is
an intersection or the population, and the rules must not be reconciled into
one:

- **an intersection** (a group's members asked about a role, or an exact
  `sys_id` asked about a group or a role): the cap corrupts the *filter*. A
  candidate cut off by it is indistinguishable from one that genuinely lacks
  the membership, so that filter is reported **`unavailable`**, never as
  no-match.
- **a population read** (role-first, group-first): the cap merely truncates
  the *list*. Every row returned is a genuine holder or member, so partial
  results are honest — shown with a narrowing message and **no claimed
  total**.

An intersection asks about known candidates, so its bound is
`max(100, 2 × candidates)`. That leaves room for a group's 100 members to hold a
role twice over (a direct and an inherited row) without the filter going
unavailable.

Completeness and the displayed number come from different places. The `cap + 1`
probe answers only *"did I see every membership row?"*; the number shown is the
count of **deduplicated, eligibility- and attribute-filtered user rows**, never
a membership row count, because duplicate rows collapse and the `sys_user` read
then removes ineligible accounts. Role-only reads every collected id up to the
membership cap of **100**, not the 50-row text-candidate window — applying the
text window there would silently halve the population before counting. Duplicate
membership rows are normal (`itil`: 70 rows, 66 users); a **direct** row wins
over an inherited one. `granted_by` is empty on the PDI and one unreadable
value on every customer row, and `included_in_role` is empty, so a badge may
say *direct* or *inherited* but must **never** claim "via group X".

Every order shows at most 20 rows and words the result the same way, whatever
window it read. A known total that fits reads `7 eligible users`. A known total
that does not fit reads `Showing 20 of 37 eligible users. Narrow the search to
see the rest`. A capped read claims no total:
`Showing 20 eligible users. More may exist — narrow the search`. The read window
is never named. Naming it once put "the first 100" beside a list of 20, which
read as two different limits. An empty capped read is "No eligible users among
those read", never "No eligible users matched". A text search can fill its
window with anchor matches that all fail the complete term, so an empty page is
not evidence that nobody matches.

### Groups

`sys_user_grmember` is `user` and `group` and nothing else — no state, no
inherited flag — and it is **direct** membership, which is what the platform's
own Group Members list shows. Rows are not members: one customer group had 230
rows with an **empty** `user`, and duplicate (user, group) rows occur, so rows
are validated and deduplicated before anything is counted. Group membership
carries no badge; every row that survives is a member by construction.

A group outranks a role when both are chosen without text. It is the narrower
population — a median of 3 members across 12,359 groups on a customer
instance — and, unlike the role table, its read can carry **eligibility and
the attribute as dot-walks** through `user`
(`group=<id>^user.active=true^…^user.web_service_access_only=false^ORuser.web_service_access_onlyISEMPTY`,
both halves of the OR group walked, the group still last). That matters
because only 40–60% of a measured group's members were eligible: without the
dot-walk, half of a 100-row cap would be spent on people who can never appear.
The dot-walked set was verified identical to a direct `sys_user` eligibility
read on the PDI and on four customer groups of ~380 members each.

**The dot-walk is never trusted alone.** A misspelt dot-walked field is not an
error: the condition is **silently ignored** and the whole group comes back
unfiltered. So the `sys_user` read that follows applies eligibility and the
attribute again, and the client-side eligibility check runs after that. The
largest group measured had 41,580 members, so the group-first cap is routine
rather than exceptional, and is worded as the role-only cap is.

The picker searches **names only** and turns **each typed word into its own
AND-ed `LIKE`** — up to four, longest first, ignoring single characters —
where the role picker uses one anchor. The difference is
measured: on 14,549 groups the single longest word matched hundreds or
thousands — `Service` 713, `Approval` 4,279 — against 96 and 168 with every
word of the phrase, and a description match would crowd the named group out
of the 50-row window entirely. Rows are then verified per word rather than
against the complete term, so `Acme-EU-Service Desk` is found from
`Acme EU Service Desk`. There is **no `active` filter**: 2 of the measured
groups had `active` empty, which `active=true` hides — the
`web_service_access_only` trap again. Inactive groups are offered, labelled,
and ranked after active groups of the same match quality, because their
members are still members.

### The attribute filter is discovered, never named

The stock `sys_user.country` is a three-character code with a real choice list,
but a real instance is free to relabel it and keep the field a person calls
"Country" in a custom column pointing at `core_country` — a **Reference**, not
a choice-backed String. So the field list is read from the live `sys_user`
dictionary, labelled by its live `column_label`, and the value list dispatches
on type: `sys_choice` for a choice-backed string, the referenced table for a
reference. Nothing is named in code, and an empty or unreadable list disables
the control rather than falling back to a hardcoded list that would confidently
offer the wrong field.

`sys_choice` carries three defects that all have to be filtered: 1,387 rows
across six languages, 222 of the 232 English rows inactive, and one active row
whose label is a raw `javascript:gs.getMessage(...)` expression with the value
`NULL_OVERRIDE`. The read is language-scoped and active-only, and every row
passes the same `javascript:`-scheme refusal this codebase already applies to a
list link — the platform evaluates such a value instead of matching it, and
encoding the URL does not stop it.

### Panel

Record Lens's visual language, modal overlay and keyboard model, with one
difference: the panel has **no `innerHTML` at all**, not even for its static
shell. The values on screen are real people's names, titles and email
addresses read from an instance we do not control, so leaving no markup path is
one fewer thing a test has to prove is static.

**One line per person under a column header**, as in Record Lens: Name, User
ID, Email and Title when anyone has one, then each extra field the engine sent
(merged across rows in the engine's order, five values at most), the role
column on a role search only, then Impersonate. The header is `aria-hidden`;
each value is a `dl.facts` pair with a visually hidden `dt`, an empty cell is a
dash read as "empty", and the body's `data-values`, `data-role` and
`data-width` drive the shared grid template and the container queries that
stack a row into a fact list (empty facts left out) when the panel is too
narrow. The engine says a role filter was applied, not which role, so the role
column is headed "Selected role" unless the result names it. Recent
impersonations use the same header and rows.

**The name opens the user record** in a new tab and never changes the
session; there is no separate "Open user". **Impersonate** is outlined until
its row is hovered or focused, so one row at a time carries the pink.

**A row click never impersonates.** Only the labelled button enters a
confirmation, which repeats the identity in full, says the instance session
will change, and disables while in flight so a second click, Enter, rerender or
late callback cannot send a second request. Both of a row's buttons — the name
and Impersonate — are disabled while a request is out.

The confirmation also lists the person's roles, read by `readUserRoles` after
it opens. **Start** never waits for them: the roles help you choose a test
identity, and the safety checks do not depend on them. The read uses the
effective table a role search reads, with `user=<id>^state=active`,
deduplicated, and a direct row wins. The bound is 1,000 rows, with the
`cap + 1` probe saying when the list is incomplete.

Nearly every role in that table is inherited, because roles are normally
granted through groups, so a direct-versus-inherited split hid the roles that
matter behind a count. The confirmation shows the roles someone **assigned**
instead: every direct grant, contained or not, and each inherited role that no
other role the person *holds* contains. Containment comes from
`sys_user_role_contains` (`role` is the parent, `contains` the role it brings),
read with `roleIN<held ids>` 100 ids at a time — about 400 in one GET answered
414 — and a 1,000-row bound per read. Only when the person holds an inherited
role, since nothing else can be set aside. On a customer instance, ordinary
accounts held 59–133 effective roles and 10–14 assigned, 2–3 of them direct;
an admin held 328 and 22. The panel lists the assigned roles in full, names the
direct ones and says the rest came "through groups", and puts the roles that
come with them behind a `<details>` disclosure. "Through groups" is measured:
57 of 58 top-level inherited roles were granted by the person's own groups.
**No group is ever named** — `granted_by` is empty on the PDI and one
unreadable value on every customer row, and `included_in_role` is empty. A
containment cycle that nothing assigned reaches is assigned too, one role at a
time, so every role behind the disclosure really does come with a listed one.

"Assigned" is claimed only from a complete picture. A capped role read, or a
containment read that fails, reaches its bound or returns a blank column —
an ACL, not an absent edge — falls back to the direct-versus-inherited split
with a note, because one lost edge would promote a bundled role to assigned. A
name that comes back blank or as a bare sys_id is counted, never printed, and
still takes part in containment. Each read carries a per-confirmation
sequence, so a late answer for one person cannot land on another person's
confirmation. Escape layers: an open menu, then
the confirmation, then the panel — and it is inert while a request is out,
since closing would hide the only place the outcome is reported. The header
and footer close buttons obey the same lock. Cancelling a confirmation redraws
the list it came from, which detaches the button that opened it, so focus goes
to that button's replacement in the same row. **Stop** waits for a running
search like every other control, and supersedes any read still out, because
its outcome is reported only in the status line that a late search would
repaint. Entering a
confirmation supersedes reads already in flight, so one cannot land and repaint
over it. Changing the attribute **field** discards the selected **value**: a
value from the previous field would otherwise reach a query as a valid-looking
condition on the wrong column.

## Translation Lens

Translation Lens is a read-only coverage report. `translation_lens.js` (a
DOM-free engine exporting `globalThis.SNTranslationLens`) and
`translation_lens_ui.js` (the panel) are injected on first use through
`INJECT_TRANSLATION_LENS` and are not in `manifest.json`. The palette command
keeps the retired translation icons' favourite key, `toggle-translations`,
so a pinned command survived the replacement.

Context resolution runs in the top frame only, in a fixed order. A Workspace
record route is refused before any probe; on such a route the command shows
a palette notice with a link to the record's classic form, built only from a
validated table name and a 32-hex sys_id from the route. Nothing opens until
the link is clicked, and the click goes through the same-origin `OPEN_URL`
route. The classic form
renders its own view, so the audited field set is the classic form's; labels
and choices are per field and table, so every field both views share gets the
same answer. Otherwise `GET_FORM_TRANSLATION_CONTEXT` probes every concrete
frame in the MAIN world and accepts only a frame whose `sys_target` and
`sys_uniqueValue` markers agree with `g_form`; a new record is a distinct
`isNewRecord` state, never a coerced sys_id, and drops the per-record
aspects. A catalog item id from the URL or page is trusted only after its
`sc_cat_item` row is read and its class confirmed by walking `super_class`.
With both answers in hand: a corroborated item without a classic form is
Catalog mode (Service Portal catalog item); a classic form whose hierarchy
contains `sc_cat_item` is Catalog mode with the form's own fields in a
collapsed "Form fields" section; any other classic form is Form mode. A
fingerprint (surface, table, sys_id, frame) is captured with the first probe
and re-checked before results are committed; a changed page discards the run.
A classic form that carries a variable editor (a request item, a catalog
task, a case raised through a record producer) is still Form mode, and its
catalog variables are not checked there: the editor keeps a hidden
`variable_map` whose `<item id>` children are the question ids (its controls are
`ni.QS<id>`, not `IO:`), one bounded read resolves the owning item, and the
panel shows a
prominent notice saying how many variables were not checked with a link to
the item or producer definition form, where the catalog run does check them.

Store routing follows the dictionary type, which is the fact the old icons got
wrong. Labels live in `sys_documentation` on the defining table, resolved by
walking `super_class`. Choices live in `sys_choice`. `translated_field`
values live in `sys_translated`, keyed by the source string and not by
record; `translated_text` and `translated_html` values live in
`sys_translated_text`, keyed by document. A field of any other type gets no
value row at all, and an empty Field Values section carries a note saying so
rather than a list of Not applicable rows. Catalog question text, choices and
set titles are string-keyed in `sys_translated` under their defining table.
`getMessage` keys are scanned from the surface's client scripts and UI
policies and checked in `sys_ui_message`. For every string-keyed text, a row
found in the record-keyed store instead is reported as stranded, never
counted.

A string key is matched the way the store's own lookup matches it, as far as
that was measured, and no further. Both `sys_translated` and `sys_ui_message`
resolve a key regardless of capitalisation. `sys_translated` also folds 68
accented letters onto their base letter, `ß` onto a single `s`, the dotless `ı`
onto `i`, and a trailing space. That was measured on two instances by
re-querying real rows with variants of their own key, and it is held as an
explicit table in `MEASURED_KEY_FOLDS` rather than a Unicode rule. The read
already returns these rows, because the query is subject to the same
collation, so a covering row keyed differently is counted and marked
"different capitalisation" or "different accents or spacing". A row that
matches only under a wider suspect key is never counted. That covers an
accented Latin, Greek or Cyrillic letter outside the measured table, a tab,
and on `sys_ui_message` anything beyond capitalisation. A language with only
such a row is Unverified with the reason `unproven key match`, which gives
neither a count nor a create link, and the row is named. The direction is
the opposite of Translation Assistant's. There a missed equivalence is a lock
bypass, so it folds wide. Here a false one manufactures coverage nobody
revisits, so only a measured fold counts. Letters measured distinct, such as
`ø`, `ł`, `æ`, a decomposed accent, a leading or doubled space and a
non-breaking space, are outside both keys.

The **Hardcoded text** group is the complement of that scan, over the same
script bodies and so at no extra read: the message scan asks whether a
requested key is translated, this one asks whether a translation was ever
requested. A finding is not a coverage row and carries no per-language
states — hardcoded text has no store row, so there is no language in which it
is Missing and none in which it could be created — and the section is
excluded from the headline denominator by name in both `summarizeResult` and
the panel, not by happening to hold no rows. Three shapes are reported: a
string literal in an argument that carries user-visible text, a literal
reached by following one local assignment when the whole argument is a bare
identifier, and a literal under a text-shaped property name (`label`,
`title`, `helpText` and the like, matched as a whole word or a camelCase tail
so `context` and `headers` are not text, and read whether the key is bare or
quoted). The third exists because a hand-rolled translation table reaches its
call site through dynamic hops no text scan can follow, while the object
literal holding the words sits in the same script.

The filters are what keep it honest, and each answers a measured false
positive. Argument indexes are exact rather than at-or-after, since
`showFieldMsg`'s third argument is the message type. Only literals at the
argument's own bracket depth count, so a nested call's arguments stay that
call's business and a field name read by `getLabelOf` is not reported as
English. A literal with no two letters is concatenation glue rather than
text, measured in any script and not only in Latin, because an instance whose
base language is not English hardcodes its own language and that is the same
defect. Text arriving from a server response is deliberately not attributed
to the script, which holds no text to fix. The `getMessage` exclusion is
deliberately broader than `extractMessageKeys`' own pattern and accepts any
receiver: extraction must be strict because a key it invents gets queried,
while exclusion must be generous because every call it fails to recognise
becomes a false claim that text was never translated.

All of it is a text scan over a masked copy of the source — comments, regex
literals and string bodies blanked, offsets preserved — never an evaluation,
so a traced finding names the identifier it followed. Regex literals are
lexed rather than ignored because one ordinary regex silently deletes every
later finding in its script: `/\/*$/` opens a block comment that masks the
rest of the file, and a regex holding a backtick opens a template literal
that swallows it. Line numbers come from a binary search over a newline index
built once per script, and literals are indexed by offset, because the
obvious per-finding walk turns a large hand-rolled table — the very shape
this scan is built for — into a frozen tab.

Cost is a correctness concern here, not a nicety, because the engine is
injected into the page and not into the worker: every millisecond the scan
spends is a millisecond that tab is frozen. So the scan is `async` and
sliced — it hands the thread back every few milliseconds — and it stops at a
budget, reporting how many scripts it did not reach rather than letting
silence read as a clean surface. Its patterns are written so that no two
unbounded quantifiers sit next to each other. That is not hypothetical: the
receiver and its dot were once `\s*\.?\s*`, comments are masked to spaces,
and a real 2 KB script that had been commented out took **44 seconds** on one
regex because the engine tried every way to split the run of spaces.
Commenting a script out is ordinary, so that shape has a regression test with
a time assertion and a second test that pins the pattern rule at the source.
The panel draws the list a page at a time with the whole list in hand, so a
long report costs nodes only as a reader asks for them, and "show all" is
remembered as a decision rather than as a count.

A finding whose call names its field plainly is attached to that field's own
row as `evidence.scriptOverrides`, by `attachScriptOverrides` at the end of
`summarizeResult`. This exists for the one case the score cannot see: a field
translated correctly in every language which a script overwrites with a fixed
string at runtime, so the row reads 100% and the form is still English. It is
evidence and never a state — whether the line runs depends on a condition
nothing here evaluates — so it moves no count, and the headline instead
refuses to settle: while findings exist the score renders flagged rather than
plain, with the count beside it and the reason in its `aria-label`. That
count is a `chip-alert`, not one of the `chip-warn` advisories, and it is
appended directly after the score rather than with them. The distinction is
the point rather than decoration: the advisories qualify a row or two, this
one says the number itself is not the whole truth about the surface, and in
the amber family at the end of the same row it read as the smallest of the
four. It is a button, so the claim leads somewhere — it expands the
**Hardcoded text** group and moves focus to its head. Three
rules keep the attachment honest. A finding only lands on the half it came
from, because a catalog variable and an `sc_cat_item` column routinely share
a name and the script's table is what tells them apart. A message row is
never a target, because its element is a `getMessage` key and a key spelled
like a field is still a key. And only `setLabelOf` and `addOption` claim to
replace what a row measures; `showFieldMsg`, `setValue` and `addDecoration`
put their own text on a field without touching what is stored, and are worded
that way. A literal that is also a
`getMessage` key in the same script is flagged. The copied report carries
counts and this file's own fixed API names; the source text, the property
name, the record name and the sys_id stay on screen. The reverse check is not made for `translated_text` and
`translated_html`: their values are long text that is rarely expressible as
a query key.

Every element, aspect and language cell has one state. Direct and Same as
source count as covered; Fallback is shown beside the count but not in it;
Missing, Blank and Partial are gaps; Conflict is flagged; Unverified,
Unavailable and Not applicable are excluded from the denominator and named.
Blank is decidable only where the content column is read
(`sys_documentation`, `sys_choice`, `sys_translated`); `sys_translated_text`
and `sys_ui_message` are queried with their content non-empty, so a blank
row there reads as Missing. A key the query language cannot express, a
choice value or dependent value included, is Unverified rather than a
counted gap.
Absent data is never coverage: a denied, timed-out or truncated read stays
Unavailable and never becomes Missing. Messages keep their own denominator and
never move the main score. The language picker is a per-session display
filter, not stored anywhere: it rescopes the section scores while the
all-language score stays drawn beside them, so narrowing a selection cannot
hide a gap.

Reads go through `SN_TRANSLATION_GET`, which delegates to the single
token-bearing-frame path Record Lens uses rather than `SN_TABLE_GET` into
every frame. Identifiers are validated before any query; a value containing
`^`, a newline or more than 255 characters is refused and its row is
Unverified. So is any value naming `javascript:`: the platform evaluates a
value that begins `javascript:` as a script instead of matching it, through
the Table API and a list URL alike, and URL encoding does not prevent that.
Capitalised, mid-text and spaced forms were not seen to run and are refused
anyway, as policy, since a refusal costs only an Unverified row. Encoded
queries are chunked under 6000 characters; the content
columns of `sys_translated_text` and `sys_ui_message` are never requested.
Each read has a 30 s ceiling and the panel 60 s; past that the remaining
sections are Unavailable. The panel mounts before the first read and fills
section by section; a result whose fingerprint no longer matches the open
panel is discarded rather than rendered, and a page that stops being the
record the run started on discards what was drawn and cancels the rest.
Every link is same-origin through `OPEN_URL`; a Missing chip opens a
prefilled new record, a Blank chip opens the existing rows for that language
so no duplicate is created; nothing is written.
The copied report carries states and keys but no translated text, record
value, sys_id, hostname or URL. An Unverified language is listed with its
reason when that reason is one of the engine's own codes, and a message scan
reports how many keys it could not check, never the keys. The Messages footer
button is withheld when the scan refused or capped a key, since a list of the
rest would answer a narrower question than the panel asked.

The translation icons and the field-name badges are both gone from
`content.js`, along with the Workspace field walker and the toggle
persistence observer they needed; snUtils covers field names. One line of
orphan cleanup at content-script init removes icon elements left in tabs that
were open across the update; delete it in the release after the one that
removed the icons. Do not relist either feature without an explicit request.

## Translation Assistant

Translation Assistant hands a catalog item's untranslated text to the user's
own AI tool and fills the reply back into ServiceNow's Localization Framework
comparison page. `translation_assistant.js` (a DOM-free engine exporting
`globalThis.SNTranslationAssistant`) and `translation_assistant_ui.js` (the
panel) are injected on first use through `INJECT_TRANSLATION_ASSISTANT` and
are not in `manifest.json`; the worker loads the same engine for the write.
The command is listed when the decoded tab URL names the
`sn_lf_comparison_ui` page, which is a claim; whether the page is really
there and really in ad-hoc mode is settled by a MAIN-world probe when the
command runs, because the page usually lives inside `gsft_main` and the
palette's frame only sees it as a `nav_to` parameter.

**Read.** `GET_LF_ASSISTANT_CONTEXT` probes every concrete frame and accepts
the one whose page-owned Angular scope reports the comparison UI in ad-hoc
mode, reading three editability states rather than inferring them:
read-only mode, a translation request in progress, and the lock on each
field. The context is a flattened copy of the page's own content array,
which the engine turns into a draft. A row's identity is its
`additionalParameters` (type, table, sysId, name); the platform's element id
is `groupName: label` with an ordinal suffix on collision, so it moves when
variables are renamed and is only ever an address. A row's *destination* is
not its identity: `translated_field` values are stored in `sys_translated`
keyed by source string, so two records sharing one source text share one
stored translation, and destination groups are the unit of every decision —
all or nothing. Exclusions are named, never silent: a script message that
looks like a key, a message key too long to store, a field with no record id,
an unsupported type, an empty source (for rich text, markup with no words),
rich text whose markup is left to a person, a locked field, rich text whose
editor is not ready, a text shared with a locked field, and an uncertain
destination. Locked means only that a translation exists, and the panel never
repeats the platform's "verified".
The draft is held in `storage.session`, capped at five, before it is offered,
because the MV3 worker can be torn down between the download and the reply.
Language names are read from `sys_language` through a query built only from
id-shaped codes, and used only when the rows give exactly one; otherwise the
codes stay.

**Script messages** are the `getMessage` keys the page scans from the item's
client scripts, UI policies and producer script. The platform's save routes
any field whose `additionalParameters` has no `type` property to
`sys_ui_message`, written on the key and language alone — the key is
`additionalParameters.key` when the page set one, which it does only when the
source language gives the key different text, and the source text
otherwise. A message has no record, so its identity is its exact key plus
which appearance of that key it is on the page; every appearance of a key is
one destination, and it is always instance-wide. The destination folds
capitalisation, which is measured on that column; a key differing only by an
accent or a trailing space, which fold on `sys_translated` but are unmeasured
here, is refused together with its twin rather than merged. When the source
language has no row for a key, the page offers the key itself as the text,
so a source with no spaces and a dot or underscore between two letters or
digits is excluded as looking like a key rather than sent to a model; that
is a shape test, and the panel says "looks like". Only a parameters object
without its own `type` is a message: the platform would also save a field
with no parameters object at all as one, but no page builds that shape, so
it is refused with the fields that have no record id. `sys_ui_message.key`
holds 255 and `message` 8000, read from the configured instance's
dictionary. The save updates the first row matching key and language
whatever its application scope, so a key stored twice in one language is a
limitation this feature does not yet detect.

**Export.** One JSON file carrying its own instruction block, a schema
version, an export id, the language pair as codes, and one row per
destination group with the source text and the placeholders it holds. The
copy route emits the identical string. The panel says plainly that the file
holds the item's text and leaves the browser when uploaded; GlideLens itself
never contacts an AI service. Both steps are one view, in this order: the
tally, the export controls, the reply box, then the notes. Every list in the
panel is closed until asked for and bounded when open — a real item put 157
rows in the instance-wide list alone, and a note placed between the two steps
is a note the user scrolls past to reach the second one.

**Fill.** There is no preview step: the comparison page is the preview,
since nothing is saved until Publish and a reload discards every fill. The
panel sends the reply text with the user's choices to `APPLY_LF_ASSISTANT`,
and the worker does everything under a per-tab lock: parse the reply
(through fences and prose, refused past 5 MB or 2000 rows), find the draft
by export id, read the page again, refuse unless it is editable, re-evaluate
every row against the live page, and merge. A row is filled only when its
source text still hashes the same, its field is unlocked, its translation
fits the destination column (255 for `translated_field`, 8000 for a script
message), every member of its destination group is in the draft, and the
field still holds what the draft saw — or the user chose Overwrite against
the exact values shown. A placeholder mismatch waits for Fill anyway; a
blank, or a reply of only white space, never clears or fills an existing
translation. When a field that was not in the draft has joined a group, the
row is refused, and named for the lock if any member of the group is locked.
The merge writes `translatedValue` and no other key, because the platform's
deserialiser moves unknown keys into `additionalParameters` and posts them
on Publish. The write is one
`executeScript` into the frame this fill's own read selected, running
`writeLfAssistantContent` in the MAIN world: it re-checks the page states,
refuses unless it is on the document the read came from (the reader records
`performance.timeOrigin`, which a reload changes, plus the artifact and
language pair it saw, so a replacement page holding identical content — the
item reopened for another language — is refused rather than filled),
compares the live model with the base the merge was built from as content
(Chrome returns injection values with keys sorted, and Angular leaves
`$$hashKey` on the model, so a text compare refused an untouched page),
fires the page's own `updateDocumentContent` event only if they match, then
reads each filled field back by position and record identity — for a script
message, which has no record, by position and the key it is stored under.
What comes back is a count of fields that hold their value, the rows and
fields that did not, or "unconfirmed" when the read-back itself failed after
the event fired — never a count of what was attempted. The lock is released
when the injection settles, on navigation, or on tab close; a fill still
awaiting a read when a navigation releases the lock refuses rather than
injecting into the new page. A fill that does not settle in 10 s is reported as
indeterminate and keeps its lock. The panel reports what was not filled and
why, and keeps a per-run history of every field its fills wrote — by record
identity, grouped by destination for display, with the old text and whether
the page confirmed the write — through later clicks and refusals, since
clearing a box would publish a deletion. An unconfirmed write is shown as
attempted, never as a replacement that happened.

**Rich text** (`translated_html`, drawn by the page as a TinyMCE editor: an
item's description and a variable's rich text or instructions) is never
written through `updateDocumentContent`. The page copies model text into an
editor only when that editor starts, and the event reuses every row — the
page's rows are `ng-repeat` lists tracked by `$$hashKey`, which the merged
array keeps — so a model write leaves the visible editor on the old text
while Publish sends the new. The writer calls `editor.setContent` instead,
after the event: the page's own `SetContent` handler moves the model and the
hidden textarea to `editor.getContent()`, so the editor, the textarea and
what Publish sends agree (measured on the configured instance with TinyMCE
6.8.4, including that a write after the event lands in the model object the
event installed). An editor is found by reference — the one whose textarea's
row scope holds that very field object — never by its ordinal DOM id; the
reader reports each rich field's editor as ready only when exactly one is
bound, started and editable, and the writer re-finds it after the event and
requires a field object the event replaced, the same editor, an unlocked
field, and an editor showing exactly what the model holds (the page syncs on
key-up, toolbar commands and `setContent`, so a difference is an edit it has
not recorded). The replacement check is what keeps the two halves from
diverging: finding the planned-against object still in place means the page
has not run its digest, so a write would land in an object about to be thrown
away and then be swapped out behind an editor still showing the translation.
It applies only when the event fired. A fill with no plain rows fires nothing,
replaces no object and demands no replacement, which is also the way out of a
refusal: a mixed fill stopped by this check reports those fields as not ready,
and filling again finds the plain rows already unchanged, so the second fill
is rich-only and writes straight into the object each editor is bound to.
After writing, the words must match what was written, the editor's
serialisation must fit 65000 characters, and the model, the textarea and the
editor must agree; otherwise the writer puts back what the editor showed,
which re-sets exactly, and reports which of those three failed — each asks
something different of the user — or reports the field as uncertain, with a
reload advised, if the put-back cannot be confirmed.

A reply is untrusted HTML, and `setContent` parses it in a same-origin frame.
So the draft names rich rows `format: "html"` and tells the model to change
only the words between tags, and the fill never writes a reply's markup: one
strict scanner cuts source and reply into tags and text, the reply's tags
must match the source's one for one (name, then attribute names and values
in order, quoting and case aside), and what is written is the source's own
tag bytes with the reply's text between them. Text holds no `<`, and HTML
opens a tag only at `<`, so a model cannot add or change an element, an
attribute or a link. The scanner refuses what it does not fully read —
comments, declarations, a stray `<`, attributes not parted by white space, a
quoted value holding `<` or `>` — so it and a browser agree on every tag
boundary; a reply that fails is blocked with no override, naming the first
tag that differs. A source holding a script, style, form, embedded frame,
event handler or non-web URL is left to a person. The panel shows rich values
as words through that same scanner rather than a pattern over angle brackets,
which would read a `>` inside a quoted value as the end of a tag and put the
rest of it on screen dressed as words; a source the scanner refuses is shown
as written instead. TinyMCE rewrites markup (`<b>` to `<strong>`, a non-breaking space
raw, line breaks between blocks), so rich text is compared by its words: a
reply that reads the same as the page is unchanged, and one with tags but no
words is blank, because `<p></p>` would publish as an empty-looking
translation rather than a deletion. The drafted baseline and the live value
are both the editor's serialisation, so "changed since the draft" stays an
exact compare. A field whose kind changed between plain and rich since the
draft is refused.

## Catalog and Service Portal behavior

Variable Values is context-sensitive. It parses any top-frame Workspace record
route before probing classic frames. On ordinary classic pages, a frame
qualifies only when `sys_target` and `sys_uniqueValue` agree with
`g_form.getTableName()` / `getUniqueValue()`. On a Workspace route, that
intra-frame marker is not enough: the classic frame must also name the exact
record in the top-frame route. A mismatched embedded classic form is ignored,
even when it answers first. When no matching classic frame exists, failures in
unrelated child frames are retained as diagnostics but do not suppress the
independently gated Workspace path. Before a final classic value read on a
Workspace shell, the route and expected identity are checked again.

Classic live reads use exact `variables.<name>` field names. If every safe
namespaced read is empty while a safe plain-name support probe is non-empty, the
whole catalog-variable live source is unavailable; plain values are never used
as fallback values because they may belong to record fields. Date/Time uses
`g_tz` captured in the same final MAIN-world snapshot as the live value, not a
separate `sys_user` or instance-property lookup. RITMs read
`sc_item_option_mtom` / `sc_item_option`; other classic records qualify only
when `question_answer` contains rows matching both the probed table and sys_id.
A moved record or route aborts the comparison.

A record opened as a **sub-tab** nests its route inside the route of the tab
that owns it:
`/now/<experience>/record/<owner>/<owner id>/params/.../sub/record/<table>/<id>`.
The identity is the innermost record, because that is the one the form is
showing, and the experience path is read up to the *first* `record/` so it stays
the experience (`psm/workspace`) rather than swallowing the whole trail. Only a
`sub/record/<table>/<id>` segment moves the identity; any other trailing path
leaves the tab's own record in place. The owning record is deliberately not
constrained — it takes part in neither half of the read, since the stored side
queries the sub-record's own table and the live side is pinned to the
sub-record's form and every corroborating ancestor. The sub-record is
allowlisted on its own `(experience path, table)` pair like any other route: a
supported owner never vouches for an unsupported sub-record.

Supported Workspace records use a dedicated frame-0 MAIN-world snapshot; the
reader never fans out across discovered frames. Support is allowlisted by the
`(experience path, table)` **pair**, never by either half alone: today that is
`sow` with `sc_req_item`, and `psm/workspace` with `sn_slm_case` or
`sn_slm_task`. Segment count is not the rule — `sow` is one segment and
`psm/workspace` is two — so `psm/workspace` with `sc_req_item`, `sow` with a
supplier table, a path prefix such as `psm`, and any other experience are all
refused with the truthful unsupported message. The pair also chooses the stored
reader: an RITM route reads `sc_item_option` through its catalog item, and a
supplier route reads the record's own `question_answer` rows, which is what
both supplier tables actually store — a supplier task owns its answers rather
than reading a parent's. A supplier route with no matching answer rows says so
instead of presenting an empty panel.

That allowlist exists twice, in `content.js` and again inside the MAIN-world
snapshot function, because an injected function cannot close over extension
scope and the service worker re-derives the route itself rather than trusting
the message. A test asserts the two copies are identical; a silent drift would
either start a read the snapshot then refuses, or let the snapshot answer for a
surface the router never verified. Catalog forms
are filtered by `sourceTable`/`sourceId` and corroborating composed-ancestor
record identity before geometry is considered. One collapsed current form is
valid; rectangle is used only to break same-record stale duplicates. A visible
side panel for another record is ignored. With no qualifying catalog form, the
stored-only path requires one unambiguous visible page-owned record identity;
the URL alone never establishes identity. That state is labelled stored-only
only after the stored read completes; a failed or truncated stored read reports
that neither side was available and never claims to be showing stored values.

Workspace live reads are exact pulls from `sn-catalog-form.fields` by
`variables.<name>`, followed by question and record identity checks. Question
id and exact entry name are mandatory. The entry-level
`referringTable`/`referringRecordId` pair is optional on some field types; when
both are absent the already-verified parent form remains authoritative, while a
half-pair or any supplied mismatch refuses the complete snapshot. The request
list is independently allowlisted and excludes secrets, sensitive names,
duplicates, prototype collisions, malformed definitions, and unverified types
before MAIN-world injection. Within a requested entry, `canRead === true` is
required before either `value` or `displayValue` is touched.

A value must be a string, with one measured exception. On the supplier
surfaces a Checkbox that a UI policy hides settles into a real JavaScript
`true`/`false` rather than a string, and stays that way: measured over 50
seconds on a supplier case, the hidden checkbox read `boolean` throughout while
a second checkbox on the same record read `string` throughout. Refusing it
reported the live value as unavailable when the form held it all along —
classic is unaffected because `g_form.getValue()` always returns a string. So a
real boolean is accepted and normalised to `"true"`/`"false"`, which leaves one
representation for the comparison and its validators. The allowance is decided
by the content script and travels on the request as `booleanKind`, exactly as
`dateKind` does, because it is a per-surface, per-policy judgement the snapshot
must not make: only a variable whose own comparison mode is boolean, and only on
a surface in `WORKSPACE_BOOLEAN_VALUE_SURFACES`. SOW is deliberately absent —
no request item on either verified instance exposes a boolean-typed variable at
all, so nothing proves its component behaves the same. A number, a null or a
truthy object is still refused everywhere. The layer-1 type
allowlist is **per surface**, keyed by the same pair, because per-type evidence
never transfers between surfaces: every type was proven against one component
on one route, and a surface with no map of its own compares nothing rather than
inheriting another's. SOW RITMs support types 1, 2, 5, 6, 7, 8, 9, 10, 18, 21,
26, 31, 33 and 34; the supplier surfaces support 1, 2, 5, 6, 7, 8, 10, 18, 21,
26, 33 and 34, each with a runtime shape validator. Types 9 and 31 stay absent
on the supplier surfaces because no probed supplier record stores one, so there
is no evidence to allowlist from. Other types remain listed but uncompared.

Yes/No (1) has no single stored spelling. One probed instance stored
`Yes`/`No` and another `true`/`false`, and a single instance stored both —
the spelling follows whichever write path produced the value, not the
platform — which is why it is compared by boolean meaning rather than as a
raw string. Lookup Select
Box (18) is validated as a choice pair, not a reference: its raw value is the
lookup table's own value column, which was free text in 256 of 293 stored rows
on the configured instance, a sys_id in 28 and comma-bearing text in 9, so
requiring a sys_id would have refused most real lookups. Attachment (33) is
validated as a sys_id, which is what every observed stored and live value was.
Both were re-proven on a second instance through a catalog fixture the
platform itself ordered: the lookup read back its raw stored value in both
shapes it takes — a free-text label and a sys_id — each against a display
label, and the attachment read back its attachment sys_id against the file
name. For Select Box (5), the
raw string `value` is compared and a string `displayValue` is required only to
validate the observed pair shape; the display label is never substituted for
the raw choice value. Checkbox (7) compares by boolean meaning through its own
`boolean-pair` validator. Both instances exposed `value` and `displayValue` as
equal strings matching storage, so a rendered label disagreeing with the raw
value is refused as unverified. Because a checkbox has a known value domain, an
agreeing pair is additionally required to be a recognised boolean or empty: an
unrecognised representation stays uncompared rather than falling through to a
raw string comparison that could report a difference between identical states.

Native stored values are metadata-first and default-deny. The
`sc_item_option_mtom` read never requests a value column; a second, batched
`sc_item_option` read requests values only for explicitly allowlisted variable
types whose definition and stored metadata agree. Secret, unknown, structural,
and MRVS values never enter that request. Empty values, missing stored rows,
duplicates, failures, and row-cap truncation remain distinct states, and the
stored side distinguishes "read and absent" from "never read" — only a lookup
that actually ran may report a variable as not stored. Scalar
types compare raw strings; Yes/No and Checkbox recognise `true`/`1`/`yes` and
`false`/`0`/`no` as equivalent while keeping empty distinct; List Collector
compares de-duplicated, non-empty comma-separated membership. Lookup Select Box
and Lookup Multiple Choice are scalars despite the second one's name: both were
verified live to store one raw value — whichever field `lookup_value` names, so
a label as readily as a sys_id — and never a comma-separated list, so set
membership would be the wrong comparison. Attachment is a scalar too: it stores
the attachment's sys_id, so a replaced or cleared attachment reads as a
difference. Multiple Choice, Wide Single Line Text, IP Address and Requested
For are scalars on the same evidence. Date display text is normalised through
the page's `getDateFromFormat` and captured user format. The helper verifies the
wall-clock components survive the parse/local-getter round trip and refuses
browser-local DST gaps or overlaps. Date/Time additionally proves that the raw
layer-1 UTC value converts through same-snapshot `g_tz` to the normalised display
wall clock before comparing raw-to-raw with storage. A missing format, parser,
zone, malformed shape, or failed representation proof leaves the row
uncompared. The browser timezone is never a fallback. Duration stays denied because its stored side is a
`1970-01-01`-based internal value the form never echoes back, and HTML stays
denied because either side may re-encode it; comparing either raw would turn
a correct "not compared" into a false "differs".
Every structural variable type is excluded from the panel altogether, on the
native, producer, and portal paths: Break, Rich Text Label, Label, Container
Start, Container End, Container Split, Custom, Custom with Label and UI Page.
A layout divider, instructional HTML, a caption, a container boundary and an
embedded widget have no value on either side, so none of them is listed. Their
structural policy entries are kept so an unfiltered row would still never be
fetched. Type names are matched alongside the numbers because types 14 and 17
read "Custom" and "Custom with Label" on current releases and "Macro" and
"Macro with Label" on older ones.
Inactive variable definitions are
still enumerated — an old record can hold stored data for a since-retired
variable — but a row is listed only when something is stored for it, and then
says so; a retired variable with nothing stored is dropped rather than reported
as not stored, which read as a fault on a field that is not on the form at all.
Prototype-collision names are not comparable. Neither is a duplicated name, and
no duplicate is read at all: `g_form` resolves a shared name to whichever
definition it chooses, so reading the ordinary twin of a masked variable could
surface the masked value in a row not marked secret. A duplicate that shares its
name with a secret is treated as secret itself, so the probe never touches the
name.
A record-producer-backed classic form makes **no visibility claim at all**.
Its catalog variables are not fields `g_form` manages: measured on one such
record, `getFieldNames` is undefined, `isVisible` answered false for all 115
variables, and the element the reader measures by question id is an `<item>`
wrapper that is `display:inline` and always 0x0. Both sources therefore reported
every variable as hidden by a UI policy while the form was plainly showing them.
Those rows are bucketed `visibility-unknown` and labelled "Visibility unknown";
values and their comparison are untouched, which is what the panel is for.

The record kind decides this, because it is a structural fact rather than a
guess about the page. An aggregate "nothing on this form looked visible" test
was tried first and is wrong: on that very record one multi-row parent did
measure visible, which silently disarmed it — and a multi-row row shows its own
bucket, so the disarming row was invisible in the result. Request items keep
reporting what the form says, since their variables really are fields and
surfacing a hidden one is the feature's own point.

Record-producer targets apply the same rule to `question_answer`: the first read
requests answer/question metadata without `value`, and the second requests
`sys_id,value` only for allowlisted answer ids. No matching rows means the
extension does not claim an arbitrary classic record is producer-backed.
Variable-set metadata is resolved before that second read, so MRVS child-answer
ids are excluded and each MRVS renders as one parent row.

A multi-row variable set stores nothing on its own question row, so it gets a
third read of its own against `sc_multi_row_question_answer`, keyed by
`parent_id` (the RITM for a RITM target, the record itself for a
producer-backed one). It follows the same two phases: cell and
column identity first with no value column, then `sys_id,value` only for cells
whose own column type is allowlisted, so a masked column inside a set stays
unread. `row_index` is what groups cells into rows, so a set where any cell
lacks a usable one is withheld and not compared: read order is not a
substitute, and keying on it would split one real row into a fabricated
single-column row per cell and then report those as row-count differences.
Cells are grouped by `row_index` into the same array-of-objects shape
`g_form.getValue()` returns, and compared structurally — row order matters, key
order does not, an absent key equals an empty one, and each column uses its own
comparison mode. A set with any withheld column is listed with those column
names and not compared, rather than reported as a difference. When the read
returns no rows at all for the record, the set is reported unstored and left
uncompared. The live MRVS JSON is an all-columns read, so it is requested only
when the complete set definition proves every child column positively safe and
comparable and the stored metadata reveals no withheld column. Otherwise the
set stays listed but `g_form.getValue()` is never called for it; this prevents a
masked or sensitive child from crossing the MAIN-world boundary inside the
parent JSON.

A Date or Date/Time **column inside a set** blocks the live read on every path,
classic included. The same type read as a standalone variable comes back as raw
canonical UTC and the comparison converts storage into the form's timezone to
meet it; inside a set it does not. The whole set arrives as one value with the
date cell already formatted to the user's date format and shifted into the
session timezone: one measured cell read `21-04-2026 07:13:37` where storage
held `2026-04-21 14:13:37`, and the classic panel reported that record as
differing when nothing about it had changed. Converting back was rejected, though not
because it cannot be done — the standalone path already parses a displayed date
with the page's own parser and fails closed when it cannot. The reason is that
a set is compared as a whole: every date cell would have to normalise, each
cell's type is known only from the set's column definitions, and any cell that
failed would have to refuse the whole set anyway. The set is therefore listed
with its stored rows and never compared, and the row says which column caused
it.

Workspace reads the same set through the catalog form rather than `g_form`. It
is exposed as one container entry under `variables.<set internal name>`, keyed
by the variable set's own sys_id — which is exactly the question id the parent
row already carries, so the entry identity gate needs no special case. Its raw
value is the JSON row array and its `displayValue` is the same array with
display labels substituted, and the `mrvs-pair` validator requires both to
parse as arrays of plain objects of equal length with identical column names
row for row before the raw array is compared.

Underneath that pair check sits a requirement that holds on **every** surface,
the classic one included: each row is a plain object, every cell is a string,
and every key is one of the set's own columns. That is what ties the array to
this variable set rather than to any array of objects, and it keeps a number, a
null or a nested object — which would stringify to `[object Object]` and report
a meaningless difference — out of the comparison. It is representation-agnostic
— a precondition for comparing strings at all rather than a claim about any one
component — so applying it on both surfaces transfers no per-surface evidence,
while the value/display pair check stays specific to the Workspace container.
The classic path previously accepted any JSON array. A set with no resolved
column names refuses everything, and nothing reaches that state today because a
live read is only requested for a set whose columns were all named and
allowlisted; the earlier "no columns known, so skip the key check" clause was
the one allow-by-default hole in a deny-by-default validator.

On top of the rules above, each
Workspace surface carries its **own** allowlist of the column types it has seen
the container render raw — `5`, `6` and `8` on SOW; `1`, `2`, `5`, `6`, `7`,
`8` and `33` on the supplier surfaces — because the type allowlist a surface
proves for standalone variables says nothing about what that container does
with the same type. SOW's shorter list is not an oversight: the records that
would widen it render no catalog form on that route at all, so their container
values cannot be read to prove anything. A set holding any other column type is listed and never
read, and the row names the type rather than implying the form was asked and
had nothing.

The panel never prints a set as its JSON array. Each side reports its row count
and offers the rows as a table: one line per row, one column per variable in the
set, with a column only one side carries still shown. The stored and live sides
merge into a single table, where a changed cell reads `stored → live`, only
where a verdict says a comparison actually ran. The cells it marks are the ones
the comparison itself reported, carried on the row: the panel may not re-derive
them by comparing the two strings, because a Yes/No or Checkbox column folds
`Yes` and `true` into one bucket, and a raw string compare would paint a
changed cell inside a set badged Match. a set that was listed rather
than compared keeps its sides in separate labelled tables, so the rendering
cannot imply a comparison that never happened. A row missing from one side reads
as an absent row rather than an empty one. The copy output is deliberately not
changed by any of this and still carries the whole JSON array, which is what
someone pastes into a script. When answered direct
questions expose one unique `question.cat_item`, the same catalog-item reader
enumerates unanswered direct and attached-set definitions; an absent or
ambiguous relationship remains answers-only instead of guessing through shared
variable-set attachments.

That enumerated list is then reconciled against the record's own answers,
because the two can legitimately disagree. A catalog item's attached variable
sets change over time, and a record answered before such a change holds answers
against the old question rows while the item now defines new ones carrying the
same names — observed live as an item attaching a 2024 variable set while a
2025 case answered, and the form still bound, a different set's questions of
exactly those names. The item is authoritative about which variables exist; the
record's answers are authoritative about which question each of its own values
belongs to. So where exactly one unanswered catalog definition and exactly one
answer share a name, the answer's question id, type and variable set replace
the catalog definition's, and the row says the definition came from the record's
own answer. A catalog definition whose own id is answered is left alone, so a
genuine duplicate name still reaches the duplicate-name guard rather than being
resolved silently; two definitions or two answers sharing a name resolve
nothing; multi-row parents are keyed by variable set and never substituted.
Without this, storage held nothing under the enumerated id — so the row claimed
the record had never answered a variable it plainly had — and on Workspace the
live read asked the form for an id the form does not have, which refuses the
whole snapshot and empties the panel.

Both stored readers reconcile, because the swap is a property of the catalog
item rather than of the table holding the values: the request-item reader reads
its own `sc_item_option` rows before its definitions are settled and feeds the
same function. That single read is authoritative: a **failed** one is final
rather than retried, because the definitions have already been reconciled
against the zero answers it returned, and a retry that succeeded would show
stored values against definitions the swap was never repaired on. A
**truncated** one skips reconciliation entirely, since "exactly one answer
shares this name" is not a claim a partial answer list can support — which is
what the producer reader already did by returning early.

An answer's own variable set is resolved before it may substitute anything. The
swap is by definition a set the item no longer attaches, so that set is absent
from the item-derived map and its multi-row nature is unknowable from the item
alone; the request-item reader therefore reads metadata for the answer sets its
map is missing, exactly as the producer reader always did for every set its
answers name. A set that cannot be resolved leaves its answers unsubstitutable
rather than assumed ordinary, because a multi-row child answer must never
replace a plain variable. Resolving it also supplies the set title a
substituted row would otherwise leave blank. A substituted definition replaces
the catalog one wholesale, so it carries the hidden-type and inactive flags
computed from the answer's own type and `active` — hardcoding them put a
substituted Hidden variable in the absent bucket. A substituted definition then has to be corroborated against the
form. Workspace does that through the entry identity gate, which refuses when
the form's entry id disagrees. The classic reader resolves `variables.<name>`,
which cannot tell the two questions apart, so a substituted row whose question
id is not rendered on the form is listed rather than compared — otherwise the
value read back belongs to the item's new variable of the same name, and
comparing it against this record's older answer compares two different
variables.

A record whose rows live under a set the item no longer attaches must not be
indistinguishable from a record with no rows, or the panel compares zero stored
rows against a populated form — a difference manufactured by the query. That is
established by a **bounded existence probe**, `parent_id=<id>^variable_setNOT
IN<enumerated ids>` at a limit of one row, while the metadata read itself stays
filtered to the enumerated sets. The signal is tri-state — present, absent or
unknown — never which sets or how many.

Widening the metadata read instead and filtering afterwards was the obvious
shape and the wrong one: detached cells then counted toward the row cap, so a
record holding enough of them truncated the read and refused **every** set on
it, over rows that were never going to be read. A probe that cannot be answered refuses exactly as a
positive one does, but reports itself as unknown and says so in its own words:
claiming the record holds rows under a dropped set would assert something about
storage that no read established. A set with no stored rows on a record holding
detached rows is listed rather than compared, and because the read is filtered,
a record whose rows are *all* detached now reads as empty — so both detached
reasons are checked ahead of the plain "nothing stored" one.

They sit *behind* the withheld and index-incomplete reasons, though.
`assembleNativeMrvsSets` creates a set's entry before the withheld
early-return, so a set whose every column was withheld has an entry with zero
rows; judged on "no rows" alone it would report that none were found, when rows
were found and withheld. Both of those branches require the set entry to exist,
so the all-detached record — which has no entry at all — still reaches the
detached reason. `NOT IN` was verified live rather than assumed: on a
record holding 44 rows across two sets, `IN` the first returned 26, `NOT IN` the
first returned 18, `NOT IN` both returned 0, and `NOT IN` an unrelated id
returned all 44, so the condition is applied rather than silently ignored.

The Service Portal path remains live-only. Masked type `25` is treated as a
secret and listed redacted. Numeric type `18` is not treated as Hidden; only an
explicit Hidden type label may supply that bucket, avoiding the verified Lookup
Select Box misclassification.

Variable Insight marks open Catalog Insight scoped to an individual variable's
onChange client scripts and UI policy actions. The variable name and definition
sys_id exist only in Service Portal's Angular field model, so a MAIN-world
helper stamps `data-snh-var*` attributes and the isolated-world content script
anchors marks to those attributes.

Restamping is Service Portal-specific and occurs only for unstamped variables.
Do not reuse the classic toggle-persistence observer. Per-variable attribution
is valid for onChange scripts and matching UI policy actions; onLoad/onSubmit
scripts and variable-less policies remain form-level behavior.

- **Only a variable something acts on gets a mark.** `varInsightTargets` is the
  one rule: stamped, not a rich-text label, and a count above zero.
  `injectVariableInsightIcons` and `varInsightStale` both read it, and must: if
  the staleness check counted a variable the injector skips, the observer
  would re-apply forever.
- **A mark is a real `<button type="button">`** built node by node (an SVG via
  `createElementNS`, the count as a text node), named and titled by the
  variable's label — "3 scripts and policies act on “Requested for”. Open them
  in Catalog Logic." The marks sit in the page's own DOM, so they are styled
  from one injected `<style id="snh-var-insight-style">` that starts with
  `all:initial` and leaves with the marks. The mark brings its own background
  (white on `#0b5f57`, 7.5:1), a thin white edge for dark themes, its own focus
  ring outside that edge, and a `forced-colors` rule. A focused mark that
  Angular re-creates takes focus back only while focus sits on the page body.
- **A mark sits beside the field's `<label>`, not inside it.** The anchor
  span is inside `label.field-label[for]`, and inside it the mark's own name
  became part of the field's: measured in Chrome on that structure, a text
  field read "Mandatory Name 5 scripts and policies act on “Name”. Open them
  in Catalog Logic.", and "Mandatory Name" with the mark placed after the
  label. On the PDI's portal the label is `inline-block` with no next sibling,
  so the mark stays on the label's line (checked live). A checkbox's anchor is
  its control container, not in a label, and its mark goes inside as before.
  `varInsightMarkFor` finds a mark in either place.
- **Every notice is heard on both routes.** `showToast` writes only to an open
  palette, so Alt+double-click — palette closed — said nothing while reading,
  on success or on failure. `showVariableInsightNotice` uses the palette's line
  when it is open and otherwise a page-corner notice: its own closed shadow
  root, `role="status"` created once and kept empty between notices (a region
  inserted already holding its text is often not announced), text by
  `textContent`, no pointer events. The first write waits 60 ms for a new
  region, and only the newest pending notice is then written. Turning the marks
  off says "Variable marks removed." on either route.

Catalog prefill waits for observable GlideAjax work rather than matching known
variable names. `fillPortalVariables` temporarily wraps `getXML`,
`getXMLAnswer`, and `getXMLWait`, waits until nothing is outstanding and no
request has started or finished for 150 ms, and caps the wait at 2 seconds.

Keep these invariants:

- Install and remove the page-prototype wrappers around the complete fill in a
  `finally` block.
- Pass calls without callbacks through uncounted because their completion is
  not observable.
- Preserve the per-type delay floor (25/150/400 ms), which gives onChange code
  time to start asynchronous work.
- Never reintroduce variable-name matching. If necessary, tune the settle
  window or learn timing from retries without retaining customer vocabulary.

### Prefill while impersonating

Prefill reads its source ticket as whoever the session is. Measured on the PDI
and on a configured customer instance, an impersonated requester without `itil`,
`sn_request_read`, `variable_reader` or `catalog_admin` is refused the
catalog-variable tables outright: a request item's row is hidden as well, while
a producer-backed record's row stays visible but `question_answer` and
`sc_multi_row_question_answer` answer 403. No read inside that session can
recover the values.

So when a read is refused while impersonating, Prefill **offers** to end the
impersonation, read as the real account, impersonate the same account again,
and only then fill. Both switches run on the page's own `g_ck`, which stays
valid across them on both instances, so the form is never reloaded.

- **It runs only from an explicit click** on the palette's confirmation. Its
  heading is the reason alone (the account and the ticket), then the
  consequence in Impersonate's amber — ServiceNow records both switches in its
  audit log, and other tabs act as you for a moment — then "To prefill,
  GlideLens will:" and the four steps. Focus stays in the input, so Enter there
  re-runs the read instead of confirming.
- **The four steps stay on screen and tick off** once confirmed: done is a
  tick, current a spinner, pending its number. A failure is placed under the
  step it stopped on — the one still running, or for a read that failed or
  found nothing, the read step, while the switch back still ticks — and later
  steps stay pending, so where the session was left is shown as well as said.
  The list is drawn from `prefillSwitchSteps`, which the switch itself never
  reads; the step-2 bookkeeping before the switch back cannot throw. The list
  is `aria-hidden`: the status region still speaks each "Step n of 4 · …" as
  it starts, and the final report or message. The line saying the session is
  back as the impersonated account is left to the list, whose ticks say it.
- **One run at a time.** Enter while a run is going is refused with a message,
  not queued, and the worker refuses `FILL_PORTAL_VARIABLES` for a tab whose
  switch is in progress, from BEGIN's first await until END has settled.
  Either alone would let a second run fill the form as the real account.
- **Only an answer about access is offered the switch**, tagged by
  `prefillReadAccess`: a **403** from a task or variable read (`SN_TABLE_GET`
  now returns the HTTP status with its error, preferring any frame's 403), a
  ticket lookup that came back empty, since ACLs hide a row rather than refuse
  it, or answer rows whose questions are **all** nameless
  (`definitionsHidden`). The last is a refusal that arrives as a 200: measured
  on the customer instance, `variable_reader` alone reads every
  `question_answer` and multi-row row and value but gets a blank
  `question.name` / `item_option_new.name` on each, because the definitions
  are not readable. A few nameless rows among named ones are deleted questions
  and are skipped as before. The empty case's confirmation says the ticket may
  not exist. A timeout,
  a server error or a mistake in what was typed is reported as itself, and a
  read that was allowed but empty is not a refusal. The producer and multi-row
  reads report a refused query instead of swallowing it, which is what used to
  surface as "No copyable variables found". **A partial refusal is offered the
  switch too** ("can't read all of …"): measured, an itil requester was refused
  every case answer but could read the two multi-row sets, and used to get
  "Filled 2 of 2". Not impersonating, or with no way home, a partial read
  fills what it read and says the form may have gaps. For a request-item
  source, a refused or failed `question_answer` read is ignored once the
  request item's own answers (`sc_item_option_mtom`) were read: on the
  customer instance that table held no rows for request items at all, yet
  refuses itil, which put a false "gaps" note on every itil requester's fill.
  The impersonation state is asked only after an access answer, because on a
  portal it costs a request.
- **The worker holds both accounts.** `PREFILL_SWAP_BEGIN` takes only the
  name the confirmation showed, as a check, and `PREFILL_SWAP_END` takes
  nothing. Neither is an `SN_IMPERSONATE_*` route, and the original account
  never crosses back to content code. BEGIN reuses Stop, including its dialog
  fallback; END reuses `runImpersonation` and restores the stored way home,
  which Stop forgot on success.
- **Each step proceeds only on a positive answer from the server** about who
  the session now is: `/api/now/ui/user/current_user` plus the session
  header's impersonation flag. Page globals such as `NOW.user_name` were
  rendered at load and do not follow a switch made without a reload. Each
  switch is sent once and never retried.
- **The fill happens after the second switch**, so the form's own scripts run
  as the impersonated account. If that switch fails, nothing is filled and the
  message says you are now yourself. Failure messages reopen the palette if it
  was closed in the meantime.
- **A reload or a closed tab between the switches cannot be reported.** The
  worker drops the switch with the page, and the page's content script goes
  with it, so the session stays as the real account with no GlideLens message;
  the reloaded page's own header shows who you are. Stop's way home was
  correctly forgotten when the first switch succeeded, so nothing stale is left
  behind.

### Prefill from another instance

Prefill can read a ticket on one instance and fill the catalog form open on
another — sandbox to DEV, TEST to DEV, or any other pairing. The extension
holds no list of hosts and no naming pattern: the other instance must be open,
and signed in, in a tab of the same browser profile, and the person names it.

**Why the read runs in a tab on that instance.** Every Table API read is a
MAIN-world `fetch` that takes `X-UserToken` from the page's `g_ck`, and the
token belongs to a page of that instance; there is no other way to get one.
Stored credentials would make GlideLens a credential store, a worker `fetch`
gets the cookie but not the token, and a hidden tab would land on a sign-in
page. So the worker finds an open tab on the source origin and asks **that
tab's own top-frame content script** to make the read Prefill already makes at
home (`resolveVariableSource`, then `fetchSourceVariables`), on that tab's
session. Every rule Prefill has proven comes along with no second copy: access
tagging, `definitionsHidden`, the request-item `question_answer` exemption,
multi-row grouping and frame discovery.

**Why not a proxy.** Adding a host or tab to `SN_TABLE_GET` would let content
on one instance name a table and query for the worker to run on another — the
"read anything elsewhere" shape the Impersonate routes refuse. A page-wide
"source host" flag would be worse: another command reading meanwhile would be
sent to the wrong instance. The routes are feature routes instead:

| Where | Message | Carries |
| --- | --- | --- |
| worker | `PREFILL_SOURCE_INSTANCES` | nothing in; origins only out, never tab ids or titles |
| worker | `PREFILL_REMOTE_READ` | an origin and a ticket identifier in; the variable list out |
| source tab, frame 0 | `PREFILL_EXPORT_SOURCE` | the ticket identifier and a worker-made request id, from the extension only |
| worker | `REMOTE_READ_PROGRESS` | progress from that source tab's top frame, relayed to the form's top frame as `PREFILL_PROGRESS` |

The tab finding, the heartbeat and its watchdog, and the allowlist helpers are
shared with Update Set Lens's Check on (`runRemoteRead`, `forwardRemoteExport`,
`noteRemoteReadProgress`, `REMOTE_READ_*`). Each feature passes its own export
message type, progress message type and reply check; nothing else differs.

- **Frame 0 only.** The read is sent with `{ frameId: 0 }`, because a
  broadcast would run it once per frame, and the export answers only when
  `window === window.top` and the sender is the extension itself. The export
  calls the readers directly, not `readPrefillSource`, so it never touches
  `prefillRunning`, `SNH.lastPrefill*`, the palette or a toast: a Prefill the
  person runs in that tab is unaffected.
- **Choosing the tab.** `tabs.query` returns each tab's `url` without the
  `tabs` permission, because the host permission covers it (measured in
  Chromium 151 and Edge 155). Only tabs in the sender's own browsing context
  count: with GlideLens allowed in incognito the worker sees both kinds of
  window, and a normal and an incognito window must never exchange values.
  Discarded tabs are skipped (discarding gives a tab a new id, so none is kept
  past one read), and so is a tab with no `g_ck` in any frame: the instance's
  favicon URL matches the pattern and even runs the content script. A signed-out
  login page does have a `g_ck`, and is kept. Active in any window comes
  first, then `lastAccessed`, at most three attempts.
- **One rule for a tab that never answered.** The export sends a heartbeat the
  moment it starts. A failed send, or a reply that is not an object, before
  that heartbeat means nothing there was listening — a message no listener
  answers resolves `undefined`, it does not reject — and the next tab is tried.
  After it, the source changed under the read, and no other tab is tried. The
  error's wording is never read: it differs across Chrome and Edge.
- **Bounded by inactivity, which is safe only because it is a read.** The
  export beats after every `snGetMany` completes, through a small listener set
  on `snGetMany` rather than a parameter threaded through every reader. 45 s
  without a heartbeat sits above one read's 30 s frame ceiling; 180 s bounds
  the whole read. Abandoning a read changes nothing. Do not copy this bound
  onto anything that writes: the fill's own watchdog says "it may still be
  running" for exactly that reason. Progress is throttled to one message per
  250 ms.
- **The reply is rebuilt from an allowlist.** At most 5 million characters and
  1,000 variables; each variable's known fields are type-checked, including a
  multi-row set's `columns` and `columnMeta`. A known field of the wrong type
  refuses the reply as `malformed`; an unknown field is dropped, so a harmless
  addition on one side cannot break the feature.
- **Never during a switch.** A read is refused while any `prefillSwapByTab`
  entry is switching the session on the source origin, and there is one read
  per form tab, released on settle, navigation and close.
- **Never another tab's session.** After an access answer only, the worker reads
  the source tab's impersonation state so the refusal can say "you're
  impersonating someone there". It never offers or runs `PREFILL_SWAP_*` for a
  remote read: that would change a session the person isn't looking at. A form
  tab that is itself impersonating needs no switch at all, because the read
  runs on the other tab's session and the fill as the impersonated account.

**Naming the source.** The palette's Read from select lists the other origins
open in this browser, defaulting to this instance every time it opens. A
pasted link names its own instance and always wins over the select, which is
moved to match as soon as the link is in the input. That fixed a real bug:
`normalizeSourceInput` kept a link's sys_id and dropped its origin, so another
instance's link read **this** instance's record with the same sys_id — after a
clone, a copy that may have changed since, otherwise "No copyable variables
found". A ticket not found locally never falls back to another instance:
after a clone both continue the same number counter, so one number names a
different ticket on each. For the same reason a number lookup now refuses two
records with one number instead of taking the first, and checks that the
returned `number` is the one typed, since an invalid query field is silently
ignored.

**Fill order belongs to the form.** `orderVariablesForFill` — variable-set
placement from this page's `io_set_item`, then `sortVariablesForFill` — runs on
the form's tab after the read. In the source tab, `currentCatalogItemDefinitionSysId`
would describe whatever page that tab shows.

**Values that don't travel.** The fill trusts sys_ids: `g_form.setValue(key,
id)` takes any id and counts as filled, and the select2 fallback types the same
id, so a reference missing on the target would be submitted as a reference to
nothing. `prepareCrossInstanceVariables` looks up every sys_id-valued answer on
the form's instance, as that tab's session, with one `sys_idIN` read per
referenced table, `sys_id` only, chunked at 100 (about 400 ids answered 414):

- a reference, or a lookup holding a 32-hex value, is filled only if its record
  comes back; otherwise it is left empty and named. The table comes from
  `referenceTable`, which already folds `reference`, `lookup_table` and
  `list_table`;
- a list collector keeps the ids found and drops the rest;
- a multi-row cell is checked by its **column's** type from `columnMeta`, which
  the multi-row read now keeps from the fields it already requests; a missing
  cell is cleared and the rest of the set filled;
- an attachment is never filled: its `sys_attachment` id cannot exist there.
  That includes an attachment column inside a multi-row set, which does occur
  (a bank account set with two of them was measured); such a cell is cleared
  and named as an attachment, not as a missing record;
- a 403, a timeout or a blank referenced table is "couldn't check", and is left
  empty too, because an unchecked id is how a dangling reference gets submitted.

A text variable that happens to hold a sys_id is copied as it is; its type says
nothing, and guessing from the value would damage real text. The headline's
denominator is the number **read**, with what was held back counted under
"Held back". No message ever shows a value or a sys_id — a ticket named by a
link is "the linked ticket" until the read answers with its number.

**The finished message** is a headline ("Filled 11 of 16 variables", with the
tick and the success colour), then labelled facts, then the notes, then the
close hint. A fact with a zero or no value is left out: Read from, Filled as,
Already set ("1, left as it was"), Not on this form, Can't be copied (a type
Prefill never copies, known before the fill), Couldn't be filled (the page's
own skips, which are fills that failed after every retry, so they are not
called a type), and Held back (a count only — the notes, which begin "Held
back, because …", name each variable and why, once). Facts are drawn as one `dl`, every line its own block, each set by
`textContent`; the message text joins them as "Label: value" for the status
region and the tests.

**Three guards in the shared reader.** `tableApiGetInPage` serves every caller,
and each guard only turns a throw or a wrong-frame answer into a clear refusal:

- `options.expectedOrigin` refuses, before fetching, a frame on another origin:
  a source tab can embed one, and `readFromPageFrames` would otherwise take its
  answer for the source's. When nothing succeeds, `SN_TABLE_GET` now prefers
  this instance's 403, then any HTTP answer, then any other same-origin failure,
  and only then a `wrongOrigin` refusal.
- `options.requireToken` never sends a request without `X-UserToken`. A
  token-less request is answered `WWW-Authenticate: Basic`, and the browser
  raises its own sign-in dialog and holds the fetch until someone dismisses it
  (seen in Edge). With any token, even a dead one, the 401 carries `none`. The
  export sets both options on every read; same-instance callers set neither.
- A body that is not JSON is a failure (`nonJson`), never a throw. A `fetch`
  that throws still surfaces as a frame failure.

Signed out is measured, not guessed: a read sent with a token to a signed-out
session answered **401 with JSON** ("User is not authenticated") on both a
basic-auth and an SSO instance, never HTML or a redirect, and a login page has
a `g_ck`. The export therefore classifies a 401 to a read sent with a token as
signed out.

## Update Set Lens

Update Set Lens checks one update set (or a batch) before it is promoted:
which customer updates are no longer the version this instance runs, where the
newer one is, and — on another instance open in the browser — whether the set
got there and whether that instance runs the same versions. It writes nothing
on either instance. `update_set_lens.js` is the DOM-free engine and
`update_set_lens_ui.js` the panel; both are injected on first use by
`INJECT_UPDATE_SET_LENS` and are absent from `manifest.json`.

### The version-source trap

`sys_update_version` has **no `update_set` column**. A version belongs to the
set named in `source` when `source_table` is `sys_update_set`; upgrades and
store applications write versions with other source tables. A misspelt
condition is silently ignored rather than refused, so a read naming the wrong
column returns unrelated rows. Every row that comes back is therefore checked
again in code: the exact name, the state, and the set it belongs to.

Identity is `sys_update_xml.name`, which travels unchanged between instances.
`sys_update_xml.table` is the configuration's target table, not the record's,
and is never read. Neither is `payload` (up to 4 MB a row).

### The rule

Per update, against the one `current` version of its name:

1. No current version, more than one, a refused or failed read, or a blank
   guid, hash or source is **Can't tell**. Two blanks never compare equal.
2. Same guid and same hash is **Current** (a note when the version is credited
   elsewhere); same guid with different content is **Can't tell**.
3. A later save in this set is Current with equal content, Can't tell without.
4. In a batch, a version in a sibling set is **In this batch**.
5. Equal content anywhere else is **Same content**. A later save that changes
   nothing writes no new version, so without the hash a third to two thirds of
   "newer version elsewhere" rows were false alarms.
6. Otherwise it is a Stale candidate, and Stale only if this set's own version
   was **loaded here and later replaced**: a `previous` version under the
   row's own set, with this capture's guid or its exact content (the latter is
   worded "matched by content"). `backedout`, `history` and
   `history_collision` versions give Can't tell with their own reasons, and so
   does finding no version from this set at all — an update skipped at commit
   stays listed under the retrieved set but never became a version here, and
   calling an older version "newer" would reverse the order. 6b: a
   `skip_collision` update gets a `previous` version although it was skipped,
   so the current version must also not be older than that baseline.
7. A current version from an upgrade, an application install or another
   source table is Stale, worded as such; otherwise Stale names the newer set,
   its state, and who recorded the version when. Deletes, re-creations and
   reverts have their own wording.

Content disagreement is never resolved in favour of Current. Version time is
never used to order captures across sets: import time is not change time.

### Reads

- **Never by guid or hash.** One lookup by guid took 11.8 s against 0.19 s by
  name. Versions are read by name, rule 6's by source and name, and guid, hash
  and state are compared in code. `assertSafeRead` refuses such a read, and a
  static test refuses the strings in the engine and the exporter.
- **Names are chunked**: 40 to a read, and fewer whenever the encoded URL
  would pass 6,000 characters — 40 names of 250 characters made a
  10,407-character URL that got HTTP 414. A name with a comma is read alone
  through `name=`; one with `^`, a line break or a leading `javascript:` is
  never queried and its row is Can't tell. A chunk that comes back full is
  split, down to single names, and a single name that still fills its limit is
  Can't tell.
- **Membership pages are keyed**, `sys_id>` the last one with `ORDERBYsys_id`,
  because `tableApiGetInPage` has no offset. Totals come from `X-Total-Count`
  through the opt-in `options.withTotal`; every other caller's answer is
  unchanged.
- **Every read suppresses the pagination header** (the opt-in
  `options.suppressPagination`, sending `sysparm_suppress_pagination_header=true`).
  When a long query matches more rows than its limit, ServiceNow has to build
  "next" link URLs from it and answers HTTP 400 "Pagination not supported"
  instead. An 80-id chunk is long enough: measured, 60 ids (2,007 characters)
  passed and 80 (2,667) failed, so a batch with 61 to 80 sets in one chunk
  could not even be counted. With the parameter the read passes and
  `X-Total-Count` still comes back. The engine's `readTable` and the
  exporter's own reads both send it; no other caller does.
- **The 2,000-row cap.** A run checks at most 2,000 rows and continues from the cursor on
  request; nothing pages silently to the end. A full page whose rows all
  belong to other sets stops the list instead of walking the table.
- **The count is checked against what was read.** A page shorter than its
  limit ends its chunk, and one that comes back short for another reason
  (rows an ACL removed, say) would end it early. So a finished list that read
  fewer rows than `X-Total-Count` says sets `countsDisagree`: its banner
  says the list may be incomplete, nothing is called all clear, and a check
  on another instance matches only "so far". The same goes for a batch past
  its set or depth limit, a list stopped as suspect, and an unreadable
  membership (`remoteRequest().partial`).
- **Every read names the instance it expects.** `readTable` sends
  `expectedOrigin: ctx.origin`, as the exporter always did: the tab's token
  frame can be a frame embedded from another instance, and the page reader
  refuses it instead of taking its rows for this one's. Version Lens reads
  through the same function.
- **Names match like the server**: `name=` ignores case and trailing spaces,
  so the code-side check folds both. Several matches go to a chooser in the
  palette and are never picked silently; Default is read from `is_default`.
- **The chooser fills as you type.** `lookUpTypedUpdateSet` runs the same
  `resolveUpdateSetInput` once typing pauses (500 ms, three characters or
  more). A pause only lists: a lone match is named in the hint and waits for
  Enter, because the text so far can be a whole set's name while a longer one
  is being typed. Every keystroke and every lookup bumps the row's `asked`
  counter, so only the newest answer lands, and a superseded lookup's reads
  stop through `shouldStop`. Text whose answer is already on screen (typed
  away and back) is not asked again, so ticks survive, and its hint comes
  back on the keystroke; a hint naming a lone match goes back to the first
  hint once the text moves on. A list replaced or hidden while it has focus
  hands focus to the input, never to the new list, where a Space or Enter
  already on its way would open a set nobody chose. A hidden list is emptied,
  because the palette's Tab trap skips only controls that are hidden
  themselves.

### Membership: two shapes, one union

A set committed from another instance holds its updates in either of two
places, depending on how it arrived: attached to the local set, or still under
the retrieved set (`remote_update_set`) with `update_set` empty. Membership is
the union: `update_set=<set>`, plus `remote_update_set=<set.remote_sys_id>`
when the set has one, deduplicated by set and name with the attached row kept.
Rows found only under the retrieved set say "as retrieved". "This set" is
still the local set's id, because that is the versions' `source`.
`sys_update_xml.category` follows the arrival route, not the content, so
membership is **never** filtered by category.

### Page context and batches

On a list the command opens with the input row and reads nothing:
`sysIdFromText` matches `sys_id=` inside `remote_sys_id=`, so a list filtered
by one would otherwise open silently on that set. The raw route decides,
because `recordContextFromText` strips `_list`. A page whose URL names some
other table also costs no read. Otherwise the table is decided by reading
`sys_update_set`, then `sys_remote_update_set`: a top-frame `nav_to.do` URL
names `nav_to`. A retrieved set opens on its local copy when committed, and is
otherwise shown by its state with links to ServiceNow's own form and preview
problems; the panel never presses Preview, Commit or Back Out.

A batch parent with no rows of its own (95 of 102 measured) checks its
children by default. They are walked breadth first on `parent`, at most 6
levels and 1,000 sets, every visited id kept against cycles, or read once by
`base_update_set` when the root is its own base.

### Sets checked together

A story's work often sits in separate sets named for it ("… V1", "V2", "V3"),
not in a batch. Measured on a customer instance (non-default sets from one
year): 1,806 stories had two or more live sets, and in 76 of the 200 most
recent, checking one set at a time gave a Stale or Can't tell row whose newer
version sat in a sibling set (562 rows). A group is a scope the batch path
already handles: `state.scope` holds the sets and `scopeIds(state)` passes
their ids to `firstPass` as `batchIds`, so a sibling's version takes verdict
`batch` (worded **In these sets**) while one anywhere else stays Stale. The
placing, `remoteRequest` and `remoteView` take the same scope; `scopeUnit`
(`set`, `batch`, `group`) chooses the words. Version Lens passes its own
`{ rows, sets, includeChildren, scope }` with no group and is unchanged.

- **Story number.** `storyToken` is the first whole token of two to six
  letters then five to ten digits, uppercased. Whole token, so a longer number
  that contains it is never taken. `readStorySets` is one `nameLIKE` read,
  oldest first, re-checked in code, at most 50 sets (31 of 200 stories had six
  or more). Typed alone in the palette, a story number lists its sets with
  tick boxes, in-progress and complete ones ticked (never Ignore or Default);
  every other list of sets has the boxes unticked. On a set's own panel the
  story read runs beside `prepare()`'s other reads and offers its other live
  sets behind a tick box, unless the set is a batch parent, whose line is the
  batch's.
- **The commit order.** A ServiceNow batch commits only the newest version
  of each record, so a batch needs no order. Separate sets are committed one
  by one, so the set holding the version that runs here must go after every
  other set of the group that saved the record with different content.
  `commitOrder` takes each `batch` row whose `newerSameContent` is false as
  the rule "this row's set before `newerSetId`", but only when rule 6 holds
  for it: in group mode `classifyRows` also reads such a row's own versions
  and runs `appliedGuard`, and a row whose own version was backed out here,
  never loaded, or older than the baseline (6b) makes no rule; it keeps its
  `batch` verdict with `orderReason` and says why instead of "Newer". Those
  rules are hard. When the running version is outside the group, soft rules
  order the holders: two Stale rows go in the order of their own baselines
  (`ownSavedRaw`, when each set's version was recorded here); a set holding
  the running version itself (credited elsewhere) goes last; and so does a
  set with the content that runs here (Same content), but only when its own
  save is the latest of the holders. Saved earlier, it holds old content
  another set put back, a revert, and the record is unplaced, as Version
  Lens's placing never matches a later revert to an older entry. A Same
  content row is guarded like a `batch` row; when it has no version of its
  own at all (an identical re-save writes none, nor does adding a record to
  a set), its update row's `sys_updated_on` (`capturedRaw`) stands in for
  its save time. That fallback is for that one verdict and reason only, and
  it cannot point the wrong way: with no version written, the content that
  runs already existed when the set captured it. Two limits: the time is
  when the row was last written, so a move or merge into the set also
  counts (an early capture moved late reads as late, which still leaves the
  running content on the target); and on an instance the set arrived on it
  is commit time, which the `arrived` note covers.
  Soft rules are dropped symmetrically, so the answer never depends on row
  order: a soft record that alone conflicts with the hard rules goes; the
  rest are added together; if that leaves no order, every soft record with a
  pair on a cycle of the combined graph goes. A soft conflict never becomes
  "no order works, make them one batch": the group can't reproduce a version
  none of its sets holds. Every other record two sets changed differently is
  `unplaced`, with its reason, which `view()` adds as a note on that record's
  rows (`orderUnknown`): a reason about the record on every row, a rule-6
  reason ("this set's version was backed out here") only on the row of the
  set it is about, and on the record's other rows "see its row from “…”"; the panel counts them in amber, with **Show them**
  and an **Order unknown** chip filtering to those rows, rather than saying
  the order doesn't matter. Measured after review on the same 200 stories:
  90 of the 97 with shared records got an order (creation order 87, a
  reorder 3), none had no order, and 22 records in 11 stories were unplaced
  (19 never loaded here, 1 a revert, 2 whose own versions don't match). On
  the way: without the Same content rule 570 records were unplaced; with it
  but unguarded, one story read "no order works" (the revert); guarded
  without the capture time, 548 Same content captures with no version of
  their own were unplaced, and all 548 turned out captured after the Stale
  saves. Kahn's algorithm orders the sets, taking the earliest-created set
  whenever several may go next. Measured on the same instance, creation
  order was right for 75 of the 76 stories with a hard rule and name order
  wrong for 17: names carry the developer's initials before the version
  number. No story's hard rules contradicted each other; when some do, the
  sets left on a cycle are named and the panel says to make them one batch.
  The order is computed from the rows read so far and says so (`soFar`). On
  an instance the sets were committed to
  (`arrived`), creation here is commit here and the running version reflects
  that order, right or wrong, so the panel says to read the order where the
  work was done. A set's own panel offers the story of the FIRST number in
  its name; the palette finds a set by any number in it.
- **Words and the request.** The panel's heading is the story, its banners
  name each set (Default, backed out here, merged), and every row names its
  set. `remoteRequest` adds `unit` and `setNames`, which stay in the panel:
  content.js sends the worker `setIds` and `records` only, and the worker
  refuses any other field. `remoteView` reports a group's presence a line per
  set, by name (past ten, the rest tallied without dates), speaks of "the
  version from these sets" where no set is "this" one, and a row whose newer
  sibling runs there is **Other set's version there** in grey. It also returns
  `sets`, each set's answer by id (`setId`, `word`, dated, every set), and
  marks the lines that name a set or tally them `set: true`; the panel says
  each answer under the set's number in the commit order ("On test: committed
  on 12 Oct 2026.") and leaves the marked lines out, so ten set names are not
  repeated above the list that already names them. A reply without `sets`
  keeps its lines. The backed-out reads for a group's banners go two at a
  time, like every other fan-out.
- **Layout.** Group mode added a block above the rows, and on a 16-inch
  laptop the rows were left about 180 px. Every block above the rows was prose
  held to about 90 characters, so on a wide panel two thirds of that height
  was empty beside it. Since 2026-11-30 (owner's pick of two independent
  designs, combined): Check on sits in the header, always in view; what was
  said above the rows (banners, the tick boxes, what a check found, the commit
  order, newer work as a list) is a rail, an `aside`; the summary's count
  badges are gone, because the filter chips below them carried the same
  counts (the Stale and Can't tell chips take their badge's colour while there
  are any, a chip counting none is dimmed), and the progress line ends the
  chips' line. While sets are checked together the rail scrolls on its own,
  so a list of 20 sets never takes height from the rows: beside them from a
  900 px window, above them held to 40% of the height below that. Otherwise
  the rail sits above the rows and scrolls away with them while the chips'
  line stays pinned; the body's `scroll-padding-top` follows that line's real
  height (it wraps), so a row focused from the keyboard is never under it.
  The rail is a tab stop (`tabindex="0"`) only while it has something to
  scroll, rechecked after each paint and on a resize. Check on's answer goes
  to the top of the rail, which may be scrolled away, so pressing Check and a
  failed check scroll it into view. Its live region stays in place, empty and
  taking no room, before anything is asked: one shown already filled is
  often not read out. Each set's answer is drawn in the list of sets, which is
  not live, so the panel's own live region says once where to find them. A
  row's type is quiet text before its name, not a 150 px column, and an
  opened row's cards start at its left edge.
- **Header and set links.** On 2026-12-01, after trying the rail on a laptop,
  the owner found Check on easy to miss at the far right of the header. The
  header text also sat at different heights. The header is now two lines.
  - **First line.** A three-column grid: the title, then Check on beside it
    (a teal-edged group, with the panel's one filled button), then Close.
    Their words share one baseline. The line is 38 px whether Check on shows
    its controls, its hint or nothing. Close is pinned to the third column,
    so a hidden Check on doesn't pull it left. Under 680 px, Check on takes a
    line of its own.
  - **Second line.** The facts about the set, at full width.
  - **The footer's "Check the next 2,000"** is a plain button: pink means
    Stale in this panel.
  - **Set links.** Every other set the panel names links to its page: the
    set itself in the header when the page shows another (opened from the
    palette, or from a retrieved set), its parent, the sets in a banner
    (Default, backed out, merged, and the set merged into), the sets checked
    together, and the sets in "Newer work in". The set the page shows stays
    text (`options.pageSysId`).
  - **Building the URLs.** The engine builds each one with `setPageUrl`,
    only from a `sys_id` that passed `isSysId`: `subject.url`,
    `subject.parentUrl`, `group.sets[].url`, a row's `newerSetUrl`, and a
    banner's `parts`. A banner keeps its whole sentence as `text`. Its
    `parts` are the same sentence, with each linked set as `{ name, url }`,
    so the panel never takes a sentence apart. A set with no URL is named as
    text, in quotes where the sentence had them.
  - **Why the links are held to the top** (`vertical-align:top`): a link is
    a button, which lines up by its last line, so a wrapped name's list
    number would otherwise sit beside the second line.
  - **Not linked yet:** an opened row's "Set" fact and its "Newer version
    in" line. The row's own "Open newer set" link covers that set.

### Check on another instance

The same pattern as Prefill from another instance, and the same shared
helpers. Feature routes, never a proxy:

| Where | Message | Carries |
| --- | --- | --- |
| worker | `PREFILL_SOURCE_INSTANCES` | reused as it is: origins only |
| worker | `UPDATE_SET_REMOTE_CHECK` | an origin, up to 1,000 set ids and up to 2,000 `{ name, guid, hash }` records in; presence, per-record statuses, where-saved notes, the `guid:hash` that runs instead, whether this update's own version was there and has since been replaced, and link ids out |
| other tab, frame 0 | `UPDATE_SET_EXPORT_STATUS` | the same ids and records, and a worker-made request id, from the extension only |
| worker | `REMOTE_READ_PROGRESS` → `UPDATE_SET_LENS_PROGRESS` | the other tab's progress, relayed to the panel's top frame |
| worker | `UPDATE_SET_REMOTE_OPEN` | an origin and a `{ table, sysId }` or an update's `name`; opens one tab there |

- **Validation on both sides.** Set ids are 32-hex, guids `/^[0-9a-f]{32}$/`,
  names `/^[A-Za-z0-9_.-]{1,250}$/`, and `payload_hash` is a **signed
  decimal** (`/^-?[0-9]{1,10}$/`, a 32-bit hash, about half negative) — never
  hex. Both are kept as the exact strings read. The panel leaves out any row
  that fails, and that row's answer is Can't tell, so one odd row never sinks
  the check. The worker refuses a request that still holds a failing record or
  any field it does not take: that is a bug or a forged message.
- **The exporter builds its own seven reads**: retrieved copies by
  `remote_sys_id`, then by `origin_sys_id` (1,000 a read, newest first; a
  read that comes back full is split down to single sets, so an older set's
  copies are never crowded out and reported not found), the local sets committed copies
  point at (each id validated first), the same sys_id as a set there (clone
  lineage, not promotion), current versions 40 names a read, then, for the
  records answered `other`, their `previous` and `backedout` versions by name
  (10 names a read, 250 versions a name, 1,000 for a name read alone; no read
  starts 90 s into the export), and each record's own row in `sys_metadata` by
  `sys_update_name`, latest updated first, in the same chunks as the current
  versions. That last read only adds links,
  so it starts no read two minutes into the export: with each read held to
  30 s, the statuses still beat the worker's 180 s ceiling. It makes
  every one through `SN_UPDATE_SET_LENS_GET` from its own tab, with
  `expectedOrigin`, `requireToken` and `suppressPagination`. It never uses `snGetMany` or
  `SN_TABLE_GET`, and so beats explicitly after each read: Prefill's
  heartbeat rides on `snGetManyListeners`, which only `snGetMany` triggers.
- **The reply** holds at most 20 copies per set and 200 in all, a status per
  record by index (`runs`, `same`, `other`, `conflict`, `none`, `unknown`),
  and never a record's name. For a `same` or `other` record it also says
  when the version that runs there was saved and the set it was saved in
  (`{ on, set }`, or `{ on, from }` for an upgrade or app), as display text
  from that instance: the row then reads "runs another version, saved there
  2026-10-30 12:32:27 in Default", which is usually a change made
  there after the commit. Those notes stop at 64 KiB and cost no read: the
  version read just asks for `source`, `source_table` and `sys_created_on`
  with display values. Each record also gets the ids its links need, `{ table,
  record, version }`: its record's class and sys_id from `sys_metadata`, and
  the version's sys_id when exactly one runs there. Those stop at their own
  64 KiB, and a failed `sys_metadata` read costs only the record links. The
  reply is capped at 256 KiB and rebuilt from an allowlist in the worker,
  which drops a note on any other status and refuses an id that fails its
  pattern. A 401
  to a read sent with a token is signed out; a 403 is access, followed by
  the impersonation-state read.
- **No current version there is not absence.** The record may exist with no
  captured history, or its history may be hidden from that account, so the
  panel says "no readable current version", never "not there". Versions on
  two instances are not ordered, so "runs another version" claims nothing
  about which is newer — unless the update's own history places it (below).
- **What runs there is placed in the update's own history.** For an `other`
  record the reply also carries that version's `"guid:hash"` (`running`, by
  index, an `other` answer only, 32 KiB budget; dropped first if the whole
  reply would pass 248 KiB). The asking tab then reads, here and only for
  those rows, each update's `sys_update_xml.update_guid_history` by `sys_id`
  (20 rows a read; it reaches about 22 KB a row) and every version of its name
  (10 names a read, 250 versions a name, `sys_recorded_at` included). That
  history is `guid:hash`, newest first, across sets. Entry 0 is this capture.
  The entries after it that are saves in this set (or batch) are its own, and
  the next one is the **parent**, the version this set was built on.
  `placeThere` gives **built** (there runs the parent or its content),
  **earlier** (an earlier own save), **behind** (further back; the versions
  here between are named by set) or **diverged** (not in the history). It
  trusts the history only when the parent is also the newest `previous` or
  `current` version recorded here before this set's first save (or when there
  is no parent and none). Measured on 419 updates in 25 sets of a customer
  instance, the two agreed for 68 of the 73 that had a parent. The other five
  were three saves interleaved with another set's and two parents with no
  version here. All 249 updates with no parent had no older version here.
  One placing skips that check: an own save named exactly (guid and hash)
  before the first entry that isn't one, so only this set's (or batch's)
  saves lie between, is **earlier** whatever the parent. In a batch that is
  the newest update of a record finding an older update of the batch there;
  on a test instance's release batches 12 of the 16 such rows named a parent
  the check refused. The other 4 had a save from outside the batch between
  the two and stay unplaced.
  Entry 0 must carry this capture's hash as well as its guid (one instance
  writes one version one way). What runs there is matched by guid alone: on
  another instance the same version is often written differently. From a
  development instance to its sandbox, 28 rows ran a guid of this history
  with another hash; the sandbox's own history agreed it ran that version,
  and the payloads differed only in how they were written (a currency
  attribute, the order of related records). Requiring the hash there, as a
  review suggested, turned 9 correct teal placings and 19 correct older ones
  into "runs another version", so it was taken back out.
  Content matching (`byContent`) is refused for a version this instance
  recorded at or after this set's first save that the history doesn't name:
  that is a later change, a revert to the parent's content say, and matching
  it to the parent would call undoing it safe. It is **diverged** instead.
  Anything else, a malformed entry, a capture saved again since the run, or a
  failed read leaves the row as plain "runs another version". When every
  record there runs this set's version, its content, the parent or an earlier
  own save, a teal line says promoting replaces nothing changed there.
- **A history is commit order, not authoring order, so the safe placings
  need the other instance's word.** Committing an update prepends it to the
  record's history on that instance. A set committed after a newer one
  therefore names the newer version as its parent. On a test instance's
  release batches, checked against the development instance they came from, 7
  of 9 rows the history placed as built had once run this exact capture there.
  In 6 the newer version was committed first; in 1 a later "restore" set had
  put the old value back. So the reply also carries `moved`, by index, on an
  `other` answer only: `true` when that instance holds this update's own guid
  as a `previous` or `backedout` version (it was there and has since been
  replaced or undone), `false` when read and not, and `null` when not read (a
  failed or overfull read, or past its time limit). The worker keeps it as a
  boolean on `other` only and refuses any other type. `true` shows **Changed
  there since** whatever the placing, and such a row is never placed. **Built**
  and **earlier**, the teal ones, need `false`; without it the row keeps "runs
  another version". `moved` is dropped after `running` if the reply would pass
  248 KiB, which leaves nothing teal. One case stays open: a target that never
  had this capture, checked from a source whose sets were committed out of
  order.
- **A row its own batch replaces answers through the batch.** An update that
  a newer update of the same batch replaces (verdict `batch`, In this batch)
  is not what promoting the batch leaves, so `moved` and the placings say
  nothing true about it. In the same release batches, 165 of 273 rows with
  `moved` true were such rows, and the version that instance ran was the
  batch's own newer update: it had committed both sets, in order. So such a
  row is never placed (no read). When `running` names another row of this
  view with the same record name, guid and hash, it shows **Batch version
  there** in grey, whatever `moved` says. Otherwise `moved` true still shows
  **Changed there since**: that instance had this row's version and moved off
  it, or backed it out, to something outside the batch, and promoting the
  batch undoes that too (4 rows in those release batches). Anything else keeps
  "runs another version", and the batch's newest update for that record
  carries the answer. The grey rows count
  towards replacing nothing. Towards a match they count only when that
  update is the batch's newest for the record, its own verdict being neither
  `batch` nor `cant`. Then the line reads "every record runs this batch's
  newest update of it".
- **Links there are ids, never URLs.** `OPEN_URL` opens only the sender's own
  origin, so a row's links on the other instance go to
  `UPDATE_SET_REMOTE_OPEN` as an origin and either `{ table, sysId }` (the
  record, or the version that runs there) or the update's `name` (its version
  history, left off a row with no current version there, where the list
  would be empty). The worker checks each piece against its pattern, refuses any
  other field, builds the URL itself, and opens it only on another instance
  open in a tab in the sender's own browsing context — exactly the instances
  Check on can choose. That list is read at click time, so a worker restart
  between the check and the click costs nothing, and a closed tab answers
  `not-open`.

### Panel

The panel has no markup path: every value is set as text, and links are
buttons handing a URL the engine built from allowlisted fields to `OPEN_URL`,
same origin only. Two kinds carry no URL. **Open record** carries the
update's name, and content.js finds the record only when it is clicked, as
ServiceNow's own Show Related Record does: `sys_metadata` by
`sys_update_name`, latest updated first. Data added to a set is outside
`sys_metadata`, so a `<table>_<sys_id>` name is tried next and opened only
once a read finds that row. A link on the other instance carries an origin
and ids for `UPDATE_SET_REMOTE_OPEN`. A link that can't open says why
beside the row's links for six seconds. Because the links are buttons, a
middle-click arrives as `auxclick` (button 1), never `click`: the panel takes
it, and a Ctrl/Cmd-click, as "open behind" and passes `{ background: true }`
to the callback. content.js adds `background: true` to `OPEN_URL` or
`UPDATE_SET_REMOTE_OPEN` only then, and the worker (which accepts only a
boolean there) opens the tab with `active: false` in the same place. A middle
press is `preventDefault`ed on `mousedown` so Windows' autoscroll never
starts. The links that change the panel (Other sets holding it, and Version
Lens's Check this set) ignore a middle-click. Version Lens's panel does the
same.

The panel draws snapshots from the engine's session and owns only how they
are looked at. It opens on Needs attention (Stale and Can't tell) when there
is any, draws 100 rows at a time, counts each verdict on its filter chip,
badges each verdict in colour with its
word, shows details for Stale and Can't tell, and puts the other instance's
answer on a row only where it differs; that instance's links show on any
opened row once a check has finished. Success is said, not left to the
counts: a run with every update read, no Stale or Can't tell row and no
warning banner says nothing needs attention, and a check where every record
compared runs this set's version says the instance matches ("so far" while
some updates weren't compared). A difference is said in amber: the check's
count line, the row's note, a second badge on the row, and a **Differs on**
filter chip that lapses with the check. Same content there stays grey,
because the content matches, and a version this set was built on (Previous
version there, Earlier save there) is teal, because promoting moves it
forward. Changed there since, where that instance had this set's version and
has replaced it, is amber like every other difference. Batch version there,
on a row its batch replaces where that instance runs another update of the
same batch, is grey like same content. A run is bound to its panel:
closing it, opening another, or choosing another instance drops late results.
A check answers for the rows it was sent, so switching the batch or checking
the next 2,000 clears it too, and drops an answer still on its way. Enter
and Space on a link inside a row belong to the link, never the row's
fold. **Copy summary** holds counts only. An opened row also offers **Other
sets holding it**, which closes this panel and opens Version Lens on that
update's name.

An opened row is two cards, one per instance, each a `role="group"` headed
by the instance's name in bold and its role ("this instance", "checked
instance"), and edged in its verdict's colour: pink Stale, amber Can't tell
or a difference there, teal where promoting replaces nothing made there
(this set's version, Previous version, Earlier save), grey otherwise. They sit
side by side where two fit (300 px each) and stack where they don't; before
a check, this instance's card stands alone at reading width. The cards take
their words in pieces, not by parsing sentences. A presented row carries
`explain` (its text without the verdict word) and `newerSave` (`by`, `on`,
`committedHere`), so the card says "Stale." in colour, then why, then the
facts: the child set, "Read from the retrieved copy", and when and by whom the
newer version was saved. `remoteView` returns `parts` beside `perRow`, keyed
the same, built from the same pieces as each sentence: `say`, `notes`
("already stale here", "matched by content"), `saved` (`on` plus `set` or
`from`) and `then` (what promoting would do). Only `parts` has an entry,
kind `runs`, for a row that matches there, so a matching row's card says so
in teal while `perRow`, and the Differs on filter, stay as they were. This
instance's name comes from content.js (`here`, the host's first label, as
Check on names the other). A closed row keeps one line: its child set beside
its name, and where it differs there, the instance's name in bold and what
it runs. In a narrow panel the type and action move into the opened row.

What opens and folds a row is its head (the row's line, and a closed row's
note), the `role="button"` with `aria-expanded` and `aria-controls` naming
the detail. The cards are the head's sibling: inside a button their links and
labelled facts would be flattened for a screen reader, and selecting a set
name to copy it would fold the row. A link that can't open is said beside the
row and read out once by the panel's single live region (`role="status"`,
visually hidden), which no repaint replaces; a region created already filled,
as the row's note is on every paint, is often not announced. A row past the
2,000 a check sends gets a grey **Not compared there** badge and card (a
`parts` entry of kind `unsent`, never in `perRow`, so never a difference),
rather than looking like a row that matches. content.js draws the answer
inside a try: one that can't be drawn shows the "wasn't in the expected
shape" error instead of leaving the panel busy with Check disabled.

## Version Lens

Version Lens is record-centric where Update Set Lens is set-centric: from one
configuration record it lists every update set on this instance that captured
it, says whether two or more open sets hold different versions, and says which
version runs now. It writes nothing. `version_lens.js` is the DOM-free engine
and `version_lens_ui.js` the panel. `INJECT_VERSION_LENS` injects
`update_set_lens.js`, `version_lens.js` and `version_lens_ui.js`, in that
order, because the engine reads through Update Set Lens's `readTable` and
classifies each capture with its unchanged `classifyRows`; Update Set Lens's
panel is injected only when **Check this set** opens it. None of them is in
`manifest.json`.

### Identity: from the record to its update name

A record's identity in update history is `sys_update_xml.name`, which equals
`sys_update_version.name` and the record's own `sys_metadata.sys_update_name`.
The rule is to use the name ServiceNow stored, and to fall back only to a name
that is then **read back** as a customer capture or a version. A name is never
parsed to find a record: `sys_ui_form_sections_<id>` names no table.

- **Metadata records**, every class: one `sys_metadata` read by `sys_id`,
  checked in code. The class it returns wins over a parent-table URL. A blank
  `sys_class_name` is a field this account can't read, so it is Can't identify
  unless the page names the table. When `sys_metadata` is refused or its class
  blank, the page's table is read for the class and `<class>_<sys_id>` is
  tried; if no update has that name it is Can't identify, worded as the
  denial, never "Not tracked": the record's stored name may be composite.
- **A blank stored name** (translations, baseline dictionary, list and view
  rows): `sys_dictionary_<table>_<element>` for a dictionary entry (`_null` for
  a collection), then `<class>_<sys_id>`, each accepted only once read back.
- **Outside `sys_metadata`**: a choice composes `sys_choice_<table>_<element>`;
  a layout child (`sys_ui_element`, `sys_ui_form_section`,
  `sys_ui_list_element`, `sys_ui_related_list_entry`) is captured with its
  parent and says which to open; any other table's record is
  `<sys_class_name>_<sys_id>`, read from that table first because a URL can
  name a parent table such as `task`.
- **Typed input**: a link to this instance takes the page's road; a bare
  `sys_id` is tried as a record, an update, a version and a deleted record
  (`sys_metadata_delete.sys_metadata`), in that order; a name is accepted only
  once it exists. Every accepted name takes the server's spelling, because
  `name=` folds case and trailing spaces but the version read compares names
  exactly. **Never** `nameLIKE`, `nameENDSWITH` or `nameSTARTSWITH`: each is a
  table scan of about five seconds.

### Which sets compete

One capture read, `name=<n>^category=customer^ORDERBYDESCsys_updated_on`,
201 rows with `X-Total-Count`. Each returned row is a capture in a local set,
a copy loaded here from another instance (no `update_set`, a 32-hex
`remote_update_set`: counted in one line, not listed), or **unplaced**: the
server matched the name and category, so a row with either blank, or with both
set references blank, is a field this account can't read. An unplaced row
makes the run Partial and rules out "No update captured it". A row naming
another record or category means a condition was ignored, and a count above
the rows read under the 200 cap means rows were hidden by a row-level ACL;
either way the list is not trusted as complete.

Only **open named sets** compete: `state=in progress` and not Default. A
Default set is listed with its own amber line when it holds what runs; Ignore
and complete sets are history here, and only **Check on** can say whether a
complete set was promoted. A merged set competes only while still in progress.
Each open set is compared by its newest capture, which is what it would
promote. Two or more open sets whose `payload_hash` values are all equal and
non-blank are **No competing versions** — either order promotes the same
content — and a blank fingerprint is never equal to anything.

### Reads and the shared route

Every read goes through `SN_UPDATE_SET_LENS_GET` via `readTable`, so each is
held to 30 s, carries `suppressPagination`, and is refused if it is keyed by
guid or hash or names `payload`. Sets are read by explicit `sys_idIN`, 80 a
read, with `completed_on`, the one column added to Update Set Lens's set
fields; `classifyRows` reads the running version's set itself when no capture
holds it, and the "Runs here" line takes it from the same map. With no
capture, one current-version read and, when it names a set, one set read. No
dot-walk anywhere: a misspelt one is silently ignored.

Step one of the build changed Update Set Lens only additively: more exports,
`completed_on` and `completedOn`, and a `current` field beside `classifyRows`'
rows.

### Check on, and the shared slot

The same `UPDATE_SET_REMOTE_CHECK` route and exporter, unchanged: the set ids
are the captures' non-Default sets (Default ones only when nothing else, the
running version's set when there is no capture), and the records are the
version that runs here, then each capture, as `{ name, guid, hash }` that may
share one name. The exporter answers by index. When the running version is
missing or fails its pattern, the newest capture stands in and the answer
names it.

**What promoting the running version would do there.** When index 0 is the
running version and the answer is `other`, the request's `subject` (built in
this tab and never sent) is the one capture holding that version: the only
row with its guid and hash, verdict Current, in an open or complete set. A
Default or ignored set promotes nothing; a merged set no longer in progress
has handed its captures on; an unreadable set can't be named; two rows with
the version give no one set. None of them, nor the newest-capture stand-in,
is placed. A merged set still in progress is open here, as everywhere in
Version Lens, and is placed. The row may sit in another set than the one the
version names (`savedIn`), as a capture moved after it was saved would if its
versions keep their source (not yet checked on an instance). That set's
versions are then its own earlier saves, so both sets go to `placeRemote` as a
batch scope (its `batch` mark is unused); otherwise an earlier save in the old
set would read as a change it is missing.
`session.placeRemote` hands that one row, a copy of the
sets read, and index 0 of `content`, `running` and `moved` to Update Set
Lens's own `placeRemote`, unchanged, so every rule above holds: the history
read by `sys_id` (here a single row, so its 22 KB costs nothing), every
version of the name, any set between that the panel hasn't read (into the
copy, so the panel's counts never change), the parent cross-check, matching by
guid there, and **built** and **earlier** only on `moved` false. `moved` true
says the instance had this version and changed it since, and is never placed.
The open case above applies unchanged: checked from an instance that committed
an older set after a newer one, a target that runs the newer version and never
had the older one gets the teal line, and the panel's "runs another version:
the one in …" line under it names the newer set. A guard on the captures'
Last saved (withhold teal when the capture running there was saved after the
one running here) was measured and dropped: on an instance that receives sets
by commit, every capture of a committed set carries that commit's own time,
one timestamp for the whole set, just after its versions were recorded. Of 155
sampled from 40 committed sets, none kept the time it was written; so Last
saved there is commit order, the same order as the history, and the guard
would never fire where it is needed. The
answer's first line then says what promoting the subject's set does: teal
"replaces nothing changed" (and the "runs another version" line under it turns
grey, as Update Set Lens counts it), amber "runs an older version, missing…"
naming the sets between, amber "isn't in this update's history", or amber
"had the version that runs here and has since changed it". An unplaced answer
keeps today's lines. The copy line adds the placing's words, which name
nothing. content.js shows "Finding what … runs in this update's history…"
only once a read starts, treats a failed placing as unplaced, and draws the
answer inside a try, as Update Set Lens does.

Progress from the other tab arrives as `UPDATE_SET_LENS_PROGRESS`,
which content.js hands to the panel whose check is running: a slot `{ kind,
ui, token, remoteToken }` that a check claims when it starts and a panel
releases on close only when both its ui and its token match, because the two
panels number their runs separately.

### Panel

The same conventions as Update Set Lens: no markup path, same-origin links
through `OPEN_URL`, links on the other instance through
`UPDATE_SET_REMOTE_OPEN`, Enter and Space on a link belong to the link. One
headline, then a collision's sub-lines, the amber attention lines (an open set
holding a version that no longer runs here, the running version in a Default
set, an open set that can't be told, the running version in an ignored set),
"Runs here", and count badges that filter the rows. A tick shows only on No
competing sets or No competing versions with no attention line, no Partial
banner, every capture and set read, and the versions read; anything partial
says "so far". Rows are grouped open, complete, Default, Ignore, merged and
can't read, and the count badges keep that order. Default sets come after
the history because they are never promoted and Check on never looks for
them; when one holds the version that runs here, the amber line and Runs here
say so at the top. Open rows are always expanded. **Check this set** closes the
panel and opens Update Set Lens on the set object already read. **Copy
summary** holds counts and the verdict's words only.

The rows sit under one sticky column header and share its grid template, with
fixed tracks so each column lines up down the list: the set, Last saved (the
capture's `sys_updated_on` display value and `sys_updated_by`, the same facts
as an opened row's card begins with), the set's state and the verdict. A finished
check adds the instance's column from `perRow`: a badge for the set's state
there (an id to style by and a word, from `collisionRemoteView`), **Runs
there** for `runs` and **Runs same content** for `same`, and "Not checked" for
a Default set or one past the request's cap. The same states, counted, come
back as `tally` and show as badges under the check's lines; the copy line is
unchanged. The header is `aria-hidden`; each cell carries its column's name as
visually hidden text. Narrower panels drop the state column first (the group
heading says it), then Last saved and the instance's column, which an opened
row still spells out.

An opened row is two cards, one per instance, built and styled as Update Set
Lens's: each a `role="group"` headed by the instance's name in bold (`here`
from content.js, the host's first label) and its role, edged in its colour,
side by side where two fit and alone at reading width before a check. Only
the row's head is the `role="button"`, with `aria-expanded` and
`aria-controls`; the cards are its sibling, and focus stays on the head
through the repaint. A link that can't open is said beside its row and read
out once by the panel's single live region. A link under the check's lines is
the exception: its note is drawn inside the check's answer, which is a live
region already, so the panel's own region stays quiet for it.

The cards take their words in pieces. `rowFor` passes on Update Set Lens's
`explain` and `newerSave` from `classifyRows`, and hands each fact on its own
(`savedOn`, `savedBy`, `action`, `firstCaptured`, `completedOn`, `batchName`,
`mergedIntoName`, `captureScope`, `committedHere`); there is no sentence of
facts to take apart. A batch or merge target whose name this account can't
read is "another set". Update Set Lens's `flags` describe a Stale row's newer
set (its state, and whether it was committed here from another instance).
In that panel every row is in one set, so the flags can't be misread. Here
each row is a set of its own, so the newer set's state becomes `newerSet`
(`state`, `isDefault`) on Stale rows only. "Committed here" is left to the
newer save's own label, and only the flags about the version stay ("matched
by content", "Revert"). This instance's card says the verdict in its colour
(pink Stale, amber Can't tell, grey otherwise), why, the facts (a Default
newer set in amber), notes and the row's links. `collisionRemoteView` returns `parts` beside `perRow`,
keyed the same, and `perRow` and the column are unchanged. Each part may carry
`set` (the set's state there: its id, and `presenceText` with a capital) and,
for a row that has one, what runs there: `kind`, `say`, `notes`, `saved`,
`then`. A capture whose version or content runs there is `runs` (teal) or
`same` (grey). The capture holding the version that runs here (the request's
`subject`, never the newest-capture stand-in) takes index 0's answer, as the
check's first lines do. When that instance runs another version, the placing
gives its kind, in Update Set Lens's words: `built` and `earlier` in teal,
with "Promoting this set replaces nothing changed there". `behind`,
`diverged` and `moved` are amber, each with what promoting does. An unplaced
answer is amber "Runs another version" with no promise. No other row's card
says what runs there, because another version there is the record's answer,
not that capture's. A capture whose name, guid or hash fails its pattern is
never sent, so its card says in amber that it can't be told, as Update Set
Lens says. A card with only the set's state is grey, or amber when the set
was backed out there or couldn't be told; that state is amber as a fact too,
under a teal answer. A Default set's row, or one the check didn't reach, says
"Not checked" and why. A Default set is never looked for, so its row carries
no part.

## Debug Timeline

Debug Timeline is a best-effort, single-page interaction recorder for public
`g_form` calls, native field events, GlideAjax timing, and JavaScript errors. It
does not promise named Client Script or UI Policy attribution.

MAIN-world patches must be reversible. Traces stay capped and redact fields or
parameters whose names indicate secrets. GlideAjax is patched at `getXML`,
`getXMLWait`, and `getXMLAnswer`; the last may return a plain answer string and
does not reliably delegate to `getXML`.

When delegation does occur, the per-instance `glideAjaxOwnedElsewhere` flag
keeps the inner call silent so one request is not recorded twice. Frame
discovery uses the shared announced frame IDs because injecting into every
frame can hang on `about:blank` helper frames.

The results panel shows one row per GlideAjax call. An asynchronous call's
completion carries `details.startId`, the `id` of the start event it answers;
ids are unique within one frame's recording, so the panel pairs on `frameId`
plus that id. Never pair by Script Include and method: concurrent calls to one
processor are identical by name and answer in any order. An answered start is
left out; the finished row shows when the call was sent and the start's call
stack, because a completion is recorded in its callback and carries no useful
stack of its own. A start with no paired completion keeps its own row, as does
every start in a trace from a recorder that predates the link. `getXMLWait`
records no start, so its completion carries no link.

The panel also leaves out a `setValue` the recorder marked `noValueChange`, and
a repeat of the same `hideFieldMsg`, `setMandatory`, `setVisible`,
`setDisplay`, `setReadOnly` or `setDisabled` call with the same arguments within
5 seconds of the previous one on that field (the first stays). There is no
toggle to show them: the owner judged a "show hidden rows" switch more
confusing than useful. The recorder still captures them. The panel's event
count and the copied trace both cover only what is shown, and the copy prints a
finished call's "Sent" time and its start's stack in place of the start.

## Code Search

Code Search performs read-only searches across a registry of Table API source
adapters and, where installed, ServiceNow's own Code Search endpoint. It accepts
a case-insensitive substring, one quoted phrase, and `table:` scope for targeted
retries. Regex is intentionally refused because a literal server prefilter
cannot soundly cover optional or alternative matches.

Only a query-safe anchor enters the encoded server query. Every returned field
must be verified against the original term before rendering: ServiceNow can
silently ignore an invalid queried field and return unrelated rows.

The source capability probe follows `sys_db_object.super_class` because fields
exposed by child tables may be defined on parents. Probe failure means unknown,
not absent. Parent adapters can declare an exact class to avoid duplicate child
rows. All instance text is rendered as text, never instance-provided HTML, and
sensitive-named hits are redacted.

Requests use one token-bearing frame, concurrency four, a 20-second source
timeout, and a 50-row per-source cap. The engine and UI are injected lazily and
remain absent from `manifest.json`.

### Instance Code Search endpoint

Several defensive rules are required:

- Send `table` scope only for tables in the discovered coverage map. The
  endpoint can ignore unsupported table scope and return an unscoped search.
  Validate the concrete record types returned.
- Treat 500 raw hits as saturation. The endpoint has no reliable truncation
  flag, and one record type can consume the cap, so retry covered tables through
  the bounded pool.
- `lineMatches` contains context lines. Produce snippets only from lines that
  contain the term, use its plain `context`, and never render pre-escaped HTML.
- File hits under their concrete class because the endpoint follows table
  inheritance and can return child records under a parent record type.

Capability probes and coverage maps cache per origin for seven days. The
"Recheck what code search can reach" command refreshes both and reports a diff
against valid cached data. A failed refresh is not a change and must not destroy
the previous usable map.

Coverage is tracked per `table.field` from `sn_codesearch_table`. Skip a Table
API adapter only when the endpoint searched that table without saturation and
covers every field the adapter reads. An `additional_filter` means partial
coverage, so retain the adapter. Never assume completeness from the endpoint's
presence alone.

## DOM persistence

Classic-form toggles reapply after rerenders through the toggle-persistence
`MutationObserver` in `content.js`. Disconnect it while reapplication mutates
the DOM, debounce rerender bursts, and gate full teardown/rescan with a cheap
staleness check.

Workspace forms remain intentionally excluded. Their fields require walking
elements through nested shadow roots and are a separate roadmap item.
