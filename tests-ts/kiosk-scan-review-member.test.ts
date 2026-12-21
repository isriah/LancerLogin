// Debug tools > Kiosk scan reviews names the roster member a refused fingerprint, badge or code scan was for (ledger N34 a),
// as the Worker resolves them now, rather than whoever holds the typed ID by then. Synthetic data.
import test from "node:test";
import assert from "node:assert/strict";
import { scanReviewMember } from "../apps/dashboard/src/scan-review-member.ts";

test("a reviewed scan names its linked member as they are now, and the ID it was scanned as", () => {
  assert.deepEqual(scanReviewMember({ memberId: "1001" }), { summary: "Member 1001", linked: undefined }, "a scan without a roster ID, as before");
  assert.deepEqual(scanReviewMember({ memberId: "1001", rosterId: "test-a", rosterMember: { memberId: "1001", name: "Test Student A", active: true } }), { summary: "Member Test Student A (ID 1001)", linked: "Test Student A (ID 1001)" });
  assert.deepEqual(scanReviewMember({ memberId: "1001", rosterId: "test-a", rosterMember: { memberId: "2001", name: "Test Student A", active: false } }), { summary: "Member Test Student A (ID 2001)", linked: "Test Student A (ID 2001), not active. Scanned as ID 1001" });
  assert.deepEqual(scanReviewMember({ memberId: "1001", rosterId: "deleted" }), { summary: "Member 1001", linked: "No longer in the roster" });
});
