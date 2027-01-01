import {
  admin,
  announcementsFetch,
  assertAnnouncementId,
  failure,
  jsonResponse,
  operatorFromSession,
  optionalBody,
  revisionFromRequest,
} from "@/lib/announcements/server";
import type { AdminAnnouncement } from "@/lib/announcements/schema";
import { defaultTranslationOf } from "@/lib/announcements/form";
import { recordAudit } from "@/lib/audit";

type Context = { params: Promise<{ id: string }> };

export async function POST(request: Request, context: Context) {
  try {
    const session = await admin(request);
    const id = assertAnnouncementId((await context.params).id);
    const payload = await optionalBody(request);
    const revision = revisionFromRequest(request, payload, { required: false });
    const updated = await announcementsFetch<AdminAnnouncement>({
      method: "POST",
      path: `/v1/admin/announcements/${encodeURIComponent(id)}/withdraw`,
      operator: operatorFromSession(session),
      ifMatch: revision,
    });
    await recordAudit(request, "withdraw", "announcement", updated.id, {
      title: defaultTranslationOf(updated)?.title ?? "",
      revision: updated.revision,
      status: updated.status,
    });
    return jsonResponse(updated);
  } catch (error) {
    return failure(error);
  }
}
