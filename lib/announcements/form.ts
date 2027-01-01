import {
  announcementWriteSchema,
  type AdminAnnouncement,
  type AnnouncementTranslation,
  type AnnouncementType,
  type AnnouncementWrite,
  type Placement,
  type Priority,
  type TargetingChannel,
  type TargetingPlatform,
} from "./schema";

export type TranslationDraft = {
  lang: string;
  title: string;
  summary: string;
  content_markdown: string;
  action_label: string;
  action_url: string;
};

export type TargetingDraft = {
  channels: TargetingChannel[];
  version_range: string;
  platforms: TargetingPlatform[];
  package_kinds: string;
  recommended_version_range: string;
};

export type AnnouncementFormState = {
  placements: Placement[];
  priority: Priority;
  type: "" | AnnouncementType;
  starts_at: string | null;
  ends_at: string | null;
  notify_on_edit: boolean;
  default_lang: string;
  targeting_mode: "all" | "targeted";
  targeting: TargetingDraft;
  translations: TranslationDraft[];
};

export function emptyTranslation(lang = ""): TranslationDraft {
  return { lang, title: "", summary: "", content_markdown: "", action_label: "", action_url: "" };
}

export function emptyTargeting(): TargetingDraft {
  return { channels: [], version_range: "", platforms: [], package_kinds: "", recommended_version_range: "" };
}

export function emptyAnnouncementForm(): AnnouncementFormState {
  return {
    placements: ["list"],
    priority: "normal",
    type: "notification",
    starts_at: null,
    ends_at: null,
    notify_on_edit: false,
    default_lang: "zh-CN",
    targeting_mode: "all",
    targeting: emptyTargeting(),
    translations: [emptyTranslation("zh-CN")],
  };
}

export function parsePackageKinds(value: string): string[] {
  const seen = new Set<string>();
  const kinds: string[] = [];
  for (const part of value.split(/[,，]/)) {
    const trimmed = part.trim();
    if (trimmed === "" || seen.has(trimmed)) continue;
    seen.add(trimmed);
    kinds.push(trimmed);
  }
  return kinds;
}

function normalizeTranslation(translation: AnnouncementTranslation): TranslationDraft {
  return {
    lang: translation.lang,
    title: translation.title,
    summary: translation.summary ?? "",
    content_markdown: translation.content_markdown,
    action_label: translation.action_label ?? "",
    action_url: translation.action_url ?? "",
  };
}

export function formFromAnnouncement(item: AdminAnnouncement): AnnouncementFormState {
  const translations = item.translations.map(normalizeTranslation);
  if (translations.length === 0) translations.push(emptyTranslation("zh-CN"));
  const fallbackLang = translations[0]?.lang || "zh-CN";
  const preferredDefault = (item.default_lang ?? item.resolved?.lang ?? "").trim();
  const matchedDefault = preferredDefault
    ? translations.find((translation) => translation.lang.toLowerCase() === preferredDefault.toLowerCase())
    : undefined;
  const defaultLang = matchedDefault?.lang ?? fallbackLang;

  const targeting = item.targeting ?? {};
  const channels = (targeting.channels ?? []).filter((channel): channel is TargetingChannel =>
    channel === "release" || channel === "beta" || channel === "canary",
  );
  const platforms = (targeting.platforms ?? []).filter((platform): platform is TargetingPlatform =>
    platform === "windows" || platform === "linux" || platform === "darwin",
  );
  const versionRange = targeting.version_range ?? "";
  const packageKinds = (targeting.package_kinds ?? []).join(", ");
  const recommendedRange = targeting.recommended_version_range ?? "";
  const hasPredicates =
    channels.length > 0 ||
    platforms.length > 0 ||
    versionRange.trim() !== "" ||
    packageKinds.trim() !== "" ||
    recommendedRange.trim() !== "";

  return {
    placements: item.placements.length > 0 ? [...new Set(item.placements)] : ["list"],
    priority: item.priority,
    type: item.type ?? "",
    starts_at: item.starts_at ?? null,
    ends_at: item.ends_at ?? null,
    notify_on_edit: false,
    default_lang: defaultLang,
    targeting_mode: targeting.all === true || !hasPredicates ? "all" : "targeted",
    targeting: {
      channels,
      version_range: versionRange,
      platforms,
      package_kinds: packageKinds,
      recommended_version_range: recommendedRange,
    },
    translations,
  };
}

