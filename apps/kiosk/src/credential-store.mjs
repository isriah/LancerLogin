import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { chmod, mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import { normalizeIdentityMethod } from "./identity-methods.mjs";
import { heldForReassignedId, rosterIdentities } from "./mapping-store.mjs";

const credentialMethods = new Set(["rfid", "nfc", "qr"]);
const rosterIdentity = value => typeof value === "string" && /^[A-Za-z0-9._:-]{1,128}$/.test(value);
// rosterId: the member's lasting roster identity, which a member ID change does not alter. Mappings saved before it was
// kept have none until a poll fills it in (rekeyByRoster). held: the member is not on the active roster and their typed
// ID is now on another active record, so the badge or code is refused.
const validMapping = mapping => mapping && typeof mapping.id === "string" && credentialMethods.has(mapping.method) && typeof mapping.memberId === "string" && typeof mapping.digest === "string" && /^[0-9a-f]{64}$/.test(mapping.digest) && typeof mapping.label === "string" && typeof mapping.createdAt === "string"
  && (mapping.rosterId === undefined || rosterIdentity(mapping.rosterId)) && (mapping.held === undefined || mapping.held === heldForReassignedId && mapping.rosterId !== undefined);

function cleanCredential(value) {
  const credential = typeof value === "string" ? value.trim() : "";
  if (!credential || credential.length > 256 || /[\u0000-\u001f\u007f]/.test(credential)) throw new Error("Credential input must contain 1 to 256 printable characters");
  return credential;
}

function cleanMemberId(value) {
  const memberId = typeof value === "string" ? value.trim() : "";
  if (!memberId || memberId.length > 100 || /[\u0000-\u001f\u007f]/.test(memberId)) throw new Error("Choose an active roster member");
  return memberId;
}

function cleanLabel(value, method) {
  const label = typeof value === "string" ? value.trim() : "";
  if (label.length > 60 || /[\u0000-\u001f\u007f]/.test(label)) throw new Error("Credential label must be at most 60 printable characters");
  return label || `${method.toUpperCase()} credential`;
}

export function createCredentialStore(path, { secretBytes = () => randomBytes(32), id = () => randomUUID(), now = () => new Date().toISOString() } = {}) {
  let state;
  let operations = Promise.resolve();
  function exclusive(operation) { const result = operations.then(operation); operations = result.then(() => undefined, () => undefined); return result; }
  async function load() {
    if (state) return state;
    try {
      const parsed = JSON.parse(await readFile(path, "utf8"));
      if (parsed?.version !== 1 || typeof parsed.secret !== "string" || !Array.isArray(parsed.mappings)) throw new Error("Credential mappings have an invalid format");
      const secret = Buffer.from(parsed.secret, "base64");
      if (secret.length !== 32 || parsed.mappings.some((mapping) => !validMapping(mapping))) throw new Error("Credential mappings have an invalid format");
      state = { version: 1, secret: parsed.secret, mappings: parsed.mappings };
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
      state = { version: 1, secret: Buffer.from(secretBytes()).toString("base64"), mappings: [] };
    }
    return state;
  }
  function digest(current, method, credential) { return createHmac("sha256", Buffer.from(current.secret, "base64")).update(method).update("\0").update(credential).digest("hex"); }
  async function persist(next) {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
    try {
      const file = await open(temporary, "wx", 0o600);
      try { await file.writeFile(`${JSON.stringify(next)}\n`); await file.sync(); } finally { await file.close(); }
      await chmod(temporary, 0o600); await rename(temporary, path); state = next;
    } catch (error) { await unlink(temporary).catch(() => undefined); throw error; }
  }
  const publicMapping = ({ digest: _digest, ...mapping }) => ({ ...mapping });
  return {
    list() { return exclusive(async () => (await load()).mappings.map(publicMapping)); },
    resolve(methodValue, credentialValue) {
      return exclusive(async () => {
        const method = normalizeIdentityMethod(methodValue); if (!credentialMethods.has(method)) throw new Error("This authentication method does not use credential mappings");
        const credential = cleanCredential(credentialValue); const current = await load(); const expected = Buffer.from(digest(current, method, credential), "hex");
        const mapping = current.mappings.find((item) => { const actual = Buffer.from(item.digest, "hex"); return actual.length === expected.length && timingSafeEqual(actual, expected) && item.method === method; });
        return mapping ? publicMapping(mapping) : undefined;
      });
    },
    add({ method: methodValue, credential: credentialValue, memberId: memberIdValue, rosterId, label, replaceExisting = false }) {
      return exclusive(async () => {
        const method = normalizeIdentityMethod(methodValue); if (!credentialMethods.has(method)) throw new Error("Choose RFID badge, NFC badge, or QR code");
        const credential = cleanCredential(credentialValue); const memberId = cleanMemberId(memberIdValue); const current = await load(); const credentialDigest = digest(current, method, credential);
        if (rosterId !== undefined && !rosterIdentity(rosterId)) throw new Error("Choose an active roster member");
        const existing = current.mappings.find((mapping) => mapping.method === method && mapping.digest === credentialDigest);
        if (existing && !replaceExisting) throw new Error("This credential is already mapped; confirm replacement to continue");
        if (!existing && current.mappings.length >= 1_000) throw new Error("This kiosk has reached the credential mapping limit");
        const mapping = { id: existing?.id ?? id(), method, memberId, ...(rosterId ? { rosterId } : {}), digest: credentialDigest, label: cleanLabel(label, method), createdAt: existing?.createdAt ?? now() };
        const mappings = existing ? current.mappings.map((item) => item.id === existing.id ? mapping : item) : [...current.mappings, mapping];
        await persist({ ...current, mappings }); return publicMapping(mapping);
      });
    },
    remove(mappingId) {
      return exclusive(async () => {
        if (typeof mappingId !== "string" || !mappingId || mappingId.length > 100) throw new Error("Invalid credential mapping");
        const current = await load(); const mappings = current.mappings.filter((mapping) => mapping.id !== mappingId);
        if (mappings.length === current.mappings.length) return false;
        await persist({ ...current, mappings }); return true;
      });
    },
    /**
     * Follows member ID changes as the fingerprint mappings do (mapping-store.mjs rekeyByRoster), with the active roster a
     * poll delivered ([{ rosterId, memberId }]). Applied in one write; a roster that is malformed or ambiguous changes nothing.
     * - A mapping with a rosterId on the roster takes that member's current ID, and any hold ends.
     * - A mapping with a rosterId missing from the roster belongs to a member who is not active. It is never given to anyone
     *   else. If its typed ID is now an active member's, it is held, and stays held until its own member is active again.
     * - A mapping saved before rosterIds were kept gets the rosterId of the active member who holds its exact typed ID: the
     *   member it signs in today, so the fill-in changes nobody's scans. While no active member holds it (a member
     *   deactivated for the off-season, say), it stays as it is, refused locally, and a later poll tries again. Accepted
     *   trade-off: a member later given that ID inherits the unconfirmed badge, as a kiosk matching typed IDs would.
     * A roster with no members is not usable: it changes nothing.
     * Returns { changes: [{ id, rosterId, from, to }], holds: [{ id, rosterId, held }], filled: number }.
     */
    rekeyByRoster(roster) {
      return exclusive(async () => {
        const members = rosterIdentities(roster);
        if (!members || !members.size) return { changes: [], holds: [], filled: 0 };
        const byMemberId = new Map([...members].map(([rosterId, memberId]) => [memberId, rosterId]));
        const current = await load(), changes = [], holds = []; let filled = 0;
        const mappings = current.mappings.map((mapping) => {
          if (mapping.rosterId === undefined) {
            const rosterId = byMemberId.get(mapping.memberId);
            if (rosterId === undefined) return mapping;
            filled += 1; return { ...mapping, rosterId };
          }
          const { held: wasHeld, ...unheld } = mapping, to = members.get(mapping.rosterId);
          const held = to === undefined && (wasHeld !== undefined || byMemberId.has(mapping.memberId));
          let next = held ? { ...unheld, held: heldForReassignedId } : unheld;
          if (held !== (wasHeld !== undefined)) holds.push({ id: mapping.id, rosterId: mapping.rosterId, held });
          if (to !== undefined && to !== mapping.memberId) { next = { ...next, memberId: to }; changes.push({ id: mapping.id, rosterId: mapping.rosterId, from: mapping.memberId, to }); }
          return next;
        });
        if (changes.length || holds.length || filled) await persist({ ...current, mappings });
        return { changes, holds, filled };
      });
    },
  };
}
