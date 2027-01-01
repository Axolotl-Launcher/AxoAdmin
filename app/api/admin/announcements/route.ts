import {
  admin,
  announcementsFetch,
  body,
  failure,
  jsonResponse,
  operatorFromSession,
} from "@/lib/announcements/server";
import { announcementWriteSchema, type AdminAnnouncement, type AnnouncementList } from "@/lib/announcements/schema";
import { defaultTranslationOf } from "@/lib/announcements/form";
import { recordAudit } from "@/lib/audit";

const ALLOWED_QUERY = ["status", "lang", "version", "limit", "cursor"] as const;
const MAX_LIST_ITEMS = 500;
const PAGE_SIZE = 100;

export async function GET(request: Request) {
  try {
    await admin(request);
    const incoming = new URL(request.url).searchParams;
    const baseQuery = new URLSearchParams();
    for (const key of ALLOWED_QUERY) {
      const value = incoming.get(key);
      if (value !== null && value !== "") baseQuery.set(key, value);
    }
    const explicitPaging = baseQuery.has("limit") || baseQuery.has("cursor");
    if (explicitPaging) {
      const page = await announcementsFetch<AnnouncementList>({
        path: "/v1/admin/announcements",
        query: baseQuery,
      });
      return jsonResponse(page);
    }
    // The admin page historically showed up to 500 recent announcements. The
    // announcements service caps each page at 100 items, so walk its cursor a
    // bounded number of times to preserve that view.
    const items: AdminAnnouncement[] = [];
    let cursor: string | null = null;
    for (let index = 0; index < Math.ceil(MAX_LIST_ITEMS / PAGE_SIZE); index += 1) {
      const query = new URLSearchParams(baseQuery);
      query.set("limit", String(PAGE_SIZE));
      if (cursor) query.set("cursor", cursor);
      const page = await announcementsFetch<AnnouncementList>({
        path: "/v1/admin/announcements",
        query,
      });
      items.push(...page.items);
      cursor = page.next_cursor;
      if (!cursor) break;
    }
    return jsonResponse({ items, next_cursor: cursor } satisfies AnnouncementList);
  } catch (error) {
    return failure(error);
  }
}

export async function POST(request: Request) {
  try {
    const session = await admin(request);
    const input = announcementWriteSchema.parse(await body(request));
    const created = await announcementsFetch<AdminAnnouncement>({
      method: "POST",
      path: "/v1/admin/announcements",
      body: input,
      operator: operatorFromSession(session),
    });
    await recordAudit(request, "create", "announcement", created.id, {
      title: defaultTranslationOf(created)?.title ?? "",
      revision: created.revision,
      status: created.status,
    });
    return jsonResponse(created, 201);
  } catch (error) {
    return failure(error);
  }
}
