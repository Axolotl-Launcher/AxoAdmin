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
type Action = "publish" | "withdraw";

async function run(request: Request, context: Context, action: Action) {
  try {
    const session = await admin(request);
    const id = assertAnnouncementId((await context.params).id);
    const payload = await optionalBody(request);
    const revision = revisionFromRequest(request, payload, { required: false });
    const updated = await announcementsFetch<AdminAnnouncement>({
      method: "POST",
      path: `/v1/admin/announcements/${encodeURIComponent(id)}/${action}`,
      operator: operatorFromSession(session),
      ifMatch: revision,
    });
    await recordAudit(request, action, "announcement", updated.id, {
      title: defaultTranslationOf(updated)?.title ?? "",
      revision: updated.revision,
      status: updated.status,
    });
    return jsonResponse(updated);
  } catch (error) {
    return failure(error);
  }
}

export async function POST(request: Request, context: Context) {
  return run(request, context, "publish");
}
