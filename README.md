# GlideLens

A lens on ServiceNow forms, catalogs and code: code search, catalog debugging,
translation inheritance, form tracing. A Manifest V3 Chrome extension in plain
JavaScript, with zero runtime dependencies and zero build step.

[![Add to Chrome](https://img.shields.io/badge/Add_to_Chrome-1f9c92?style=for-the-badge)](https://chromewebstore.google.com/detail/glidelens/bgjopdljfdgoamplbodfdaacjbgiopck)&nbsp;&nbsp;&nbsp;[![Add to Edge](https://img.shields.io/badge/Add_to_Edge-1f9c92?style=for-the-badge)](https://microsoftedge.microsoft.com/addons/detail/glidelens/aoohpfoblgnnciiiplppjkjabhjgaghj)

Rather look before installing? The tour runs a real command palette and shows
every panel in place — this README stays the reference, the site is the
walkthrough.

[![See what it does](https://img.shields.io/badge/See_what_it_does-1f9c92?style=for-the-badge)](https://rushipatel92.github.io/GlideLens/)

![The GlideLens command palette open over a new incident form: a search box, then the Tools commands (Translation Lens, Debug Timeline, Code Search, Impersonate, Search Sources, Update Set Lens) and the Record commands, each with a one-line description of what it does.](docs/shots/command-palette.png)

*Press `\` on any ServiceNow page: every GlideLens tool, one keystroke away.*

## What it does

- Instance info at a glance in the toolbar popup.
- A `\` **command palette** on any ServiceNow tab for navigation, record
  helpers, and toggles — short labels with a description beside each one, both
  searchable, keyboard-driven, and with one command favouritable to the top.
- **Record Lens**: read-only record search by table, using verified summary
  fields or an exact `sys_id` without downloading whole records, narrowed by up
  to three exact filters on reference and choice fields, with the columns you
  choose in each result. Star the tables you use on an instance to have them,
  and their search fields, filter fields and columns, ready when it opens.
- Read-only **code search** across everyday scripts and configuration source
  the platform's own code search commonly misses.
- **Translation Lens**: a read-only report of which translations a form or
  catalog item is missing, and where each one would go — plus the text in its
  client scripts that never asked to be translated at all.
- **Translation Assistant**: hands a catalog item's untranslated text to your
  own AI tool as one JSON file, then fills the reply back into ServiceNow's
  Localization Framework comparison page for you to review and publish.
- A best-effort **Debug Timeline** recorder for `g_form` calls, field events,
  GlideAjax and JavaScript errors — GlideAjax rows show the Script Include,
  method, parameters and decoded response, so you don't go digging in the
  Network tab.
- **Impersonate**: find someone to test as by **role** — "who holds
  `catalog_admin`?" — or by **group**, as well as by name, user ID, email or
  title, with a direct-or-inherited badge on each role holder. Inactive,
  locked-out and web-service-only accounts are never offered, and nothing
  happens without an explicit confirmation. ServiceNow audits impersonation
  itself.
- **Update Set Lens**: before you promote an update set, see which of its
  updates are no longer the version this instance runs, and where the newer
  one is — then check, on another instance open in your browser, whether the
  set got there and whether that instance runs the same versions, or the ones
  this set was built on, so promoting it overwrites nothing made there. Type a
  story number to check that story's separate sets together, with the order
  to commit them in. Read-only on both.
- **Version Lens**: from one record — a business rule, script include, UI
  policy, catalog item, translation, dictionary entry — see which update sets
  captured it, who saved it there and when, whether two open sets hold
  different versions of it, and which version runs now — then check another
  instance, and whether promoting the version that runs here would overwrite
  anything changed there. Read-only.

---

## Install

**[Add GlideLens to Chrome](https://chromewebstore.google.com/detail/glidelens/bgjopdljfdgoamplbodfdaacjbgiopck)** ·
**[Add GlideLens to Edge](https://microsoftedge.microsoft.com/addons/detail/glidelens/aoohpfoblgnnciiiplppjkjabhjgaghj)**

That is the whole install. Your browser keeps it up to date on its own, so
there is nothing to re-download when a new version ships. It is the same
package on both stores — Edge is Chromium-based and runs the extension
unchanged.

**Chrome 111 or newer** (Edge 111 or newer), released March 2023. The panels
colour themselves with CSS `color-mix()`, which nothing older understands — on
an earlier build the panels open but parts of them are unreadable rather than
merely plain. The manifest declares this floor, so the browser refuses to
install rather than leaving you to discover it.

Once it is installed, click the puzzle-piece **Extensions** icon in the toolbar
and pin **GlideLens** so its icon stays visible. Then open any ServiceNow tab
and press `\`.

## Install from the repository zip instead

You do not need this if you installed from the store. It is here for running the
code you can read — a fork, an unreleased `main`, or an environment where the
Chrome Web Store is blocked. You load the extension "unpacked" from a folder on
your PC, and you update it by hand.

### 1. Download the zip

1. Open the repository page: <https://github.com/RushiPatel92/GlideLens>
2. Click the green **Code** button near the top of the file list.
3. Choose **Download ZIP**. Your browser saves something like
   `GlideLens-main.zip` to your Downloads folder.

   Direct link:
   <https://github.com/RushiPatel92/GlideLens/archive/refs/heads/main.zip>

### 2. Extract it to a permanent location

Your browser loads the extension **from the folder, not the zip**, and it
re-reads that folder every time the browser starts. So put it somewhere stable
that you won't delete or move — **do not leave it in Downloads or a temp
folder.**

A good home on Windows is a dedicated folder in your user profile, for example:

```
C:\Users\<you>\BrowserExtensions\GlideLens
```

To extract:

1. Right-click the downloaded `.zip` → **Extract All…**
2. Set the destination to your permanent folder (e.g.
   `C:\Users\<you>\BrowserExtensions\`) and extract.
3. Open the extracted folder. GitHub zips wrap everything in an inner folder
   (e.g. `GlideLens-main`). Make sure you can see
   **`manifest.json`** directly inside the folder you plan to load — that file
   must sit at the top level of the folder you point the browser at.

> Tip: if the folder you extracted contains a single sub-folder and that
> sub-folder holds `manifest.json`, load the sub-folder.

### 3. Load it in your browser

1. Go to `chrome://extensions` (on Edge: `edge://extensions`) by pasting it into
   the address bar.
2. Turn on **Developer mode** — top-right in Chrome, bottom-left in Edge.
3. Click **Load unpacked**.
4. Browse to the folder that contains `manifest.json` and click **Select
   Folder**.
5. "GlideLens" now appears as a card in your extensions list.

### 4. Pin it (optional but recommended)

Click the puzzle-piece **Extensions** icon in the toolbar, then the pin next to
**GlideLens** so its icon stays visible.

### Updating an unpacked copy

The store copy updates itself; this one does not.

1. Download and extract the new zip **into the same folder**, replacing the old
   files (or extract fresh and re-point the browser at the new folder).
2. Go to `chrome://extensions` (or `edge://extensions`) and click the **reload**
   (↻) icon on the GlideLens card.
3. Refresh any open ServiceNow tab so the updated content script loads.

The version shown on the extension card matches the one in
[`manifest.json`](manifest.json); [CHANGELOG.md](CHANGELOG.md) lists what
changed in each release.

### Troubleshooting

- **"Manifest file is missing or unreadable"** — you pointed the browser at the
  wrong folder. Select the folder that directly contains `manifest.json`.
- **Icon/popup does nothing on a page** — the extension only activates on
  `*.service-now.com` URLs. Open a ServiceNow instance first.
- **Toggles or badges disappeared after the form changed** — on classic forms
  they re-apply themselves within a moment. On Workspace forms they don't yet;
  run the toggle again.

---

## Using the extension

### Keyboard shortcuts

| Shortcut | What it does |
| --- | --- |
| `Ctrl+Shift+K` (`Cmd+Shift+K` on Mac) | Open the toolbar popup |
| `\` (backslash) | Open the command palette on the current ServiceNow tab |
| `Alt`+double-click | Toggle the Variable Insight marks on a Service Portal catalog form |

If a shortcut does nothing, another browser feature may have claimed it — rebind
it at `chrome://extensions/shortcuts` (or `edge://extensions/shortcuts`).

The popup shows detected instance information. Almost all actions live in the
`\` command palette.

Every command has a short **label** and a one-line **description**, and typing
matches both — `Code Search` and `configuration` reach the same command, so you
do not have to remember which word the command was named after. A label match
ranks above a description match, so typing a command's name always selects that
command. Commands are grouped in a fixed order: Favorite, Tools, Record,
Catalog, Navigate, Dev Links; the group holding the best match leads.

| Key | In the palette |
| --- | --- |
| Typing | Filters on label, description, and each command's keywords; label matches rank first |
| `Up` / `Down` | Move the selection; the active command's description expands to two lines without the row changing height |
| `Enter` | Run the active command, or open its inline input if it needs an argument |
| `Tab` / `Shift+Tab` | Cycle the palette's own controls — focus stays inside the palette while it is open |
| `Esc` | Close the palette and return focus to wherever it was before you opened it (in an inline input, `Esc` returns to the command list) |

The `☆` button beside the active command **favourites** it. A favourited
command appears once at the top of the palette, in its own **Favorite** group,
whenever the search box is empty. Debug Timeline keeps its favourite through
Start and Stop — the two states share one stored key, so the favourite does not
vanish the moment you start recording. Only one command can be favourited at a
time; pressing the button again clears it.

Commands that open something — a record, a list, a Dev Link — open the new tab
**immediately to the right of the ServiceNow tab you ran the command from**, in
that tab's own window, rather than appending it to the end of whichever window
is currently active.

Some commands accept an argument in an inline input field; the field is labelled
with what it expects and is rebuilt each time, so a label or placeholder never
carries over from the command you looked at before.

Admin commands are listed only for accounts that can use them. Update Set
Lens, Version Lens, Customer Updates, Playbook Updates, Playbooks, Search
Sources and the Dev Links appear only when your session can read ServiceNow's
update history, which a stock instance opens to admins only. The palette asks
once per page, the first time you open it, and shows **Checking this account's
access…** until it knows; an `Enter` pressed meanwhile runs once the list
appears. If the answer takes longer than a second and a half, the full list is
shown, and only a refusal removes them. Impersonating from the same tab updates
the list; a change of account made in another tab shows after you reload.

### Command palette commands

The **Command** column is the label as it appears in the palette; the *italic*
line is the description shown beside it.

**Tools**

| Command | Description |
| --- | --- |
| Translation Lens | *Audit translations on this form.* A read-only report of which labels, choices, catalog text and messages have a translation in each active language, with every gap linking to the record that would hold it. A separate **Hardcoded text** group lists wording written straight into the surface's client scripts and UI policies instead of being requested with `getMessage`, naming the script and line; it has no translation record to be missing, so it is a review list and is counted apart from every score — but the score is flagged while any exists, and a finding that names its field is shown on that field's own row, so a label translated in every language that a script overwrites at runtime is no longer reported as complete. Works on a classic form, a catalog item's definition form and a Service Portal catalog item; on a Workspace record it offers a link to the record's classic form to run there. |
| Debug Timeline | *Start recording form activity, GlideAjax calls, and errors* — and, while it is recording, *Stop recording and view captured activity.* Records a single page's `g_form` calls, native field events, GlideAjax and JavaScript errors, then opens a filterable results panel. Each GlideAjax call is one row: the finished row expands to its Script Include, method, when it was sent, parameters, decoded response and the call stack it was sent from, so a call can be read without the Network tab; a call with no answer shows as its start. Rows that add nothing are left out: a `setValue` that set the value already there, and the same show, hide, mandatory or read-only call repeated within 5 seconds. Names that look like secrets are redacted. Best-effort; does not promise named Client Script / UI Policy attribution. |
| Code Search | *Search verified code and configuration…* Searches all 14 Table API sources for plain text or a `"quoted phrase"`, including Script Includes, Business Rules, Client Scripts, reference qualifiers, catalog variables, transform logic, record producers, UI Actions, Script Actions, and Scripted REST operations. Results are read-only and open the owning platform record. |
| Impersonate | *Find a user by identity, role or group and start impersonation.* Searches `sys_user` by name, user ID, email, title or exact `sys_id`, by a filterable field discovered from your instance's own dictionary, by **role** or by **group** — including either one alone, so "who holds `catalog_admin`?" or "who is in this group?" is answerable without knowing a name first. Role membership comes from the effective membership table, so grants that arrive through a group or through role containment are included, and each holder is badged **Direct role** or **Inherited role**. Group membership is the group's direct members, as its Group Members list shows them. Inactive, locked-out and web-service-only accounts are never listed, because impersonating one can end your own session. A typed name searches once you pause. When the panel opens, it lists the people you recently impersonated, from ServiceNow's own list, and checks each one like a search result. Each person is one line under a column header; their name opens the user record in a new tab. A result's **Impersonate** button opens a confirmation rather than acting, and the confirmation lists the roles the person was assigned, directly or through a group, with the roles bundled inside those one click away; **Stop impersonating** returns you to the account you started from, going through ServiceNow's classic impersonation dialog when the usual way back is refused. ServiceNow records impersonation in its own audit log. |
| Search Sources | *Refresh available Code Search sources.* Re-reads this instance's search-group configuration and field definitions instead of waiting for the weekly cache to expire. Reports what changed. |
| Update Set Lens | *Check an update set for stale updates and where it has moved…* On an update set's form it opens on that set; anywhere else it asks for a set's name, `sys_id` or link. Each customer update is reported as **Stale** (a newer version from another set, an upgrade or an app install now runs here, named with who recorded it and when), **Can't tell** (with the reason), **Same content**, **In this batch** (**In these sets** for sets checked together) or **Current**. Type a story number to list that story's sets and check them together, with the order to commit them in. **Check on** compares the set with another instance open in your browser. Read-only on both instances. |

#### Code Search

Open the palette, choose **Code Search**, and enter at least three letters,
digits, or underscores from the text you want to find. Matching is
case-insensitive. Examples:

```text
GlideRecord
"current.assignment_group"
table:sys_dictionary AutoResolutionRefQualifier
```

An ordinary search always covers every supported source. Use `table:<name>`
only to retry one concrete ServiceNow table after a broad search reports that
source as capped or slow. A table-scoped results panel displays the scope
prominently so it cannot be mistaken for a complete search.

Where the instance has ServiceNow's own Code Search available, that index is
used first and the Table API sources fill in what it does not reach — which is
most of the reason this feature exists. Its search groups are configured per
field, so, for example, UI Action **conditions** are indexed nowhere and are
found only by the fallback. Nothing needs configuring for this: the extension
reads the instance's existing search groups, and searches work the same way on
an instance without the index, only slower.

The results panel groups verified matches by source and shows the matching
field, line-numbered snippets, and a link to each record or the matching set as
a platform list. Its **Source status** drawer distinguishes no matches from
access denied, unavailable, timed out, or capped sources, says when the
instance's own index was not consulted, and marks any source it stood in for as
skipped — so a partial search does not look complete. A filter box narrows the
results already loaded.

What the instance can search is read once and cached for a week, so adding a
table to a search group — or a new field appearing — would otherwise take up to
seven days to show up in results. **Search Sources** re-reads both
immediately and says what moved: tables added, removed or re-tuned, the
index appearing or disappearing, or nothing at all.

Code search is read-only: it performs same-instance GETs and never
runs or edits what it finds. It does not support regular expressions. Searches
are capped at 50 records per source; refine the text or use `table:<name>` to
retry that source when it reports **Capped**.

#### Update Set Lens

Open the palette on an update set's form and choose **Update Set Lens**; it
opens on that set. A retrieved set's form opens on the local set it was
committed into, or, when it is not committed here, says where it stands
(loaded, previewed, backed out) with links to ServiceNow's own form and
preview problems. Anywhere else, type the set's name, its `sys_id`, or paste
its link. Matching sets are listed under the input as you type, with Default
sets marked and last, and nothing opens until you pick one. When exactly one
set has that name, Enter opens it.

The panel opens on the rows that need attention:

- **Stale** — the version this instance runs came later, from another set
  (named, with its state: in progress, Default, Ignore), from an upgrade or
  from an application install. Deletes, re-creations and reverts are worded as
  such. A row is called Stale only when this set's own version was loaded here
  and later replaced, so an update skipped at commit is never reported as
  replaced by an older one.
- **Can't tell** — the version history is missing, unreadable or contradicts
  the update, with the reason on the row. Use **Version history** or the
  update's own **Compare to Current**.

The rest are **Same content** (the same content runs, versioned under another
set), **In this batch** (a newer version in a sibling set of the same batch)
and **Current**. The counts on the filter chips are filters, and a finished run with no
Stale or Can't tell row says nothing needs attention. A batch parent that holds no
updates itself checks its child sets, nested ones included, which you can
switch off. A run checks up to 2,000 updates and offers **Check the next
2,000**. Only captured changes are compared: a change made without an update
set capturing it has no version to compare. An opened row shows a card for
this instance, headed by its name: the verdict and why, the facts behind it
(the child set, when and by whom a newer version was saved) and links to the
update, its **record** (found the way ServiceNow's own Show Related Record
finds it) and its version history.

**Sets checked together.** A story's work often sits in separate sets named
for it ("… V1", "V2", "V3") rather than in a batch. Type the story number
(letters then digits, such as `STRY0012345`) and its sets are listed oldest
first with tick boxes, the in-progress and complete ones already ticked;
**Check the N ticked sets together** checks them as one. Any list of sets
offers the tick boxes, and a set's own panel offers **Also check the other
sets for** its story when its name holds a story number. A newer version in
one of the ticked sets is **In these sets**, not Stale; a newer version
anywhere else is still Stale. Separate sets are committed one by one, so the
set holding a record's newest version has to go last. The panel lists the
sets in the order to commit them: the order they were created, unless a
record needs otherwise (a set saved again after a later one), when the line
turns amber and names the move by the sets' numbers in the list. When neither
set holds the version that runs here (another story changed the record
since), a set with the same content as the version that runs goes last if
it saved it last, and otherwise the two go in the order their own versions
were saved here. Where that can't be told — one set's version was backed out
here, or never loaded, another set put an older content back, or two such
records ask for opposite orders — each of the record's rows says why, and the
panel says how many records it couldn't place, with **Show them** to list
those rows, instead of saying the order doesn't matter. If no order works, it says so:
make them one batch, which commits only the newest version of each record.
Read the order on the instance where the work was done: on an instance the
sets were committed to, it is only the order they ran in there, and the
panel says so. **Check on** gives each set's answer under its name in that
list, and **Other set's version there** (grey) marks a row whose newer
sibling's update already runs there.

Each other set the panel names (the parent set, the sets in its notes, the sets
checked together, the sets holding newer work) opens its page when clicked.

**Check on**, beside the panel's title, lists the other ServiceNow instances
open in tabs of this browser (normal and private windows are kept apart). Sign in there first: it asks the
chosen one — as that tab's own
session — whether this set (or each set of a batch) was retrieved there and how
far it got, and record by record whether that instance runs the same version.
When every record does, it says the instance matches. When any doesn't, that
line turns amber, each such row gets an amber badge, and a **Differs on**
filter lists just those rows (same content under another update is shown in
grey, since the content matches). Where it runs another version, the row says when that version was saved
there and in which update set, so a change made there after the commit is
easy to spot. Once checked, an opened row gets a second card beside the first,
headed by the other instance's name and edged in its badge's colour: what it
runs, when and in which set that was saved, what promoting would do, and its
links there. The cards sit side by side on a wide panel and stack on a narrow
one.

It also places that version in the update's own history, the list of earlier
versions ServiceNow keeps on each update, across update sets:

- **Previous version there** (teal) — the instance runs the version this set
  was built on, so promoting the set moves it forward and overwrites nothing
  made there. **Earlier save there** (teal) is the same for an earlier save of
  this set, or, on a batch's newest update of a record, an older update of
  the same batch.
- **Older version there** (amber) — it runs a version further back. The row
  names the update sets whose changes it is missing; promoting this set brings
  those changes along.
- **Diverged there** (amber) — it runs a version that isn't in the update's
  history: changed there, or arrived another way. Promoting this set replaces
  it.
- **Changed there since** (amber) — that instance already had this set's
  version, and it has since been replaced or backed out there. This overrides
  any placing above: promoting the set again would undo that change.
- **Batch version there** (grey) — on a row marked **In this batch**, the
  instance runs another update of the same batch. Promoting the batch leaves
  its newest update of that record, not this one, so the row is not judged on
  its own: the batch's newest update answers for the record. If that instance
  had this row's version and moved off it to something outside the batch, the
  row still says **Changed there since**.
- **Not compared there** (grey) — a check compares the first 2,000 updates
  checked here; rows after those are marked rather than left looking like
  rows that match.

When every record there runs this set's version or one it was built on, a
teal line says promoting replaces nothing changed there. Both that line and
"matches" say "so far" while any of the set may be unread: updates not yet
checked, a batch past 1,000 sets or 6 levels, or fewer updates read than the
set's count. A history records the
order changes were committed on its own instance, not the order they were
written, so the teal badges are shown only when that instance confirms it
never had this set's version. The history is used only when it agrees with the
order the versions ran in here; when it doesn't (another set saved the record
between this set's saves, say), the row keeps **Other version there**, unless
that instance runs one of this set's (or batch's) own saves with nothing else
saved between. That instance's card links, there, to the
record, the version that runs there and the record's version history, where
you can compare its versions; a record with no current version there gets no
history link. A record with no readable current version there
is reported as exactly that, never as missing. **Copy summary** copies counts
only: no set, record or person name, id or link.

An opened row also offers **Other sets holding it**, which opens Version Lens
on that update's record. In both lenses a middle-click (or Ctrl/Cmd-click) on
a link opens its page in a tab behind the current one.

#### Version Lens

Open the palette on a configuration record — a classic form, a Workspace
record, a playbook, or an update's or version's own form — and choose
**Version Lens**; it opens on that record. On a list, a new record or an
update set it asks instead: paste the record's link, its `sys_id`, or an
update name such as `sys_script_include_<sys_id>`.

The record is found by the update name ServiceNow stored on it. Where that is
blank, as on many translations and baseline dictionary rows, or the record is
data outside the metadata tables, a fallback name is used only once an update
or version with exactly that name is read back, and the panel always shows
the name it used. A choice is tracked per field, as its choice list; a form
or list layout's elements are captured with their layout, and the panel says
which one to open.

The panel answers, on this instance only:

- **Potential collision** — two or more open update sets hold different
  versions of the record, so whichever is promoted last overwrites the other.
  Sets holding the same content are **No competing versions**: either order
  promotes the same thing.
- **No competing sets** — one open set holds it. **History only** — no open set
  does. **Captured only outside a named set** — only a Default set holds it,
  and that change won't be promoted.

Only open named sets compete; complete, Default and Ignore sets are listed
after them, in that order, but never counted. Amber lines under the verdict say when an open set holds a
version that no longer runs here, when the version that runs was saved in a
Default set or sits in an ignored one, and when an open set can't be told. A
**Runs here** line says which set the running version came from, and who
recorded it when. The rows share columns: the set, when and by whom it last
saved the record, the set's state, and its version against what runs here.
An opened row shows a card for this instance, headed by its name, as in Update
Set Lens: the verdict and why, the facts behind it (when and by whom the set
saved the record, when it was first captured, its batch, scope, and when and
in which state of set a newer version was saved) and links to the update, the
set and **Check this
set** (Update Set Lens on that set). A tick shows only when every capture and
set was read and nothing needs attention.

**Check on** asks another instance open in your browser whether it runs the
same version, and where each set has got there. The answer adds a column for
that instance: each set's state there (Committed, Previewed, Not found…) and
**Runs there** on the set whose update is the version running there, with the
states counted above the list. Once checked, an opened row gets a second card
beside the first, headed by the other instance's name: the set's state there,
whether that instance runs this set's version or its content, and, on the row
holding the version that runs here, what promoting its set would do. Copies
loaded here from other instances are counted, not listed. **Copy summary**
copies counts only.

When that instance runs another version, Check on also looks it up in the
history of the update that runs here, as Update Set Lens does for a set, and
says first what promoting that update's set would do there:

- **Replaces nothing changed** (teal) — the instance runs the version that set
  was built on, or an earlier save of the same set.
- **Runs an older version** (amber) — it is missing changes saved here since,
  in the sets named, and promoting the set brings them along.
- **Runs a version that isn't in this update's history** (amber) — promoting
  the set replaces it.
- **Had the version that runs here and has since changed it** (amber) —
  promoting the set again undoes that change.

The same rules apply as in Update Set Lens: the teal line needs that instance
to confirm it never had this version, and the history is used only when it
agrees with the order the versions ran in here; otherwise the answer stays
"runs another version". An update moved to another set since it was saved is
named by the set that holds it now. Nothing more is said when no named set
holds the version that runs here (it sits in a Default, ignored or finished
merged set, or came from an upgrade or an application install), when two sets
hold it, or when no current version could be read here.

One case stays open, as in Update Set Lens. A history records the order sets
were committed on this instance, not the order they were written. If this
instance committed an older set after a newer one, the older set's update
names the newer version as the one it was built on. When the other instance
runs that newer version and never had the older one, the line is teal, yet
promoting brings back the older content. Keep this in mind when checking from
an instance that receives its sets by commit, such as a test instance.

**Record**

| Command | Description |
| --- | --- |
| sys_id | *Copy the current record sys_id.* Copies it to the clipboard. |
| Translation Assistant | *Prepare and fill translations.* Listed only on the Localization Framework comparison page of a catalog item or record producer (**Edit Translations** on the item, in ad-hoc mode). Step 1 downloads one JSON file holding the item's untranslated, unlocked text — its fields and the `getMessage` messages in its scripts — with its own instructions for the AI tool of your choice; rich text goes out as HTML and is filled back through the page's own editor with the source's tags kept exactly, so only its words change; the panel names what it left out and why (already translated, rich text whose markup or editor it cannot handle, a message that looks like a key rather than text, a text shared with a locked field), and which texts are shared instance-wide, including every script message, which changes for every script using the same key. Step 2 takes the tool's reply, pasted or uploaded, and fills the page: every row that still passes the checks is written into the page's own unsaved model, and the panel then lists each row it did not fill with the reason, offers **Fill anyway** for a placeholder mismatch and **Overwrite** for a field you changed on the page since the draft, and keeps the old text of every translation a fill replaced. Nothing is saved until you press the page's own **Publish**; reloading the page discards every fill. GlideLens never contacts an AI service: the file leaves your browser only when you upload it somewhere. |
| Record Lens | *Search verified records across readable tables* Find a table by label or technical name, or pick one you starred, choose live dictionary-verified fields to search (references by name) and the columns to show, then search text or an exact `sys_id`, filter by up to three reference or choice values, or both. Copy result IDs/URLs, open a record, or open the verified set as a platform list. |
| Playbooks | *Open playbook executions for this record* Opens Process Automation playbook executions for the current record. |
| Playbook Updates | *Open captured updates for this playbook activity.* Listed only on a playbook (process definition) page; opens the related `sys_update_xml` customer updates. |
| Customer Updates | *Open captured customer updates by sys_id…* Enter a record sys_id or ServiceNow URL to open its customer updates. |
| Version Lens | *See which update sets hold this record, and which version runs…* On a record's page it opens on that record; anywhere else it asks for the record's link, `sys_id` or update name. Lists every update set on this instance that captured the record, with who saved it there and when, flags a **Potential collision** when two or more open sets hold different versions, and says which version runs now. **Check on** compares with another instance open in your browser, and says whether promoting the version that runs here would overwrite anything changed there. Read-only. See *Version Lens* above. |

#### Record Lens

Choose **Record Lens** and type part of a table label or technical name. The
bounded combobox scrolls up to 50 matching tables without loading the whole
table catalog: user-facing labels come from table-level `sys_documentation` rows
and technical names from `sys_db_object`, each with its own candidate window so
one cannot crowd out the other. Import set staging tables are tagged and listed
after the other matches. A staging table often has the same label as the table
its data is loaded into, and is usually empty once that load has run.

When the current URL safely identifies a table, GlideLens offers it as the
starting selection — including on a classic `*_list.do` list page, where the
`_list` suffix is stripped to give the underlying table. The candidate is still
resolved against live `sys_db_object` metadata before it can be used, so a table
that does not exist or cannot be read is never silently searched.

Table suggestions and result rows are fully keyboard-navigable: arrow keys,
`Home`/`End`, `Enter` to take the highlighted item, and `Esc` to dismiss.

**Search and Show.** Two pickers, both limited to live dictionary-confirmed
fields:

- **Search** sets which fields your text is matched against. That can be text
  fields, and reference fields, which match the referenced record's display
  name, so typing part of a supplier's name finds the rows that link to it.
  If the session cannot read the referenced table, that is reported as an
  access problem, not as "no matches". Known tables get useful presets,
  intersected with the live dictionary. Other tables use their display field
  and familiar summary fields. A table with neither, typically a many-to-many
  link table, starts with its reference fields.
- **Show** sets the columns each result displays, in the order you tick them.
  The first column is the row's title, and a number beside each ticked column
  shows its position. Any readable column can be shown: references and choices
  by their labels, dates, true/false flags and numbers. Show starts as whatever
  is searched.

Each picker takes up to six. When a picker opens, what you have ticked is listed
first, under **Selected**, so it is easy to review and untick. A find box at the
top narrows a long list by a field's label or technical name.
If your text matched a field you are not showing,
that value is still added to the row, marked "match", so every row shows why it
matched. Sensitive value/body fields are never selected automatically.
HTML, script, journal, password and encrypted types are never listed. The
System Properties preset never selects `value`.

**Filters.** Press **Add filter** to narrow a search by an exact value — up to
three, all of which must match. Pick a field, then a value: reference fields
(Assignment group, Caller, Configuration item…) list the referenced table's
records by their display value, and choice fields (State, Priority, Category…)
list the choices of the table you are searching, not the table the field was
defined on. A reference list too long to show becomes a type-ahead that
searches the whole referenced table. Filters work with text, with an exact `sys_id`, or on their own;
on their own, results come newest first. The reference qualifier a form would
apply is ignored, and the picker says so. Every returned row is checked against
every filter before it is shown, and a filter field the session cannot read is
reported as an access problem, never as "no matches".

**Starred tables.** Select a table and press **Star** beside it. Starred tables
are listed as soon as Record Lens opens, before you type anything, and come
first when what you type matches them. Each one remembers the fields you
search it by, the fields you filter it by and the columns you show, in their
order, but never the values. Change any of them on a starred table and the
change is saved, and the status line says so. Favourites are kept per
instance, so one customer's tables never show up on another's, and only on
this device. Up to 20 per instance. A
remembered field is still checked against the live dictionary every time; one
that no longer exists is named and dropped rather than searched. A starred
table that can no longer be read shows its error with the star still pressed,
so you can unstar it there.

The results update as you go. A search runs when typing pauses, when you pick
or clear a filter value, and when you change the searched fields or the shown
columns, one search at a time. Enter or **Search** searches at once. Switching
tables clears the previous table's results.

Text searches send a safe fragment to ServiceNow and verify the complete term
again in the returned summary values before showing a row. At most 20 results
are displayed. Only `sys_id` and the selected fields are retrieved; full record
contents and search history are not downloaded or stored. Results can open the
normal form, copy their `sys_id` or URL, or open the verified sys_ids together
as a normal platform list — the list contains only the results the panel
verified, not the wider set the server prefiltered. Workspace opening remains
future work.

Failures are reported by kind rather than as one generic error: invalid input,
access denied, unreadable schema, nothing matched, and transient/timed-out are
distinguished, so a table you cannot read does not look like a table with no
matching records.

**Catalog**

| Command | Description |
| --- | --- |
| Variable Prefill | *Copy variable values from another ticket…* Enter a RITM/SCTASK/REQ/case number, a submitted-record sys_id, or the ticket's link to prefill portal catalog variables from that ticket. The ticket can be on another instance: see *Prefill from another instance* below. When it finishes, it says how many variables it filled, then lists where they came from and any it left, and why. While impersonating someone who can't read a ticket on this instance, it offers to switch your session back to you, read it, impersonate them again and fill the form as them. It does that only when you confirm, and ServiceNow records both switches in its audit log. The four steps stay on screen and tick off as they finish. |
| Variable Values | *Inspect current catalog-variable values.* On a classic RITM or record-producer target, compares metadata-allowlisted stored values with exact `variables.<name>` live `g_form` values; identity and the page timezone are captured with the form, secrets are never fetched, and each multi-row set is compared row by row. On a verified Workspace record — a Service Operations Workspace request item, or a supplier case or supplier task in Source-to-Pay Workspace — compares a narrower, independently verified set of raw component values, multi-row sets included, after route, record, form, read-permission, and value-shape checks; partial and stored-only states say explicitly what was not compared. A multi-row set holding a column whose representation is not verified — a date column on any surface, or a column type that surface has not seen the set render raw — is listed with its stored rows and named as uncompared rather than reported as a difference. Set rows render as a table — one line per row, one column per variable — and where a comparison ran, a changed cell reads stored → live; copied output keeps the raw row array. Each supported surface has its own verified type list, so none of them inherits another's, and every other Workspace experience and table remains unsupported. On a Service Portal ordering form, keeps the best-effort live-value view with variable-set and hidden/visible filters. |
| Catalog Logic | *Inspect catalog client scripts and UI policies.* Read-only panel listing the catalog client scripts and catalog UI policies bound to the current item or its variable sets — type (onLoad/onChange/…), watched variable, active state, and which views they run on. It opens grouped by variable: form-level logic (onLoad and onSubmit scripts, UI policies that change no variable) first, then each variable with the onChange scripts watching it and the UI policies that change it, each policy saying what it does to that variable. Turn off "Group by variable" for one flat list. See a "Won't run here" or "Inactive" badge, with the reason, on rows that won't fire while ordering the item (RITM/Task views only, or inactive), show only the won't-run rows from the summary, and open the whole set as a platform list. Click a name to open the record. Nothing here runs or edits the logic. |
| Variable Insight | *Mark each variable that scripts or UI policies act on.* A small button beside each such variable on a Service Portal catalog form, showing how many act on it; a variable nothing acts on gets no mark. Clicking a mark opens the Catalog Logic panel scoped to that one variable — the onChange scripts watching it and the UI policy actions targeting it (hides / mandatory / read-only / sets value) — with **Show all** to clear the scope. Also bound to `Alt`+double-click on the form, where a small notice in the page corner says how many variables were marked. |

**Prefill from another instance.** Variable Prefill can read a ticket on one
instance and fill the same catalog item on another — a sandbox ticket onto DEV,
for example. The other instance must be open in a tab of this browser profile,
and signed in; the ticket itself doesn't need to be open there. Name the source
in either of two ways:

- choose the instance under **Read from**, which lists the instances open in
  this browser, and type the ticket's number or sys_id; or
- paste the ticket's link, which always names its own instance.

GlideLens reads the ticket through that tab's own session, in the same way it
reads the instance you are on, and stores no credentials. Before filling, it
looks up every referenced record on the instance you are filling: a reference
whose record isn't there is left empty and named, rather than filled with an id
that points nowhere, a list keeps only the records found, and attachments are
never copied. If you are impersonating on the form's instance, no session switch
is needed: the read uses the other tab's session, and the form is filled as the
person you are impersonating. Check your organisation's rules before copying
production data into a non-production form.

**Navigate**

| Command | Description |
| --- | --- |
| Table List | *Open a list for a named table…* Enter a table name (e.g. `incident`) to open its list view (`<table>_list.do`). |
| New Record | *Open a new record form for a named table…* Enter a table name to open a new record form (`<table>.do?sys_id=-1`). |

**Dev Links** — one-click navigation to common developer destinations:
Background Scripts, Script Includes, Business Rules, Client Scripts, UI Actions,
System Logs, Update Sets, Scheduled Jobs, Fix Scripts, Sys Properties, REST
Explorer, and Flow Designer.

---

## Reporting a problem

Open an issue at
<https://github.com/RushiPatel92/GlideLens/issues>. Choosing **Bug report**
gives you a short form; its questions are the ones that would otherwise be
asked in reply, so filling them in usually saves a round trip. The one that
matters most is which kind of page you were on — classic form, classic list,
Next Experience workspace or Service Portal — because each nests its frames
differently and most faults turn out to belong to just one of them.

GlideLens sends no usage or error data anywhere, by design. Nothing reaches the
author unless someone types it into an issue, so a report really is the only
signal there is.

**Please redact before you post.** This tracker is public and permanently
indexed, and GlideLens is used inside real customer instances. Remove instance
names and URLs, company and customer names, record data and user names — from
the text, from screenshots, and from any console output you paste. Console
output in particular tends to carry the instance URL and record values.

If you are reporting that something looks out of date, check the version at
`chrome://extensions` or `edge://extensions` first: a copy loaded unpacked
never updates itself, and store copies update on the browser's own schedule
rather than the moment a release is published.

---

## For developers

- Load unpacked as above; after editing, click **reload** on the extension card,
  and refresh the ServiceNow tab for content-script changes.
- There is no build step for development. The GitHub **Code → Download ZIP**
  route described above ships every repo file (engineering docs, tests,
  `.github/`); Chrome ignores the ones it does not recognise.
- A store-ready artifact is a different thing and *is* built: `node package.mjs`
  writes `dist/glidelens-<version>.zip` from an explicit allowlist, so none of
  those extra files ride along. Its guards are derived from the source — adding
  a file Chrome has to load means adding it to `SHIP`, and the build fails
  loudly if you forget.
- The landing page is one hand-written file, [`docs/index.html`](docs/index.html),
  published by GitHub Pages from `main` → `/docs` at
  <https://rushipatel92.github.io/GlideLens/>. No generator, no build, same design
  tokens as [`popup.css`](popup.css). Screenshots and clips belong on GitHub's
  attachment CDN rather than committed here, so the install download stays small.

See [DEVELOPMENT.md](DEVELOPMENT.md) for local testing and packaging, and
[ARCHITECTURE.md](ARCHITECTURE.md) for the two JavaScript worlds, frames,
message flow, and feature invariants.

---

## Privacy

There is no GlideLens server, no account and no telemetry. Everything the
extension reads is processed in your browser and goes no further than the
ServiceNow instance it came from — it can only reach `*.service-now.com`, so it
could not contact a third party if it tried. Four small things are kept in
local extension storage: your pinned palette command, two per-instance maps of
what code search can reach, and the Record Lens tables you starred on each
instance with the names of their search fields, filter fields and shown columns.
Update Set Lens and Version Lens keep what they read in the open panel only.
Translation Assistant is the one feature that
produces something meant to leave your browser: a JSON file of a catalog
item's field text, which you upload to an AI tool of your own choosing. GlideLens
does not upload it and does not talk to any AI service.

Impersonate is the one feature that changes anything on the instance rather
than in a page, and only ever your own session — never a user record, and only
after you confirm. ServiceNow audits it as it would from the platform's own
user menu. GlideLens stores no search term, result, role, group or impersonation
history. The recent list the panel shows is ServiceNow's own; the
account to return to is held only in the extension's session memory, for the
one instance it came from, and is gone when the browser closes.

Full detail, including what a Debug Timeline trace can contain and every place
the extension writes anything: <https://rushipatel92.github.io/GlideLens/privacy.html>.

---

## Licence

MIT — see [LICENSE](LICENSE). GlideLens is a personal, non-commercial project:
it is free, there is nothing to buy, and there is no company behind it.

---

GlideLens is an independent project. It is not affiliated with, endorsed by, or
sponsored by ServiceNow, Inc. "ServiceNow" and related marks are trademarks of
ServiceNow, Inc.
