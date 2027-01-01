import { z } from "zod";

export const PLACEMENTS = ["banner", "list"] as const;
export type Placement = (typeof PLACEMENTS)[number];

export const PRIORITIES = ["low", "normal", "high", "critical"] as const;
export type Priority = (typeof PRIORITIES)[number];

export const ANNOUNCEMENT_TYPES = ["modal", "notification"] as const;
export type AnnouncementType = (typeof ANNOUNCEMENT_TYPES)[number];

export const ANNOUNCEMENT_STATUSES = ["draft", "scheduled", "active", "expired", "withdrawn"] as const;
export type AnnouncementStatus = (typeof ANNOUNCEMENT_STATUSES)[number];

export const TARGETING_CHANNELS = ["release", "beta", "canary"] as const;
export type TargetingChannel = (typeof TARGETING_CHANNELS)[number];

export const TARGETING_PLATFORMS = ["windows", "linux", "darwin"] as const;
export type TargetingPlatform = (typeof TARGETING_PLATFORMS)[number];

/** BCP 47-like language tag rule enforced by the announcements service. */
export const LANGUAGE_TAG_RE = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;

const SEMVER_VERSION_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/;
const RANGE_OPERATORS = [">=", "<=", ">", "<", "=", "^", "~"] as const;
const NUMERIC_IDENTIFIER_RE = /^(?:0|[1-9]\d*)$/;

function isValidSemverVersion(value: string): boolean {
  const match = SEMVER_VERSION_RE.exec(value);
  if (!match) return false;
  const prerelease = match[4];
  if (prerelease !== undefined) {
    for (const part of prerelease.split(".")) {
      if (part === "" || !/^[0-9A-Za-z-]+$/.test(part)) return false;
      if (/^[0-9]+$/.test(part) && !NUMERIC_IDENTIFIER_RE.test(part)) return false;
    }
  }
  const build = match[5];
  if (build !== undefined) {
    for (const part of build.split(".")) {
      if (part === "" || !/^[0-9A-Za-z-]+$/.test(part)) return false;
    }
  }
  return true;
}

/**
 * Mirrors the announcements service SemVer range grammar:
 * `range := alternative ("||" alternative)*`,
 * `alternative := comparator (whitespace comparator)* | "*"`,
 * `comparator := (">=" | "<=" | ">" | "<" | "=" | "^" | "~" | "") version`.
 */
export function isValidSemverRange(input: string): boolean {
  const trimmed = input.trim();
  if (trimmed === "" || trimmed.length > 256) return false;
  for (const alternative of trimmed.split("||")) {
    const part = alternative.trim();
    if (part === "") return false;
    if (part === "*") continue;
    if (part.includes("*")) return false;
    const tokens = part.split(/\s+/);
    let index = 0;
    while (index < tokens.length) {
      let token = tokens[index];
      index += 1;
      if (token === undefined) break;
      for (const operator of RANGE_OPERATORS) {
        if (token.startsWith(operator)) {
          token = token.slice(operator.length);
          break;
        }
      }
      if (token === "") {
        const next = tokens[index];
        index += 1;
        if (next === undefined) return false;
        token = next;
      }
      if (!isValidSemverVersion(token)) return false;
    }
  }
  return true;
}

function hasControlOrSpace(value: string): boolean {
  if (/\s/.test(value)) return true;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/** Validates an absolute HTTP(S) action URL without credentials or fragments. */
export function isSafeActionUrl(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed === "" || trimmed.length > 2048) return false;
  if (hasControlOrSpace(trimmed)) return false;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  if (parsed.hostname === "") return false;
  if (parsed.username !== "" || parsed.password !== "") return false;
  if (parsed.hash !== "") return false;
  return true;
}

const languageTag = z
  .string()
  .trim()
  .min(2, "语言标签至少需要 2 个字符")
  .max(35, "语言标签最多 35 个字符")
  .regex(LANGUAGE_TAG_RE, "语言标签格式无效，例如 zh-CN 或 en-US");

const optionalText = (max: number, label: string) =>
  z
    .string()
    .trim()
    .max(max, `${label}不能超过 ${max} 个字符`)
    .transform(value => (value === "" ? null : value))
    .nullable()
    .default(null);

const optionalActionUrl = z
  .string()
  .trim()
  .max(2048, "链接不能超过 2048 个字符")
  .transform(value => (value === "" ? null : value))
  .nullable()
  .default(null)
  .superRefine((value, context) => {
    if (value !== null && !isSafeActionUrl(value)) {
      context.addIssue({ code: "custom", message: "链接必须是 HTTP/HTTPS 绝对地址，且不能包含凭据或片段" });
    }
  });

export const translationSchema = z
  .object({
    lang: languageTag,
    title: z.string().trim().min(1, "标题不能为空").max(120, "标题不能超过 120 个字符"),
    summary: optionalText(300, "摘要"),
    content_markdown: z.string().trim().min(1, "正文不能为空").max(20000, "正文不能超过 20000 个字符"),
    action_label: optionalText(80, "按钮文字"),
    action_url: optionalActionUrl,
  })
  .strict()
  .superRefine((value, context) => {
    if ((value.action_label === null) !== (value.action_url === null)) {
      context.addIssue({ code: "custom", path: ["action_url"], message: "按钮文字和链接必须同时填写" });
    }
  });
