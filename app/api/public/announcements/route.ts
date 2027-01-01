import { failure, publicAnnouncementsFetch } from "@/lib/announcements/server";

// Kept identical to the historical AxoAdmin legacy public route so launcher v1
// clients and CDN caching behave the same after the switch to the announcements service.
const LEGACY_CACHE_CONTROL = "public, max-age=7200, s-maxage=7200, stale-while-revalidate=86400";
const LEGACY_CDN_CACHE_CONTROL = "public, max-age=7200";

export async function GET(request: Request) {
  try {
    const upstream = await publicAnnouncementsFetch(request);
    if (!upstream.ok) {
      return new Response(await upstream.text(), {
        status: upstream.status,
        headers: {
          "Content-Type": upstream.headers.get("content-type") ?? "application/json; charset=utf-8",
          "Cache-Control": "no-store",
          "Access-Control-Allow-Origin": "*",
        },
      });
    }
    const headers = new Headers({
      "Content-Type": upstream.headers.get("content-type") ?? "application/json; charset=utf-8",
      "Cache-Control": upstream.headers.get("cache-control") ?? LEGACY_CACHE_CONTROL,
      "Cloudflare-CDN-Cache-Control": upstream.headers.get("cloudflare-cdn-cache-control") ?? LEGACY_CDN_CACHE_CONTROL,
      "CDN-Cache-Control": upstream.headers.get("cdn-cache-control") ?? LEGACY_CDN_CACHE_CONTROL,
      "Access-Control-Allow-Origin": "*",
    });
    const etag = upstream.headers.get("etag");
    if (etag) headers.set("ETag", etag);
    if (upstream.status === 304) return new Response(null, { status: 304, headers });
    return new Response(await upstream.text(), { status: upstream.status, headers });
  } catch (error) {
    const response = failure(error);
    response.headers.set("Cache-Control", "no-store");
    response.headers.set("Access-Control-Allow-Origin", "*");
    return response;
  }
}