/** Converts form state into an `AnnouncementWrite` payload matching the backend contract. */
export function buildAnnouncementWrite(form: AnnouncementFormState): unknown {
  const translations = form.translations.map((translation) => ({
    lang: translation.lang.trim(),
    title: translation.title.trim(),
    summary: translation.summary.trim() === "" ? null : translation.summary.trim(),
    content_markdown: translation.content_markdown.trim(),
    action_label: translation.action_label.trim() === "" ? null : translation.action_label.trim(),
    action_url: translation.action_url.trim() === "" ? null : translation.action_url.trim(),
  }));

  let targeting: Record<string, unknown>;
  if (form.targeting_mode === "all") {
    targeting = { all: true };
  } else {
    targeting = {};
    const channels = [...new Set(form.targeting.channels)];
    if (channels.length > 0) targeting.channels = channels;
    const versionRange = form.targeting.version_range.trim();
    if (versionRange !== "") targeting.version_range = versionRange;
    const platforms = [...new Set(form.targeting.platforms)];
    if (platforms.length > 0) targeting.platforms = platforms;
    const packageKinds = parsePackageKinds(form.targeting.package_kinds);
    if (packageKinds.length > 0) targeting.package_kinds = packageKinds;
    const recommendedRange = form.targeting.recommended_version_range.trim();
    if (recommendedRange !== "") targeting.recommended_version_range = recommendedRange;
    if (Object.keys(targeting).length === 0) targeting = { all: true };
  }

  const fallbackDefault = form.translations.find((translation) => translation.lang.trim() !== "")?.lang.trim() ?? "zh-CN";

  return {
    translations,
    placements: [...new Set(form.placements)],
    priority: form.priority,
    type: form.type === "" ? null : form.type,
    targeting,
    starts_at: form.starts_at,
    ends_at: form.ends_at,
    notify_on_edit: form.notify_on_edit,
    default_lang: form.default_lang.trim() || fallbackDefault,
  };
}

export type FormValidationResult =
  | { ok: true; value: AnnouncementWrite }
  | { ok: false; message: string; fields: Record<string, string> };

function normalizeErrorPath(path: string): string {
  if (path === "placements" || path.startsWith("placements.")) return "placements";
  if (path.startsWith("targeting.package_kinds")) return "targeting.package_kinds";
  if (path.startsWith("targeting.channels")) return "targeting.channels";
  if (path.startsWith("targeting.platforms")) return "targeting.platforms";
  return path;
}

export function validateAnnouncementForm(form: AnnouncementFormState): FormValidationResult {
  const parsed = announcementWriteSchema.safeParse(buildAnnouncementWrite(form));
  if (parsed.success) return { ok: true, value: parsed.data };
  const fields: Record<string, string> = {};
  const messages: string[] = [];
  for (const issue of parsed.error.issues) {
    const path = issue.path.join(".");
    const fieldKey = normalizeErrorPath(path);
    const message = issue.message || "内容无效";
    if (!messages.includes(message)) messages.push(message);
    if (fieldKey !== "" && fields[fieldKey] === undefined) fields[fieldKey] = message;
  }
  return { ok: false, message: messages.join("；") || "公告内容无效", fields };
}

export function defaultTranslationOf(announcement: AdminAnnouncement): AnnouncementTranslation | undefined {
  const defaultLang = announcement.default_lang ?? announcement.resolved?.lang;
  if (defaultLang) {
    const exact = announcement.translations.find((translation) => translation.lang === defaultLang);
    if (exact) return exact;
    const lowered = defaultLang.toLowerCase();
    const insensitive = announcement.translations.find((translation) => translation.lang.toLowerCase() === lowered);
    if (insensitive) return insensitive;
  }
  return announcement.translations[0];
}

export function formatDateTime(value: string | null | undefined): string {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString();
}

export function localDateTimeInput(value: string | null | undefined): string {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}

export function isoFromLocalInput(value: string): string | null {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString();
}
