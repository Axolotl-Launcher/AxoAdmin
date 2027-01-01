#!/usr/bin/env node
// One-time migration helper: copies legacy Supabase `announcements` rows into the
// announcements service as translated `AnnouncementWrite` documents.
//
// Default mode is a read-only preview: it prints the full converted payloads and
// never calls the announcements admin API. Pass `--execute` only after reviewing
// output. Any row that cannot be converted is reported as skipped and makes the
// script exit non-zero, so the operator can fix it before running `--execute`.
//
// Usage:
//   SUPABASE_URL=https://<project>.supabase.co \
//   SUPABASE_SERVICE_ROLE_KEY=<service-role-key> \
//   node scripts/migrate-supabase-announcements.mjs
//
//   # after review, write drafts and restore published/archived state:
//   ANNOUNCEMENTS_ORIGIN=http://127.0.0.1:8081 \
//   ANNOUNCEMENTS_ADMIN_TOKEN=<token> \
//   SUPABASE_URL=https://<project>.supabase.co \
//   SUPABASE_SERVICE_ROLE_KEY=<service-role-key> \
//   node scripts/migrate-supabase-announcements.mjs --execute
//
// Options:
//   --file <path>       read exported Supabase rows from a JSON file instead of REST
//   --operator <s>      X-Axl-Operator value sent to the announcements service
//   --state <path>      idempotency state file (default: .announcements-migration-state.json in cwd)
//   --only <ids>        comma-separated legacy row ids to process/resume (others untouched)
//   --execute           actually write to the announcements service (default is preview)
//
// Mapping notes:
// - translations: one zh-CN translation built from title/summary/content/action_*.
// - placements: ["banner", "list"].
// - targeting: target_version -> version_range "=<semver>"; target_channel stable -> release,
//   beta -> beta; neither -> {all:true}. A non-strict-SemVer target_version is a conversion
//   failure (the row is skipped and the script exits non-zero) so a version-targeted notice
//   can never silently become an all-users/channel-only notice.
// - status: draft -> draft; published -> create + publish; archived -> create + publish +
//   withdraw (withdrawn is terminal and not delivered). Rows are never deleted upstream.
//
// Idempotency:
// - `--execute` persists a state file mapping legacy row id to
//   { announcementId, stage: "created"|"published"|"withdrawn"|"done", revision?, updatedAt }.
//   The state file is written atomically after every step.
// - Rows with stage `done` are skipped. Rows with a saved `announcementId` fetch the current
//   announcement/revision and only perform the missing transitions; a saved id is never
//   created again (a missing record fails the row instead).
// - If a create request fails with a network error or 5xx (the server may still have created
//   the record), the script lists all announcements and looks for an exact payload match among
//   records not already mapped in state: one match is adopted and reconciled, zero matches are
//   marked `unresolved` (retried safely on the next run), and multiple matches are marked
//   `ambiguous` and fail without creating anything.
// - State stages `unresolved`/`ambiguous` re-run reconciliation before any retry of creation.

const DEFAULT_STATE_PATH = ".announcements-migration-state.json";
const LIST_PAGE_LIMIT = 100;
const STATE_STAGES = new Set(["created", "published", "withdrawn", "done", "unresolved", "ambiguous"]);

const args = process.argv.slice(2);
const execute = args.includes("--execute");
function flagValue(name) {
  const index = args.indexOf(name);
  if (index === -1) return undefined;
  const value = args[index + 1];
  if (value === undefined || value.startsWith("--")) {
    throw new Error(`${name} requires a value`);
  }
  return value;
}

const semverRe = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/;
const numericIdentifierRe = /^(?:0|[1-9][0-9]*)$/;
const languageTagRe = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;
const priorities = new Set(["low", "normal", "high", "critical"]);
const types = new Set(["modal", "notification"]);
const legacyStatuses = new Set(["draft", "published", "archived"]);

function codePointLength(value) {
  return [...value].length;
}