export type TranslationInput = z.infer<typeof translationSchema>;

export const targetingSchema = z
  .object({
    all: z.boolean().optional(),
    channels: z.array(z.enum(TARGETING_CHANNELS)).min(1, "至少选择一个渠道").optional(),
    version_range: z
      .string()
      .trim()
      .min(1, "版本范围不能为空")
      .max(256, "版本范围最多 256 个字符")
      .refine(isValidSemverRange, "版本范围格式无效，例如 >=1.0.0 <2.0.0")
      .optional(),
    platforms: z.array(z.enum(TARGETING_PLATFORMS)).min(1, "至少选择一个平台").optional(),
    package_kinds: z
      .array(z.string().trim().min(1, "包类型不能为空").max(32, "包类型最多 32 个字符"))
      .min(1)
      .optional(),
    recommended_version_range: z
      .string()
      .trim()
      .min(1, "推荐版本范围不能为空")
      .max(256, "推荐版本范围最多 256 个字符")
      .refine(isValidSemverRange, "推荐版本范围格式无效，例如 >=1.0.0 <2.0.0")
      .optional(),
  })
  .strict()
  .superRefine((value, context) => {
    const hasOther =
      value.channels !== undefined ||
      value.version_range !== undefined ||
      value.platforms !== undefined ||
      value.package_kinds !== undefined ||
      value.recommended_version_range !== undefined;
    if (value.all === true && hasOther) {
      context.addIssue({ code: "custom", path: ["all"], message: "全部用户不能与条件筛选同时使用" });
    }
  });
export type Targeting = z.infer<typeof targetingSchema>;

export const announcementWriteSchema = z
  .object({
    translations: z.array(translationSchema).min(1, "至少需要一种语言的翻译"),
    placements: z.array(z.enum(PLACEMENTS)).min(1, "至少选择一个展示位置"),
    priority: z.enum(PRIORITIES),
    type: z.enum(ANNOUNCEMENT_TYPES).nullable().default(null),
    targeting: targetingSchema,
    starts_at: z
      .string()
      .datetime({ offset: true, message: "开始时间必须是带时区的 ISO 时间" })
      .nullable()
      .default(null),
    ends_at: z
      .string()
      .datetime({ offset: true, message: "结束时间必须是带时区的 ISO 时间" })
      .nullable()
      .default(null),
    notify_on_edit: z.boolean().default(false),
    default_lang: languageTag,
  })
  .strict()
  .superRefine((value, context) => {
    const seenLangs = new Map<string, number>();
    value.translations.forEach((translation, index) => {
      const key = translation.lang.toLowerCase();
      if (seenLangs.has(key)) {
        context.addIssue({ code: "custom", path: ["translations", index, "lang"], message: "语言标签不能重复" });
      } else {
        seenLangs.set(key, index);
      }
    });
    if (!value.translations.some((translation) => translation.lang.toLowerCase() === value.default_lang.toLowerCase())) {
      context.addIssue({ code: "custom", path: ["default_lang"], message: "默认语言必须对应一项翻译" });
    }
    const seenPlacements = new Set<string>();
    value.placements.forEach((placement, index) => {
      if (seenPlacements.has(placement)) {
        context.addIssue({ code: "custom", path: ["placements", index], message: "展示位置不能重复" });
      }
      seenPlacements.add(placement);
    });
    if (value.starts_at !== null && value.ends_at !== null) {
      if (Date.parse(value.ends_at) <= Date.parse(value.starts_at)) {
        context.addIssue({ code: "custom", path: ["ends_at"], message: "结束时间必须晚于开始时间" });
      }
    }
  });
export type AnnouncementWrite = z.infer<typeof announcementWriteSchema>;

/** Translation as returned by the announcements service (nullable fields are omitted on the wire). */
export type AnnouncementTranslation = {
  lang: string;
  title: string;
  summary?: string | null;
  content_markdown: string;
  action_label?: string | null;
  action_url?: string | null;
};

export type ResolvedAnnouncement = {
  lang: string;
  title: string;
  summary?: string;
  content_html: string;
  links: { url: string; label?: string; domain: string }[];
};

/** Announcement as returned by `/v1/admin/announcements` (wire shape, with computed status). */
export type AdminAnnouncement = {
  id: string;
  revision: number;
  notify_revision: number;
  status: AnnouncementStatus;
  placements: Placement[];
  priority: Priority;
  type: AnnouncementType | null;
  default_lang?: string;
  translations: AnnouncementTranslation[];
  resolved?: ResolvedAnnouncement;
  targeting: Targeting;
  starts_at: string;
  ends_at?: string | null;
  published_at?: string | null;
  updated_at: string;
  created_at?: string;
};

export type AnnouncementList = {
  items: AdminAnnouncement[];
  next_cursor: string | null;
};
