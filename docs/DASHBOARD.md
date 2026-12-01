# Dashboard reference

This page describes dashboard behavior in detail. Task instructions are on the documentation site: [Operate LancerLogin](https://isriah.github.io/LancerLogin/operations.html).

## Navigation and access

After Attendance setup is complete, the primary navigation shows **Meetings**, a page for each enabled module that adds one, **Roster**, **Reports**, **Kiosks**, and **Settings**. Before Attendance is ready, the first item reads **Dashboard** and **Kiosks** is hidden.

Admins see these settings pages:

| Page | Contents |
| --- | --- |
| Organization | Name, subtitle, logo and colors. The logo is a PNG, JPEG, or WebP image up to 128 KiB. A logo of any shape works: on the dashboard and kiosks it is scaled to fit, and its frame narrows to match a square or tall logo. |
| Modules | **Manage modules** (turn modules on or off, **Add module**, update or remove modules, **Apply changes**, module access), **Attendance**, and one page per module that has settings. Attendance has the tabs Attendance rules, Labels, Meeting configuration, Fingerprint sharing, Fingerprint recovery and Attendance setup. |
| Access | Admin and Operator accounts, their roster links and the modules each Operator can use. |
| Integrations | Google sign-in, Google Calendar, Resend, FIRST, Discord and Notion. |
| Data | Category backups, restores and typed-confirmation deletion. |
| Updates | The **Track** menu, the **Dashboard** card for release updates, and the **Setup** card for the two optional GitHub tokens. Module changes are deployed from **Modules > Manage modules**. |

Operators see their own session settings and the modules they are assigned to.

| Area | Administrator | Operator assigned to Attendance |
| --- | --- | --- |
| Meetings and meeting workspaces | Create, edit, duplicate and delete meetings; manage attendance | Same |
| Roster | Manage members, labels and imports; reset or unlock a member's kiosk PIN | View; reset or unlock a member's kiosk PIN |
| Reports | Create private or shared reports; export | Same |
| Kiosks | Pair, rename, retire, configure and send maintenance commands; approve or decline PIN requests, also from the **PIN requests** count in the top bar | View status and diagnostics; approve or decline PIN requests, also from the top bar |
| Settings | Full access | Session settings only |

Roster membership never grants dashboard access. Accounts are managed in **Settings > Access**.

## Page walkthroughs

First-visit walkthroughs introduce Meetings, Roster, member detail, Reports, the meeting workspace, Kiosks and module pages that provide one. Settings pages have none. Walkthroughs use practice previews that cannot save or delete records and never send provider actions or device commands; the Kiosks tour shows a labelled example device when none is paired. **Not now** postpones the invitation and **Don't show automatically again** stops it for that page. Progress follows the signed-in account across browsers.

Admins can turn on **Debug mode** in the Settings navigation; Operators do not have it. It reveals diagnostic history such as member label history and recent roster imports, **Debug tools** on the Kiosks page, **Settings > Background scheduler**, and a **Reset page walkthrough** button on pages with a walkthrough. The choice is remembered in that browser, not in the account: it starts off in every new browser and is never sent to the server.

## Meetings and attendance

Every meeting needs an end time, and attendance windows cannot overlap. A meeting's attendance window runs from its start less the early arrival allowance to its end plus the late scan allowance, so with the defaults (15 and 30 minutes) a 6:00–8:00 PM meeting accepts scans from 5:45 PM to 8:30 PM. An early scan counts as an arrival at its own time, such as 5:50 PM, and never as a late arrival; a scan before the window opens is refused, as before. Saving a meeting whose window would overlap another's is refused and names both meetings. Meetings saved before the early arrival allowance existed may already overlap by it; a scan that falls in both windows goes to the earlier meeting. A single arrival is **Active · not checked out**; an arrival and a departure is **Present**. After the meeting end plus the late scan allowance, an incomplete pair is **Absent** unless corrected or excused. **Excuse** and **Absent** require a reason; **Present** accepts an optional note. Admins can also **Clear** one attendee's records for one meeting. Source scans and correction history remain for audit.

**Settings > Modules > Attendance > Meeting configuration** sets the early arrival allowance and the late scan allowance (each 0 to 180 minutes; a longer allowance that would make meetings whose attendance has not closed overlap is refused and names them), the late-arrival and early-departure limits that flag unusual times, the optional **Attendance reporting start date (operational baseline)** and meeting-weight categories. Each module has its own reporting start date: Attendance's is here and also starts the Overview, whose **To** date can't be earlier than it (a To date typed before it shows no results and says how to fix it), and Outreach's is copied from it once by the update and can be changed in Outreach's **General** settings. A report that uses the operational baseline counts records from its module's date through today, and a date in the future shows a warning, because those reports stay empty until it arrives. The report editor names the baseline it uses, such as **Outreach baseline (2026-08-15)**. A combined Members report with columns from more than one module uses one baseline for the whole report: choose it under **Baseline**; by default it is Attendance's once that has started, otherwise Outreach's. These limits do not change a recorded outcome.

**Import CSV**, next to **Add meeting** on the Dashboard in Table and Calendar views, adds up to 200 meetings from a file for Admins and Operators. Required columns are Title, Date, Start time and End time or Duration; Attendance, Audience labels, Weight category and Notes are optional, and headers match loosely (`Meeting` or `Name` for Title, `Start` or `From`, `End` or `To`, `Length` or `Minutes`, `Labels`, `Category`, `Description`). Dates are MM/DD/YYYY (ISO also works) and are shown as MM/DD/YYYY. The preview marks each row **Add**, **Error** or, for a meeting with the same date, start and title, a **Skip**/**Update** choice, with **Matching rows: Skip all / Update all** (it reads **Mixed** when rows differ); updated values show old → new. A **Past** pill and a warning mark meetings that have ended, which never get Discord absence notices. See [data workflows](DATA-WORKFLOWS.md#meetings-and-attendance).

Attendance contest review supports individual and bulk acceptance or rejection with one shared reason. Shift-click a checkbox to select every contest between it and the last one clicked. Changing the filter clears the selection, so hidden entries are never included; failures stay in the list for retry. Contests of a meeting that was deleted are listed apart under **Meeting deleted** and cannot be resolved; an Admin can choose **Delete this meeting's data** there to remove that meeting's scans, corrections, contests and absence notice records for good. Admins also see a **Deleted meetings** card at the bottom of the Dashboard, under Calendar or Table, listing up to 50 deleted meetings that still have attendance data, most recently deleted first, with the meeting date, the deletion date and what data is left. **Delete data** shows the counts and asks you to type DELETE; for a meeting of a recurring series you can instead delete the data of every deleted meeting in that series (live meetings of the series are never affected). A meeting you can still **Undo** is not listed until that Undo is gone. Members may contest again after a rejection while the original notice is within its contest window, unless an Admin turns on **Block re-contests after rejection** in the Discord integration settings.

## Roster and reports

The roster importer previews every change before writing. Required columns are Member ID, First name and Last name; Email and Discord user ID are optional. **Download template** saves `roster-template.csv` with the header row and one example. Headers are matched loosely: case, spaces, underscores, hyphens and dots are ignored, and common aliases work (`id` or `Student ID` for Member ID, `First` or `Given name`, `Last`, `Surname` or `Family name`, `Email address` or `Mail`, `Discord ID` or `Discord`), so the camelCase `memberId`, `firstName`, `lastName`, `email` and `discordUserId` still work. Other columns are ignored and listed as a warning. Spreadsheet rows pasted without a header must use the template column order. **Add to or update the current roster** keeps people not in the file; **Replace the active roster** makes omitted people inactive while preserving their history and dashboard accounts. See [data workflows](DATA-WORKFLOWS.md) and [labels and attendance policies](ATTENDANCE-POLICIES.md).

**Reports** opens a routed tab workspace. **Overview** is always first, with its own period, meeting, roster, label, membership, sorting and pagination controls, the **Below target** panel of members below an attendance policy, the team overall rate trend and contests awaiting review. Saved reports appear as account-synced tabs; **Browse reports** finds private and shared reports and **+** opens a draft. Closing a tab unpins it without deleting the report. Admins and Operators can create, edit or delete shared reports; a private report is visible only to its owner.

Each report is one card. The period is a chip beside the report type: fixed and rolling periods or the module baseline, plus current or historical label membership for member reports. Filters live in the results table: a column's funnel button filters that column (Contains and Equals for text; Equals, Minimum, Maximum and Between for numbers and dates; Is empty and Is not empty), and **+ Filter** filters any field, including fields that aren't columns and the list filters: active or complete roster history, required, optional or all meetings, and labels with Any or All matching. Active filters are chips under the report name; a chip for a field that isn't shown is marked **Not shown**. **Member** is the first required column. Column menus sort, move and remove columns; removing a column keeps its filter. **Edit** holds the report name, type and visibility. The period and filters are saved with the report and apply to CSV exports. Duration columns, such as Outreach minutes, show **Minutes**, **Hours** (two decimals) or **Hours and minutes (H:MM)**, for example `12:05` for 12 hours 5 minutes; hours are not capped at 24. The CSV uses the same text, and an H:MM column sorts and filters on its minutes. **Current membership** applies each member's labels today across the whole period; **Historical membership** uses the labels held on each meeting date. Both respect attendance start dates, meeting audiences, policy periods and excused-meeting handling.

Report columns are grouped as **Overall attendance** (**Overall rate**, the weighted meetings attended and counted, and its period), **Attendance policies (per label)** and **Meetings by outcome** (present, absent and excused meetings and their dates). **Policy result**, **Policy status**, **Policy target** and **Policy period** use the report's own dates. Columns named **Last N days: …**, where N is the **Current-standing window (days)** in **Settings > Modules > Attendance > Attendance rules**, show where each member stands today, regardless of the report's dates. Statuses read **Met**, **Below target**, **In progress**, **Not enough meetings yet** or **No policy**. The info button beside the Overall rate and policy result headings explains each rate; [Attendance policies](ATTENDANCE-POLICIES.md#glossary) has the full glossary.

**Download report CSV** exports every matching member with the selected columns. **Download detailed attendance CSV** exports the filtered meeting-level records with explicit `regular*` (Overall rate) and `policy*` (attendance policy) fields; these machine headers keep their names. Both escape CSV values and neutralize spreadsheet formulas.

## Kiosks and rejected scans

**Rejected scans**, under **Debug tools** on the Kiosks page when Debug mode is on, lists evidence uploaded by active or retired kiosks, in **Needs review** and **Reviewed** lists. Expand a record for its IDs, reason, original scan time, cloud receipt time and clock evidence. Correct attendance in the meeting if the evidence supports it, then add a note and **Mark reviewed**; reviewing never changes attendance. **Dismiss scans** marks up to 500 filtered or selected records reviewed in one request, with a separate audit entry for each. Reviewed status synchronizes back to the originating kiosks.

Kiosk diagnostics, authentication methods and maintenance commands are described in the [kiosk reference](KIOSK.md#dashboard-management-and-recovery).

**Settings > Modules > Attendance > Fingerprint sharing** controls fingerprint cloud storage. **Fingerprint recovery** holds **Reset all fingerprint mappings**, which requires typing `RESET ALL FINGERPRINT MAPPINGS`. It deletes live cloud copies, turns cloud storage off and queues fingerprint mapping removal for every active paired kiosk. Each kiosk's **Fingerprint reset status** shows when it has acknowledged; an offline kiosk keeps its old mappings until it reconnects. Reader templates, roster, attendance, pairing and badge or QR mappings are unchanged. Re-enroll members through **Authentication maintenance** afterwards.

## Updates

Dashboard updates are made in **Settings > Updates** and kiosk updates with **Update kiosk** on the Kiosks page. See [Update LancerLogin](https://isriah.github.io/LancerLogin/updates.html) and the [web update reference](WEB-UPDATES.md).

## If something fails

- **Page unavailable** means the route does not exist or the current role cannot open it.
- A roster import error identifies the row or column to correct.
- An integration failure does not undo a saved meeting or attendance change.
- For backup, restore and update recovery, see [backup and restore](BACKUP-RESTORE.md) and [web updates](WEB-UPDATES.md#recovery). Do not restore an old kiosk queue.