function isValidSemverIdentifierList(value, numericAware) {
  if (value === undefined) return true;
  const parts = value.split(".");
  if (parts.length === 0) return false;
  for (const part of parts) {
    if (part === "") return false;
    if (!/^[0-9A-Za-z-]+$/.test(part)) return false;
    if (numericAware && /^[0-9]+$/.test(part) && !numericIdentifierRe.test(part)) return false;
  }
  return true;
}

/** Strict SemVer 2.0.0 parser matching the announcements service (`parseSemVer`). */
function isStrictSemver(value) {
  const match = semverRe.exec(value);
  if (match === null) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return false;
  }
  return isValidSemverIdentifierList(match[4], true) && isValidSemverIdentifierList(match[5], false);
}

function isValidLanguageTag(value) {
  return value.length >= 2 && value.length <= 35 && languageTagRe.test(value);
}

function emptyToNull(value) {
  if (value === null || value === undefined) return null;
  const trimmed = String(value).trim();
  return trimmed === "" ? null : trimmed;
}

function normalizeIso(value, field) {
  if (value === null || value === undefined || value === "") return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new Error(`${field} is not a valid date-time`);
  return date.toISOString();
}

function validActionUrl(raw) {
  const value = emptyToNull(raw);
  if (value === null) return null;
  if (value.length > 2048 || /\s/.test(value)) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (url.hostname === "" || url.username !== "" || url.password !== "" || url.hash !== "") return null;
    return value;
  } catch {
    return null;
  }
}

function convertRow(row) {
  if (row === null || typeof row !== "object" || Array.isArray(row)) {
    throw new Error("row must be an object");
  }
  const id = emptyToNull(row.id);
  if (id === null) throw new Error("id is required for migration state tracking");
  const warnings = [];

  let lang = emptyToNull(row.lang) ?? "zh-CN";
  if (!isValidLanguageTag(lang)) {
    warnings.push(`lang "${lang}" is not a BCP 47-like tag, using zh-CN`);
    lang = "zh-CN";
  }

  const title = emptyToNull(row.title);
  if (title === null || codePointLength(title) > 120) {
    throw new Error("title must be non-empty and at most 120 characters");
  }
  const content = emptyToNull(row.content);
  if (content === null || codePointLength(content) > 20000) {
    throw new Error("content must be non-empty and at most 20000 characters");
  }
  const summary = emptyToNull(row.summary);
  if (summary !== null && codePointLength(summary) > 300) {
    throw new Error("summary exceeds 300 characters");
  }

  let actionLabel = emptyToNull(row.action_label);
  let actionUrl = validActionUrl(row.action_url);
  if (actionUrl === null && emptyToNull(row.action_url) !== null) {
    warnings.push("action_url is invalid for the announcements service (http/https, no credentials/fragment); dropping action pair");
  }
  if (actionUrl === null || actionLabel === null) {
    if ((actionLabel === null) !== (actionUrl === null)) warnings.push("action_label/action_url must be paired; dropping both");
    actionLabel = null;
    actionUrl = null;
  } else if (codePointLength(actionLabel) > 80) {
    throw new Error("action_label exceeds 80 characters");
  }

  const priority = priorities.has(row.priority) ? row.priority : "normal";
  if (priority !== row.priority) warnings.push(`unknown priority "${row.priority}", using normal`);
  const type = row.type === null || row.type === undefined || row.type === "" ? null : types.has(row.type) ? row.type : null;
  if (row.type && !types.has(row.type)) warnings.push(`unknown type "${row.type}", using null`);

  const targeting = {};
  const targetVersion = emptyToNull(row.target_version);
  if (targetVersion !== null) {
    if (!isStrictSemver(targetVersion)) {
      throw new Error(`target_version "${targetVersion}" is not strict SemVer and cannot be mapped`);
    }
    targeting.version_range = "=" + targetVersion;
  }
  const targetChannel = emptyToNull(row.target_channel);
  if (targetChannel === "stable") targeting.channels = ["release"];
  else if (targetChannel === "beta") targeting.channels = ["beta"];
  else if (targetChannel !== null) warnings.push(`unknown target_channel "${targetChannel}" ignored`);

  const startsAt = normalizeIso(row.starts_at, "starts_at");
  const endsAt = normalizeIso(row.ends_at, "ends_at");
  if (endsAt !== null && (startsAt === null || Date.parse(endsAt) <= Date.parse(startsAt))) {
    throw new Error("ends_at must be after starts_at");
  }

  const payload = {
    translations: [
      {
        lang,
        title,
        summary,
        content_markdown: content,
        action_label: actionLabel,
        action_url: actionUrl,
      },
    ],
    placements: ["banner", "list"],
    priority,
    type,
    targeting: Object.keys(targeting).length > 0 ? targeting : { all: true },
    starts_at: startsAt,
    ends_at: endsAt,
    notify_on_edit: false,
    default_lang: lang,
  };

  const oldStatus = row.status ?? "draft";
  const knownStatus = legacyStatuses.has(oldStatus);
  if (!knownStatus) warnings.push(`unknown status "${oldStatus}", importing as draft`);
  return {
    legacyId: id,
    payload,
    oldStatus: knownStatus ? oldStatus : "draft",
    warnings,
  };
}

