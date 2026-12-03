# 005 Panel

Open **Settings › Superagent › Open management console** in DeepSeek Harness Web to supervise the agent. The Settings section also keeps the Router group locator and duplicate-row visibility switch; the virtual Router group stays at the bottom of the workspace list. The panel prioritizes work that needs a person, then system health and history. This document builds on [000 Philosophy](000-philosophy.md) through [004 Prompts](004-prompts.md).

## Three questions

Opening the panel answers three questions, in this order:

1. Does anything need me now?
2. Is the system healthy and doing the right things?
3. What is the history of one piece of work, from Trigger through Eval to Ticket?

## Tabs

The tabs follow the workflow: **Overview**, **Router**, **Source**, **Trigger**, **Eval**, **Execution**, and **Settings**. Until repository and account setup succeeds, Overview shows what is missing and links to the relevant setting.

| Tab | Shows |
| --- | --- |
| Overview | Tickets needing action, system problems, activity counts for the last 24 hours, and Executor load. Each block links to its detailed page |
| Router | A pending Ticket, the DSH conversations it may borrow, and read-only plugin discovery. A conversation is listed only when it is idle, not listed yet as another Ticket's worker, and available; binding it needs an explicit choice and a confirmation, and it keeps its own prompt and tools while it holds the Ticket's tools. Discovery lists the indexes the host reports and searches the selected one; it never installs a plugin |
| Source | Source state, setup problems and non-zero counts. Filtered Triggers and dropped messages cover the same 24-hour window as Overview |
| Trigger | Threads filtered by Subscribed, Evaluating, New Triggers in 24 h, or All Threads. Each Thread shows its Triggers newest first, Decisions and Subscriptions |
| Eval | Decisions with their reason and matched rules |
| Execution | Executor state, Pause processing, and Tickets filtered by Open, Pending, Working, Waiting for a Trigger or Ended. Ticket details show actions, authorization, waiting Inputs, Subscriptions and Assignments |
| Settings | Sources, Eval, Execution, Prompts and Deployment. Each group includes its save history |

### Reading individual records

A dropped message links to its Ticket, or to its Thread when it has no Ticket. The Source page explains whether its conversation disappeared or the Source stopped listening to it.

A human follow-up still owned by an Executor is marked **Delivered to Ticket**, without an Eval. The Thread also shows hand-back reasons and context-only Subscriptions. **Evaluate again** can send that follow-up to Eval, or retry a Trigger with no effective judgement: one filtered by its Source, an unavailable Eval, or a delivered message with neither a non-stop Decision nor an Executor acknowledgement.

Ticket details show the originating Trigger, Decision and reason, scope and Policy version. Assignments and secondary details are folded below the immediate actions. **Retry** is available for failed Input delivery or a Ticket waiting for a person after a blocked or failed Report. Ended Tickets show outcomes such as **Pull request merged** or **Stopped by a person**.

## The task board in the right pane

The right pane's **Iteration** tab draws the work the Router is driving, from the board's own rows and their `blocks` edges. Two drawings share one state classification, so their counts can never disagree:

- **Map** — every open row as a card on a dependency grid: columns are the run's rounds where a run named them, otherwise depth behind real blockers. Drag to pan, wheel or the corner controls to zoom. The map is drawn for the pane's own width (420 px by default); in the much narrower left column the list is the drawing that fits, and the map becomes a window onto one column at a time.
- **List** — the same rows grouped by state, the work waiting on a person first.

Five states, each carrying a shape as well as a colour: running (ring), waiting for a person (pause), blocked (break), not started (hollow), delivered (check). The band's counts are readings, not filters. An unreadable board, and a read that could not cover every board, are stated in the pane rather than drawn as an empty map — an empty map reads as "nothing is open".

A row says **ready** only when the read carried dependency edges at all; when it did not, the pane states that the order is by status and no row claims to be unblocked. An edge that was not read is unknown, not absent.

The task aside used to keep a second, separate list of the same rows. It no longer does: the aside *is* the board now. Its project filter and "show finished" switch narrow the rows handed to it, and the two drawings stand where the grouped list stood; a row's press still copies its identifier (or the conversation link when the rail named one), and the collapse tab keeps counting what it counts. One arrangement of the work, drawn twice from one reading — not a list beside a board.

The rail publishes the `blocks` relations it was actually given, keyed by identifier: a row whose relations were not supplied ships empty edges, which is a statement about what was read, not a claim that nothing precedes it. The pane's client-side reader is what turns an unread row into `relationsUnread`, so "we could not look" never becomes "there is nothing there".

## Settings groups

- **Sources:** one card per Source with its switch, fields and verified account facts. GitHub also offers receive-all switches for new Issues, pull requests, comments and default-branch CI. Polling and read limits are under Advanced.
- **Eval:** the Policy version and rules, followed by **On each Source** and the Eval settings. Each Source tab contains its allowed list, membership sync, admission table and bot list. Sync runs at startup and on **Sync now**. The admission table distinguishes receiving scope, sender membership and whether the message addresses the agent. Eval settings select the accept mode, timeout and assessment model.
- **Execution:** worker model, concurrency, directory root, prepare command and blocked commands. Clicking an available variable inserts it into the prepare command.
- **Prompts:** **Edit** changes team sections, built-in parts and skills. **Full prompt** shows the assembled text and compares it with saved text or defaults. **History** lists versions. Edited built-in parts are marked changed and can be reset; templates list their required placeholders.

  An upgrade that changes an overridden default marks it **Default updated** (默认内容已更新). The panel compares the old and new defaults above the team's text. If the old default was not recorded, it compares the team's text with the new default instead. Choose **Keep my text** or **Use the new default**. Overrides for removed parts are listed below the tab bar and dropped on the next save.
- **Deployment:** startup problems with **Check again**, the state directory and machine limits. Saved limits apply without restart. The DeepSeek Harness Plugin Manager exposes the same page.

## Search

The header search finds Triggers by text, id, Feishu message id or a stored link, such as a GitHub comment URL. A Feishu link missing from the original message becomes searchable only after the host reads it during the current process lifetime.

Search also finds Threads by references such as `#12` or a GitHub URL, and Tickets by title or a matching Thread.

## Principles

1. **Focus on what matters.** Every element answers one of the three questions, or it is removed. A number appears only when it changes what the supervisor does.
2. **Precise definitions.** Categories have checkable definitions, are mutually exclusive and cover every case, as the Ticket stages do. A label says whom a row waits for and what it needs, not an internal status code.
3. **One place per concept.** Source state belongs in Source; Threads and Triggers in Trigger; Decisions in Eval; Tickets in Execution. Settings are grouped by the concept they configure. Overview summarizes these pages and links to them instead of becoming another detailed view.
4. **Domain structure.** The panel uses the domain terms. Internal identifiers appear only in folded details, and names replace identifiers where they can be resolved.
5. **Honest state.** A count equals the length of the list it links to, and no state contradicts another fact.
6. **Quiet by default.** Healthy states take no extra space. Problems must be actionable; a one-off network error is not enough. Rows needing a person offer their action directly. Keep page explanations to one sentence and put further detail in the (?) tooltip. Destructive actions require confirmation.
7. **Consistent controls.** Use DeepSeek Harness design tokens and control behavior. The same information should look the same throughout the panel. Each settings block has one save bar, visible only while changes exist, a save runs or a save fails.
