import type { D1Database } from "./d1-usage.ts";

/** One People row that holds exactly one Notion account (SDK 1.10.0). `externalId` is the member ID members type. */
export type NotionPersonAccount = { memberId: string | null; externalId: string; name: string; notionUserId: string; matched: boolean };

const accountLimit = 1000;

/**
 * People rows that hold exactly one Notion account, from Core's local copy (no Notion request). `matched` is true when
 * the row's member ID is an active member's, no other row carries it and Active is ticked; `memberId` is that member's
 * internal ID, else null. Returns undefined when Core's people matching has no verified People database.
 *
 * Stable, installation-scoped Core projection for optional modules: pass the module's captured database from the
 * request or job context. One D1 query. The copy is as fresh as the last sync (daily, or when an Admin selects Sync
 * people now); a member who has since left the active roster is no longer matched. `memberId` is set whenever the row's
 * member ID is an active member's, also on a row that is not a match (Active unticked, or a second row with the same
 * ID). At most 1,000 rows, ordered by name. While a sync is reading, a row whose member ID, Active or account just
 * changed is reported unmatched until that read completes, and so is any row that shares its member ID with another:
 * a match is never put together from two reads.
 */
export async function listNotionPeopleAccounts(db: D1Database, installationId: string): Promise<NotionPersonAccount[] | undefined> {
  // "Verified" is the layout an Admin checked, still naming the data source the People binding points at.
  const [verified, rows] = await db.batch([
    db.prepare(`SELECT 1 AS verified FROM notion_people_settings s JOIN notion_bindings b ON b.installation_id=s.installation_id AND b.module_id='core' AND b.binding_id='people'
      WHERE s.installation_id=? AND s.verified_ms IS NOT NULL AND s.schema_json IS NOT NULL AND json_valid(s.schema_json) AND json_extract(s.schema_json,'$.people.dataSourceId')=b.data_source_id`).bind(installationId),
    db.prepare(`SELECT m.id AS memberId,p.external_id AS externalId,p.name,p.notion_user_id AS notionUserId,p.match_state AS matchState,
      (SELECT COUNT(*) FROM notion_people d WHERE d.installation_id=p.installation_id AND d.external_id=p.external_id) AS sameId FROM notion_people p
      LEFT JOIN members m ON m.id=p.member_id AND m.installation_id=p.installation_id AND m.active=1
      WHERE p.installation_id=? AND p.account_count=1 AND p.notion_user_id IS NOT NULL ORDER BY p.name,p.page_id LIMIT ?`).bind(installationId, accountLimit),
  ]);
  if (!verified?.results?.length) return undefined;
  return ((rows?.results ?? []) as { memberId: string | null; externalId: string; name: string; notionUserId: string; matchState: string; sameId: number }[])
    .map((row) => ({ memberId: row.memberId ?? null, externalId: row.externalId, name: row.name, notionUserId: row.notionUserId, matched: row.matchState === "matched" && Number(row.sameId) === 1 && row.memberId !== null && row.memberId !== undefined }));
}