async function loadRows() {
  const file = flagValue("--file");
  if (file !== undefined) {
    const { readFile } = await import("node:fs/promises");
    const parsed = JSON.parse(await readFile(file, "utf8"));
    if (!Array.isArray(parsed)) throw new Error("--file must contain a JSON array of announcements rows");
    return parsed;
  }
  const supabaseUrl = (process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || "").trim().replace(/\/+$/, "");
  const key = (process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();
  if (!supabaseUrl || !key) throw new Error("Set SUPABASE_URL (or NEXT_PUBLIC_SUPABASE_URL) and SUPABASE_SERVICE_ROLE_KEY, or pass --file <export.json>");
  const response = await fetch(`${supabaseUrl}/rest/v1/announcements?select=*&order=created_at.asc`, {
    headers: { apikey: key, authorization: `Bearer ${key}`, accept: "application/json" },
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error(`Supabase export failed with HTTP ${response.status}`);
  const rows = await response.json();
  if (!Array.isArray(rows)) throw new Error("Supabase export did not return an array");
  return rows;
}

async function adminFetch(origin, token, method, path, body, ifMatch, operator) {
  const headers = { accept: "application/json", authorization: `Bearer ${token}` };
  if (operator) headers["x-axl-operator"] = operator.slice(0, 128);
  if (ifMatch !== undefined) headers["if-match"] = `"${ifMatch}"`;
  const init = { method, headers, signal: AbortSignal.timeout(15000) };
  if (body !== undefined) {
    headers["content-type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  const response = await fetch(`${origin.replace(/\/+$/, "")}${path}`, init);
  if (response.status === 204) return null;
  const text = await response.text();
  let payload = null;
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    payload = null;
  }
  if (!response.ok) {
    const message = payload?.error?.message ?? payload?.message ?? `HTTP ${response.status}`;
    const code = payload?.error?.code ?? payload?.code ?? "unknown";
    const error = new Error(`${code}: ${message}`);
    error.status = response.status;
    throw error;
  }
  return payload;
}

function isAmbiguousCreateError(error) {
  if (error && typeof error === "object" && typeof error.ambiguousCreate === "boolean") {
    return error.ambiguousCreate;
  }
  const status = error && typeof error === "object" ? error.status : undefined;
  if (typeof status !== "number") return true; // network error, timeout, abort
  return status >= 500;
}

async function loadState(statePath) {
  const { readFile } = await import("node:fs/promises");
  let raw;
  try {
    raw = await readFile(statePath, "utf8");
  } catch (error) {
    if (error && error.code === "ENOENT") return { version: 1, rows: {} };
    throw error;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`state file ${statePath} is not valid JSON`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`state file ${statePath} must contain a JSON object`);
  }
  if (parsed.rows === null || typeof parsed.rows !== "object" || Array.isArray(parsed.rows)) {
    throw new Error(`state file ${statePath} must contain a "rows" object`);
  }
  for (const [key, entry] of Object.entries(parsed.rows)) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error(`state entry for row ${key} must be an object`);
    }
    if (typeof entry.stage !== "string" || !STATE_STAGES.has(entry.stage)) {
      throw new Error(`state entry for row ${key} has invalid stage "${entry.stage}"`);
    }
    if (entry.announcementId !== null && entry.announcementId !== undefined && typeof entry.announcementId !== "string") {
      throw new Error(`state entry for row ${key} has invalid announcementId`);
    }
  }
  return { version: parsed.version ?? 1, rows: parsed.rows };
}

async function saveState(statePath, state) {
  const { mkdir, rename, writeFile } = await import("node:fs/promises");
  const { basename, dirname, join } = await import("node:path");
  const directory = dirname(statePath);
  await mkdir(directory, { recursive: true });
  const tempPath = join(
    directory,
    `.${basename(statePath)}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`,
  );
  await writeFile(tempPath, JSON.stringify(state, null, 2) + "\n", "utf8");
  await rename(tempPath, statePath);
}

function setRowState(state, key, patch) {
  state.rows[key] = { ...patch, updatedAt: new Date().toISOString() };
}

function normalizeTargetingForCompare(targeting) {
  if (!targeting || typeof targeting !== "object") return {};
  if (targeting.all === true) return { all: true };
  const result = {};
  if (Array.isArray(targeting.channels) && targeting.channels.length > 0) result.channels = [...targeting.channels];
  if (typeof targeting.version_range === "string" && targeting.version_range !== "") {
    result.version_range = targeting.version_range;
  }
  if (Array.isArray(targeting.platforms) && targeting.platforms.length > 0) result.platforms = [...targeting.platforms];
  if (Array.isArray(targeting.package_kinds) && targeting.package_kinds.length > 0) {
    result.package_kinds = [...targeting.package_kinds];
  }
  if (typeof targeting.recommended_version_range === "string" && targeting.recommended_version_range !== "") {
    result.recommended_version_range = targeting.recommended_version_range;
  }
  return result;
}

function comparableTranslation(translation) {
  return {
    lang: translation?.lang ?? null,
    title: translation?.title ?? null,
    summary: translation?.summary ?? null,
    content_markdown: translation?.content_markdown ?? null,
    action_label: translation?.action_label ?? null,
    action_url: translation?.action_url ?? null,
  };
}

function comparablePayload(source) {
  const translations = Array.isArray(source?.translations) ? source.translations : [];
  return {
    placements: Array.isArray(source?.placements) ? [...source.placements] : [],
    priority: source?.priority ?? null,
    type: source?.type ?? null,
    targeting: normalizeTargetingForCompare(source?.targeting),
    starts_at: source?.starts_at ?? null,
    ends_at: source?.ends_at ?? null,
    translations: translations.map(comparableTranslation),
  };
}

function samePayload(candidate, payload) {
  const candidateComparable = comparablePayload(candidate);
  const payloadComparable = comparablePayload(payload);
  // When starts_at was null, the wire shape derives it from published_at/created_at.
  if (payloadComparable.starts_at === null) candidateComparable.starts_at = null;
  return JSON.stringify(candidateComparable) === JSON.stringify(payloadComparable);
}

async function listAllAnnouncements(origin, token, operator) {
  const items = [];
  const seenCursors = new Set();
  let cursor = null;
  for (let page = 0; page < 10000; page += 1) {
    const query = new URLSearchParams({ limit: String(LIST_PAGE_LIMIT) });
    if (cursor) query.set("cursor", cursor);
    const payload = await adminFetch(
      origin,
      token,
      "GET",
      `/v1/admin/announcements?${query.toString()}`,
      undefined,
      undefined,
      operator,
    );
    if (!payload || !Array.isArray(payload.items)) {
      throw new Error("announcements list returned an invalid payload");
    }
    items.push(...payload.items);
    const next = payload.next_cursor ?? null;
    if (!next) break;
    if (seenCursors.has(next)) throw new Error("announcements list pagination loop detected");
    seenCursors.add(next);
    cursor = next;
  }
  return items;
}

async function findMatchingAnnouncements(origin, token, operator, payload, mappedIds) {
  const records = await listAllAnnouncements(origin, token, operator);
  const matches = [];
  for (const record of records) {
    if (!record || typeof record.id !== "string" || record.id === "") continue;
    if (mappedIds.has(record.id)) continue;
    if (samePayload(record, payload)) {
      matches.push(record);
      if (matches.length > 1) break;
    }
  }
  return matches;
}

function storedStatusOf(status) {
  if (status === "draft") return "draft";
  if (status === "withdrawn") return "withdrawn";
  if (status === "scheduled" || status === "active" || status === "expired") return "published";
  throw new Error(`unexpected announcement status "${status}"`);
}

async function applyTransitions(context, entry, label, announcementId, current, { resumed }) {
  const { origin, token, operator, state, statePath, counters } = context;
  const key = entry.legacyId;
  let record = current;
  let revision = record.revision;

  if (entry.oldStatus === "published") {
    const stored = storedStatusOf(record.status);
    if (stored === "withdrawn") {
      throw new Error(`announcement ${announcementId} is withdrawn and cannot be published again`);
    }
    if (stored === "draft") {
      record = await adminFetch(
        origin,
        token,
        "POST",
        `/v1/admin/announcements/${encodeURIComponent(announcementId)}/publish`,
        undefined,
        revision,
        operator,
      );
      if (!record || typeof record.id !== "string") throw new Error("publish response did not include an announcement");
      revision = record.revision;
      counters.published += 1;
      setRowState(state, key, { announcementId, stage: "published", revision });
      await saveState(statePath, state);
    }
  } else if (entry.oldStatus === "archived") {
    if (storedStatusOf(record.status) === "draft") {
      record = await adminFetch(
        origin,
        token,
        "POST",
        `/v1/admin/announcements/${encodeURIComponent(announcementId)}/publish`,
        undefined,
        revision,
        operator,
      );
      if (!record || typeof record.id !== "string") throw new Error("publish response did not include an announcement");
      revision = record.revision;
      counters.published += 1;
      setRowState(state, key, { announcementId, stage: "published", revision });
      await saveState(statePath, state);
    }
    if (storedStatusOf(record.status) === "published") {
      record = await adminFetch(
        origin,
        token,
        "POST",
        `/v1/admin/announcements/${encodeURIComponent(announcementId)}/withdraw`,
        undefined,
        revision,
        operator,
      );
      if (!record || typeof record.id !== "string") throw new Error("withdraw response did not include an announcement");
      revision = record.revision;
      counters.withdrawn += 1;
      setRowState(state, key, { announcementId, stage: "withdrawn", revision });
      await saveState(statePath, state);
    }
  }

  setRowState(state, key, { announcementId, stage: "done", revision });
  await saveState(statePath, state);
  console.log(
    `${label}: ${resumed ? "resumed" : "completed"} announcement=${announcementId} status=${record.status} old_status=${entry.oldStatus}`,
  );
}

async function processRow(entry, context) {
  const { origin, token, operator, state, statePath, mappedIds, counters } = context;
  const key = entry.legacyId;
  const label = `row ${entry.index} id=${key}`;
  const existing = state.rows[key];

  if (existing && existing.stage === "done") {
    counters.alreadyDone += 1;
    if (existing.announcementId) mappedIds.add(existing.announcementId);
    console.log(`${label}: already done (announcement=${existing.announcementId ?? "unknown"})`);
    return;
  }

  if (existing?.announcementId) mappedIds.add(existing.announcementId);
  let announcementId = existing?.announcementId ?? null;

  if (!announcementId && existing && (existing.stage === "ambiguous" || existing.stage === "unresolved")) {
    const matches = await findMatchingAnnouncements(origin, token, operator, entry.payload, mappedIds);
    if (matches.length === 1) {
      const adopted = matches[0];
      announcementId = adopted.id;
      mappedIds.add(announcementId);
      counters.reconciled += 1;
      setRowState(state, key, { announcementId, stage: "created", revision: adopted.revision });
      await saveState(statePath, state);
      console.log(`${label}: reconciled existing announcement=${announcementId} after previous ambiguous create`);
      await applyTransitions(context, entry, label, announcementId, adopted, { resumed: false });
      return;
    }
    if (matches.length > 1) {
      const candidateIds = matches.map((record) => record.id);
      setRowState(state, key, {
        announcementId: null,
        stage: "ambiguous",
        candidateIds,
        lastError: "multiple matching announcements found",
      });
      await saveState(statePath, state);
      throw new Error(
        `ambiguous create: multiple matching announcements found (${candidateIds.join(", ")}); resolve manually before retrying`,
      );
    }
    // No existing match: safe to clear the marker and retry creation.
    delete state.rows[key];
    await saveState(statePath, state);
  }

  if (announcementId) {
    const record = await adminFetch(
      origin,
      token,
      "GET",
      `/v1/admin/announcements/${encodeURIComponent(announcementId)}`,
      undefined,
      undefined,
      operator,
    );
    if (!record || typeof record.id !== "string") {
      throw new Error(`announcement ${announcementId} could not be loaded`);
    }
    counters.resumed += 1;
    await applyTransitions(context, entry, label, announcementId, record, { resumed: true });
    return;
  }

  let created;
  try {
    created = await adminFetch(origin, token, "POST", "/v1/admin/announcements", entry.payload, undefined, operator);
    if (!created || typeof created.id !== "string" || created.id === "") {
      const error = new Error("create response did not include an announcement id");
      error.ambiguousCreate = true;
      throw error;
    }
  } catch (error) {
    if (!isAmbiguousCreateError(error)) throw error;
    const message = error instanceof Error ? error.message : String(error);
    const matches = await findMatchingAnnouncements(origin, token, operator, entry.payload, mappedIds);
    if (matches.length === 1) {
      const adopted = matches[0];
      announcementId = adopted.id;
      mappedIds.add(announcementId);
      counters.reconciled += 1;
      setRowState(state, key, { announcementId, stage: "created", revision: adopted.revision });
      await saveState(statePath, state);
      console.log(`${label}: reconciled existing announcement=${announcementId} after ambiguous create error`);
      await applyTransitions(context, entry, label, announcementId, adopted, { resumed: false });
      return;
    }
    if (matches.length > 1) {
      const candidateIds = matches.map((record) => record.id);
      setRowState(state, key, {
        announcementId: null,
        stage: "ambiguous",
        candidateIds,
        lastError: message,
      });
      await saveState(statePath, state);
      throw new Error(
        `ambiguous create failure: multiple matching announcements found (${candidateIds.join(", ")}); resolve manually before retrying (${message})`,
      );
    }
    setRowState(state, key, { announcementId: null, stage: "unresolved", lastError: message });
    await saveState(statePath, state);
    throw new Error(`create failed ambiguously and no matching announcement was found; retryable on next run (${message})`);
  }

  announcementId = created.id;
  mappedIds.add(announcementId);
  counters.created += 1;
  setRowState(state, key, { announcementId, stage: "created", revision: created.revision });
  await saveState(statePath, state);
  await applyTransitions(context, entry, label, announcementId, created, { resumed: false });
}

async function main() {
  const allRows = await loadRows();
  const onlyRaw = flagValue("--only");
  let onlyIds = null;
  if (onlyRaw !== undefined) {
    onlyIds = new Set(onlyRaw.split(",").map((value) => value.trim()).filter((value) => value !== ""));
    if (onlyIds.size === 0) throw new Error("--only requires at least one legacy row id");
  }
  let rows = allRows;
  if (onlyIds !== null) {
    const present = new Set(allRows.map((row) => emptyToNull(row?.id)).filter((id) => id !== null));
    const missing = [...onlyIds].filter((id) => !present.has(id));
    if (missing.length > 0) throw new Error(`--only ids not found in source rows: ${missing.join(", ")}`);
    rows = allRows.filter((row) => onlyIds.has(emptyToNull(row?.id)));
  }

  console.log(
    `Loaded ${rows.length} Supabase announcements row(s)${onlyIds ? ` (filtered by --only from ${allRows.length})` : ""}. Mode: ${execute ? "EXECUTE (writes drafts/publish/withdraw)" : "PREVIEW (read-only)"}`,
  );
  const converted = [];
  const skipped = [];
  for (const [index, row] of rows.entries()) {
    const rowId = emptyToNull(row?.id);
    const label = `row ${index}${rowId ? ` id=${rowId}` : ""}`;
    try {
      const result = convertRow(row);
      converted.push({ index, id: result.legacyId, ...result });
      for (const warning of result.warnings) console.warn(`[${label}] warning: ${warning}`);
      if (!execute) {
        console.log(`[${label}] status=${result.oldStatus} payload=${JSON.stringify(result.payload, null, 2)}`);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      skipped.push(`${label}: ${message}`);
      console.error(`[${label}] skipped: ${message}`);
    }
  }

  if (!execute) {
    console.log(
      `Preview complete: convertible=${converted.length} skipped=${skipped.length}. Re-run with --execute to write to the announcements service.`,
    );
    if (skipped.length > 0) {
      console.error("Skipped rows:");
      for (const item of skipped) console.error(" - " + item);
      process.exitCode = 1;
    }
    return;
  }

  const origin = (process.env.ANNOUNCEMENTS_ORIGIN || "").trim();
  const token = (process.env.ANNOUNCEMENTS_ADMIN_TOKEN || "").trim();
  if (!origin || !token) throw new Error("--execute requires ANNOUNCEMENTS_ORIGIN and ANNOUNCEMENTS_ADMIN_TOKEN");
  const operator = flagValue("--operator") ?? process.env.ANNOUNCEMENTS_OPERATOR ?? "supabase-migration";
  const statePath = flagValue("--state") ?? process.env.ANNOUNCEMENTS_MIGRATION_STATE ?? DEFAULT_STATE_PATH;
  const state = await loadState(statePath);

  const mappedIds = new Set();
  for (const entry of Object.values(state.rows)) {
    if (entry && typeof entry.announcementId === "string" && entry.announcementId !== "") {
      mappedIds.add(entry.announcementId);
    }
  }

  const counters = { created: 0, published: 0, withdrawn: 0, resumed: 0, reconciled: 0, alreadyDone: 0 };
  const failures = [];
  const context = { origin, token, operator, state, statePath, mappedIds, counters };

  for (const entry of converted) {
    const label = `row ${entry.index} id=${entry.id}`;
    try {
      await processRow(entry, context);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failures.push(`${label}: ${message}`);
      console.error(`${label}: failed: ${message}`);
    }
  }

  console.log(
    `Migration complete: created=${counters.created} published=${counters.published} withdrawn=${counters.withdrawn} resumed=${counters.resumed} reconciled=${counters.reconciled} already_done=${counters.alreadyDone} skipped=${skipped.length} failed=${failures.length}`,
  );
  if (skipped.length > 0) {
    console.error("Skipped rows:");
    for (const item of skipped) console.error(" - " + item);
  }
  if (failures.length > 0) {
    console.error("Failures:");
    for (const failure of failures) console.error(" - " + failure);
  }
  if (skipped.length > 0 || failures.length > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
