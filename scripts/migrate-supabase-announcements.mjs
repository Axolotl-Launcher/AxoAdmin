#!/usr/bin/env node
// One-time migration helper: copies legacy Supabase `announcements` rows into the
// announcements service as translated `AnnouncementWrite` documents.
//
// Default mode is a read-only preview: it prints the converted payloads and never
// calls the announcements admin API. Pass `--execute` only after reviewing output.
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
// Alternatives:
//   --file <path>   read exported Supabase rows from a JSON file instead of REST
//   --operator <s>  X-Axl-Operator value sent to the announcements service
//
// Mapping notes:
// - translations: one zh-CN translation built from title/summary/content/action_*.
// - placements: ["banner", "list"].
// - targeting: target_version -> version_range "=<semver>"; target_channel stable -> release,
//   beta -> beta; neither -> {all:true}. Non-SemVer target_version rows are rejected in
//   preview with a warning so they can be fixed manually before --execute.
// - status: draft -> draft; published -> create + publish; archived -> create + publish +
//   withdraw (withdrawn is terminal and not delivered). Rows are never deleted upstream.

const PAYLOAD_PREVIEW_LIMIT = 200;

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

const semverRe = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const languageTagRe = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;
const priorities = new Set(["low", "normal", "high", "critical"]);
const types = new Set(["modal", "notification"]);

function emptyToNull(value) {
  if (value === null || value === undefined) return null;
  const trimmed = String(value).trim();
  return trimmed === "" ? null : trimmed;
}

function normalizeIso(value) {
  if (value === null || value === undefined || value === "") return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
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
  const warnings = [];
  const lang = emptyToNull(row.lang) ?? "zh-CN";
  if (!languageTagRe.test(lang)) warnings.push(`lang "${lang}" is not a BCP 47-like tag, using zh-CN`);
  const title = emptyToNull(row.title);
  if (title === null || title.length > 120) throw new Error("title must be 1-120 characters");
  const content = emptyToNull(row.content);
  if (content === null || content.length > 20000) throw new Error("content must be 1-20000 characters");
  const summary = emptyToNull(row.summary);
  if (summary !== null && summary.length > 300) throw new Error("summary exceeds 300 characters");
  let actionLabel = emptyToNull(row.action_label);
  let actionUrl = validActionUrl(row.action_url);
  if (actionUrl === null && emptyToNull(row.action_url) !== null) {
    warnings.push("action_url is invalid for the announcements service (http/https, no credentials/fragment); dropping action pair");
  }
  if (actionUrl === null || actionLabel === null) {
    if ((actionLabel === null) !== (actionUrl === null)) warnings.push("action_label/action_url must be paired; dropping both");
    actionLabel = null;
    actionUrl = null;
  } else if (actionLabel.length > 80) {
    throw new Error("action_label exceeds 80 characters");
  }

  const priority = priorities.has(row.priority) ? row.priority : "normal";
  if (priority !== row.priority) warnings.push(`unknown priority "${row.priority}", using normal`);
  const type = row.type === null || row.type === undefined || row.type === "" ? null : types.has(row.type) ? row.type : null;
  if (row.type && !types.has(row.type)) warnings.push(`unknown type "${row.type}", using null`);

  const targeting = {};
  const targetVersion = emptyToNull(row.target_version);
  if (targetVersion !== null) {
    if (semverRe.test(targetVersion)) targeting.version_range = "=" + targetVersion;
    else warnings.push(`target_version "${targetVersion}" is not strict SemVer; set targeting manually`);
  }
  const targetChannel = emptyToNull(row.target_channel);
  if (targetChannel === "stable") targeting.channels = ["release"];
  else if (targetChannel === "beta") targeting.channels = ["beta"];
  else if (targetChannel !== null) warnings.push(`unknown target_channel "${targetChannel}" ignored`);

  const startsAt = normalizeIso(row.starts_at);
  const endsAt = normalizeIso(row.ends_at);
  if (endsAt !== null && endsAt !== "" && (startsAt === null || Date.parse(endsAt) <= Date.parse(startsAt))) {
    throw new Error("ends_at must be after starts_at");
  }

  const payload = {
    translations: [
      {
        lang: languageTagRe.test(lang) ? lang : "zh-CN",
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
    default_lang: languageTagRe.test(lang) ? lang : "zh-CN",
  };

  const oldStatus = row.status ?? "draft";
  if (!["draft", "published", "archived"].includes(oldStatus)) {
    warnings.push(`unknown status "${oldStatus}", importing as draft`);
  }
  return { payload, oldStatus: ["draft", "published", "archived"].includes(oldStatus) ? oldStatus : "draft", warnings };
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

async function main() {
  const rows = await loadRows();
  console.log(`Loaded ${rows.length} Supabase announcements row(s). Mode: ${execute ? "EXECUTE (writes drafts/publish/withdraw)" : "PREVIEW (read-only)"}`);
  const converted = [];
  for (const [index, row] of rows.entries()) {
    try {
      const result = convertRow(row);
      converted.push({ index, id: row.id, ...result });
      for (const warning of result.warnings) console.warn(`[row ${index}${row.id ? ` id=${row.id}` : ""}] warning: ${warning}`);
      if (!execute) {
        const preview = JSON.stringify(result.payload);
        console.log(`[row ${index}${row.id ? ` id=${row.id}` : ""}] status=${result.oldStatus} payload=${preview.length > PAYLOAD_PREVIEW_LIMIT ? preview.slice(0, PAYLOAD_PREVIEW_LIMIT) + "…" : preview}`);
      }
    } catch (error) {
      console.error(`[row ${index}${row.id ? ` id=${row.id}` : ""}] skipped: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  if (!execute) {
    console.log(`Preview complete: ${converted.length} convertible row(s). Re-run with --execute to write to the announcements service.`);
    return;
  }

  const origin = (process.env.ANNOUNCEMENTS_ORIGIN || "").trim();
  const token = (process.env.ANNOUNCEMENTS_ADMIN_TOKEN || "").trim();
  if (!origin || !token) throw new Error("--execute requires ANNOUNCEMENTS_ORIGIN and ANNOUNCEMENTS_ADMIN_TOKEN");
  const operator = flagValue("--operator") ?? process.env.ANNOUNCEMENTS_OPERATOR ?? "supabase-migration";

  const failures = [];
  let created = 0;
  let published = 0;
  let withdrawn = 0;
  for (const entry of converted) {
    const label = `row ${entry.index}${entry.id ? ` id=${entry.id}` : ""}`;
    try {
      const createdAnnouncement = await adminFetch(origin, token, "POST", "/v1/admin/announcements", entry.payload, undefined, operator);
      created += 1;
      let current = createdAnnouncement;
      if (entry.oldStatus === "published" || entry.oldStatus === "archived") {
        current = await adminFetch(origin, token, "POST", `/v1/admin/announcements/${encodeURIComponent(current.id)}/publish`, undefined, current.revision, operator);
        published += 1;
      }
      if (entry.oldStatus === "archived") {
        current = await adminFetch(origin, token, "POST", `/v1/admin/announcements/${encodeURIComponent(current.id)}/withdraw`, undefined, current.revision, operator);
        withdrawn += 1;
      }
      console.log(`${label}: created=${current.id} status=${current.status} old_status=${entry.oldStatus}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failures.push(`${label}: ${message}`);
      console.error(`${label}: failed: ${message}`);
    }
  }
  console.log(`Migration complete: created=${created} published=${published} withdrawn=${withdrawn} failed=${failures.length}`);
  if (failures.length > 0) {
    console.error("Failures:");
    for (const failure of failures) console.error(" - " + failure);
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
