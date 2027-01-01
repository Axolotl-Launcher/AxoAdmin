import {
  AnnouncementError,
  admin,
  announcementsFetch,
  assertAnnouncementId,
  body,
  failure,
  jsonResponse,
  operatorFromSession,
  revisionFromRequest,
} from "@/lib/announcements/server";
import { announcementWriteSchema, type AdminAnnouncement } from "@/lib/announcements/schema";
import { defaultTranslationOf } from "@/lib/announcements/form";
import { recordAudit } from "@/lib/audit";

type Context = { params: Promise<{ id: string }> };

async function idFrom(context: Context) {
  return assertAnnouncementId((await context.params).id);
}

function upstreamPath(id: string, suffix = "") {
  return `/v1/admin/announcements/${encodeURIComponent(id)}${suffix}`;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new AnnouncementError("无效 JSON", 400, "invalid_json");
  }
  return value as Record<string, unknown>;
}

export async function PATCH(request: Request, context: Context) {
  try {
    const session = await admin(request);
    const id = await idFrom(context);
    const record = asRecord(await body(request));
    const revision = revisionFromRequest(request, record, { required: true });
    const payload = { ...record };
    delete payload.revision;
    const input = announcementWriteSchema.parse(payload);
    const updated = await announcementsFetch<AdminAnnouncement>({
      method: "PATCH",
      path: upstreamPath(id),
      body: input,
      operator: operatorFromSession(session),
      ifMatch: revision,
    });
    await recordAudit(request, "update", "announcement", updated.id, {
      title: defaultTranslationOf(updated)?.title ?? "",
      revision: updated.revision,
      notify_revision: updated.notify_revision,
    });
    return jsonResponse(updated);
  } catch (error) {
    return failure(error);
  }
}

export async function DELETE(request: Request, context: Context) {
  try {
    const session = await admin(request);
    const id = await idFrom(context);
    const revision = revisionFromRequest(request, undefined, { required: false });
    let title = "";
    try {
      const current = await announcementsFetch<AdminAnnouncement>({ path: upstreamPath(id) });
      title = defaultTranslationOf(current)?.title ?? "";
    } catch (error) {
      if (error instanceof AnnouncementError && error.status === 404) throw error;
      // The audit title is best-effort; deletion still enforces draft state and If-Match upstream.
    }
    await announcementsFetch<void>({
      method: "DELETE",
      path: upstreamPath(id),
      operator: operatorFromSession(session),
      ifMatch: revision,
    });
    await recordAudit(request, "delete", "announcement", id, {
      title,
      ...(revision !== undefined ? { revision } : {}),
    });
    return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
  } catch (error) {
    return failure(error);
  }
}
