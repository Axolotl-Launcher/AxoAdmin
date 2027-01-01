"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { MoreHorizontal, Pencil, Plus, RefreshCw, Save, Search, Send, Trash2, Undo2 } from "lucide-react";
import { toast } from "sonner";
import { PageHeader } from "@/components/dashboard/page-header";
import { Alert, AlertDescription } from "@/components/ui/alert";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { AdminEmpty, TableSkeleton } from "@/components/dashboard/admin-state";
import { FieldError } from "@/components/announcements/field-error";
import { TargetingEditor } from "@/components/announcements/targeting-editor";
import { TranslationsEditor } from "@/components/announcements/translations-editor";
import {
  ANNOUNCEMENT_STATUSES,
  PLACEMENTS,
  type AdminAnnouncement,
  type AnnouncementList,
  type AnnouncementStatus,
  type AnnouncementType,
  type Placement,
  type Priority,
  type Targeting,
} from "@/lib/announcements/schema";
import {
  defaultTranslationOf,
  emptyAnnouncementForm,
  emptyTranslation,
  formatDateTime,
  formFromAnnouncement,
  isoFromLocalInput,
  localDateTimeInput,
  validateAnnouncementForm,
  type AnnouncementFormState,
  type TranslationDraft,
  type TargetingDraft,
} from "@/lib/announcements/form";

const statusNames: Record<AnnouncementStatus, string> = {
  draft: "草稿",
  scheduled: "已计划",
  active: "生效中",
  expired: "已过期",
  withdrawn: "已撤回",
};

const statusVariants: Record<AnnouncementStatus, "secondary" | "warning" | "success" | "outline" | "destructive"> = {
  draft: "secondary",
  scheduled: "warning",
  active: "success",
  expired: "destructive",
  withdrawn: "outline",
};

const statusFilters: { value: "all" | AnnouncementStatus; label: string }[] = [
  { value: "all", label: "全部状态" },
  ...ANNOUNCEMENT_STATUSES.map((status) => ({ value: status, label: statusNames[status] })),
];

const priorityNames: Record<Priority, string> = { low: "低", normal: "普通", high: "重要", critical: "紧急" };

const priorityVariants: Record<Priority, "outline" | "warning" | "destructive"> = {
  low: "outline",
  normal: "outline",
  high: "warning",
  critical: "destructive",
};

const placementNames: Record<Placement, string> = { banner: "横幅 Banner", list: "列表 List" };

const typeNames: Record<"" | AnnouncementType, string> = {
  "": "未指定类型",
  modal: "启动弹窗 Modal",
  notification: "通知 Notification",
};

type EditingTarget = { id: string; revision: number; status: AnnouncementStatus };

class ApiRequestError extends Error {
  constructor(
    message: string,
    public status: number,
    public code?: string,
    public currentRevision?: number,
  ) {
    super(message);
    this.name = "ApiRequestError";
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function errorFromPayload(payload: unknown) {
  const record = asRecord(payload);
  if (!record) return {} as { message?: string; code?: string; currentRevision?: number };
  const nested = asRecord(record.error);
  const source = nested ?? record;
  const details = asRecord(source.details);
  return {
    message: typeof source.message === "string" ? source.message : undefined,
    code: typeof source.code === "string" ? source.code : undefined,
    currentRevision: typeof details?.current_revision === "number" ? details.current_revision : undefined,
  };
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, init);
  } catch {
    throw new ApiRequestError("网络请求失败，请稍后重试", 0);
  }
  if (response.status === 204) return null as T;
  const text = await response.text();
  let payload: unknown = null;
  if (text !== "") {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = null;
    }
  }
  if (!response.ok) {
    const info = errorFromPayload(payload);
    throw new ApiRequestError(info.message ?? "公告操作失败", response.status, info.code, info.currentRevision);
  }
  if (payload === null) throw new ApiRequestError("公告服务返回了无效响应", 502);
  return payload as T;
}

function Field({ id, label, children, wide = false }: { id: string; label: string; children: ReactNode; wide?: boolean }) {
  return (
    <div className={wide ? "grid gap-2 sm:col-span-2" : "grid min-w-0 gap-2"}>
      <Label htmlFor={id}>{label}</Label>
      {children}
    </div>
  );
}

function targetingSummary(targeting: Targeting | undefined): string {
  if (!targeting || targeting.all === true) return "全部用户";
  const parts: string[] = [];
  if (targeting.channels && targeting.channels.length > 0) parts.push("渠道：" + targeting.channels.join("/"));
  if (targeting.version_range) parts.push("版本：" + targeting.version_range);
  if (targeting.platforms && targeting.platforms.length > 0) parts.push("平台：" + targeting.platforms.join("/"));
  if (targeting.package_kinds && targeting.package_kinds.length > 0) parts.push("包类型：" + targeting.package_kinds.join("/"));
  if (targeting.recommended_version_range) parts.push("推荐版本：" + targeting.recommended_version_range);
  return parts.length > 0 ? parts.join("；") : "全部用户";
}

function reconcileDefaultLang(translations: TranslationDraft[], preferred: string): string {
  const languages = translations.map((translation) => translation.lang.trim()).filter((lang) => lang !== "");
  const lowered = preferred.trim().toLowerCase();
  const match = languages.find((lang) => lang.toLowerCase() === lowered);
  if (match) return match;
  return languages[0] ?? preferred;
}

function isRevisionConflict(error: unknown) {
  return (
    error instanceof ApiRequestError &&
    (error.code === "revision_conflict" || error.currentRevision !== undefined)
  );
}

export default function Announcements() {
  const [items, setItems] = useState<AdminAnnouncement[]>([]);
  const [statusFilter, setStatusFilter] = useState<"all" | AnnouncementStatus>("all");
  const [search, setSearch] = useState("");
  const [form, setForm] = useState<AnnouncementFormState>(() => emptyAnnouncementForm());
  const [editing, setEditing] = useState<EditingTarget | null>(null);
  const [editorOpen, setEditorOpen] = useState(false);
  const [deleting, setDeleting] = useState<AdminAnnouncement | null>(null);
  const [error, setError] = useState("");
  const [formError, setFormError] = useState("");
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [deleteError, setDeleteError] = useState("");
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const loadSequence = useRef(0);
  const loadController = useRef<AbortController | null>(null);

  const load = useCallback(async (filter: "all" | AnnouncementStatus) => {
    const sequence = ++loadSequence.current;
    loadController.current?.abort();
    const controller = new AbortController();
    loadController.current = controller;
    setLoading(true);
    setError("");
    try {
      const query = filter === "all" ? "" : "?status=" + encodeURIComponent(filter);
      const result = await request<AnnouncementList>("/api/admin/announcements" + query, {
        signal: controller.signal,
      });
      if (sequence !== loadSequence.current) return;
      setItems(result.items);
    } catch (loadError) {
      if (sequence !== loadSequence.current) return;
      setItems([]);
      setError(loadError instanceof Error ? loadError.message : "加载失败");
    } finally {
      if (sequence === loadSequence.current) {
        if (loadController.current === controller) loadController.current = null;
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    void load(statusFilter);
  }, [load, statusFilter]);

  useEffect(() => {
    return () => {
      loadController.current?.abort();
      loadController.current = null;
    };
  }, []);

  const visibleItems = useMemo(() => {
    const keyword = search.trim().toLowerCase();
    if (keyword === "") return items;
    return items.filter((item) => {
      const parts = [item.id, ...item.translations.flatMap((translation) => [translation.lang, translation.title, translation.summary ?? "", translation.content_markdown])];
      return parts.some((part) => part.toLowerCase().includes(keyword));
    });
  }, [items, search]);

  const languageOptions = useMemo(() => {
    const seen = new Set<string>();
    const options: string[] = [];
    for (const translation of form.translations) {
      const lang = translation.lang.trim();
      if (lang === "" || seen.has(lang.toLowerCase())) continue;
      seen.add(lang.toLowerCase());
      options.push(lang);
    }
    if (form.default_lang && !options.some((lang) => lang.toLowerCase() === form.default_lang.toLowerCase())) {
      options.unshift(form.default_lang);
    }
    return options;
  }, [form.translations, form.default_lang]);

  function edit(item?: AdminAnnouncement) {
    if (item) {
      setForm(formFromAnnouncement(item));
      setEditing({ id: item.id, revision: item.revision, status: item.status });
    } else {
      setForm(emptyAnnouncementForm());
      setEditing(null);
    }
    setFormError("");
    setFieldErrors({});
    setEditorOpen(true);
  }

  function updateTranslation(index: number, patch: Partial<TranslationDraft>) {
    setForm((current) => {
      const previous = current.translations[index];
      const translations = current.translations.map((translation, itemIndex) =>
        itemIndex === index ? { ...translation, ...patch } : translation,
      );
      let preferredDefault = current.default_lang;
      if (patch.lang !== undefined && previous && previous.lang.toLowerCase() === current.default_lang.toLowerCase()) {
        preferredDefault = patch.lang.trim() || current.default_lang;
      }
      return { ...current, translations, default_lang: reconcileDefaultLang(translations, preferredDefault) };
    });
  }

  function addTranslation() {
    setForm((current) => ({ ...current, translations: [...current.translations, emptyTranslation()] }));
  }

  function removeTranslation(index: number) {
    setForm((current) => {
      if (current.translations.length <= 1) return current;
      const translations = current.translations.filter((_, itemIndex) => itemIndex !== index);
      return { ...current, translations, default_lang: reconcileDefaultLang(translations, current.default_lang) };
    });
  }

  function togglePlacement(placement: Placement, checked: boolean) {
    setForm((current) => {
      const next = new Set(current.placements);
      if (checked) next.add(placement);
      else next.delete(placement);
      return { ...current, placements: PLACEMENTS.filter((value) => next.has(value)) };
    });
  }

  function updateTargeting(targeting: TargetingDraft) {
    setForm((current) => ({ ...current, targeting }));
  }

  async function save() {
    if (busy) return;
    setFormError("");
    setFieldErrors({});
    const validation = validateAnnouncementForm(form);
    if (!validation.ok) {
      setFieldErrors(validation.fields);
      setFormError(validation.message);
      toast.error(validation.message);
      return;
    }
    setBusy(true);
    try {
      const target = editing;
      const payload = { ...validation.value, ...(target ? { revision: target.revision } : {}) };
      await request<AdminAnnouncement>(
        target ? `/api/admin/announcements/${encodeURIComponent(target.id)}` : "/api/admin/announcements",
        {
          method: target ? "PATCH" : "POST",
          headers: {
            "Content-Type": "application/json",
            ...(target ? { "If-Match": `"${target.revision}"` } : {}),
          },
          body: JSON.stringify(payload),
        },
      );
      toast.success(target ? "公告修改已保存" : "草稿已创建");
      setEditorOpen(false);
      setEditing(null);
      setForm(emptyAnnouncementForm());
      await load(statusFilter);
    } catch (saveError) {
      if (isRevisionConflict(saveError)) {
        const currentRevision = saveError instanceof ApiRequestError ? saveError.currentRevision : undefined;
        const message = `保存失败：该公告已被其他人修改（当前版本 ${currentRevision ?? "未知"}），已重新加载列表，请重新打开编辑。`;
        setFormError(message);
        toast.error(message);
        setEditorOpen(false);
        setEditing(null);
        await load(statusFilter);
      } else {
        const message = saveError instanceof Error ? saveError.message : "保存失败";
        setFormError(message);
        toast.error(message);
      }
    } finally {
      setBusy(false);
    }
  }

  async function runAction(item: AdminAnnouncement, action: "publish" | "withdraw" | "delete") {
    if (busy) return;
    setBusy(true);
    setError("");
    setDeleteError("");
    try {
      const headers = { "If-Match": `"${item.revision}"` };
      if (action === "delete") {
        await request<null>(`/api/admin/announcements/${encodeURIComponent(item.id)}`, { method: "DELETE", headers });
      } else {
        await request<AdminAnnouncement>(`/api/admin/announcements/${encodeURIComponent(item.id)}/${action}`, {
          method: "POST",
          headers,
        });
      }
      toast.success(action === "publish" ? "公告已成功发布" : action === "withdraw" ? "公告已成功撤回" : "公告已永久删除");
      if (action === "delete") setDeleting(null);
      await load(statusFilter);
    } catch (actionError) {
      const message = actionError instanceof Error ? actionError.message : "操作失败";
      if (isRevisionConflict(actionError)) {
        const currentRevision = actionError instanceof ApiRequestError ? actionError.currentRevision : undefined;
        toast.error(`公告已被其他人修改（当前版本 ${currentRevision ?? "未知"}），已重新加载列表`);
        if (action === "delete") setDeleting(null);
        await load(statusFilter);
      } else if (action === "delete") {
        setDeleteError(message);
        toast.error(message);
      } else {
        toast.error(message);
        if (actionError instanceof ApiRequestError && actionError.status === 404) await load(statusFilter);
      }
    } finally {
      setBusy(false);
    }
  }

  const deletingTitle = deleting ? defaultTranslationOf(deleting)?.title ?? deleting.resolved?.title ?? "该公告" : "";

  return (
    <div className="grid min-w-0 gap-6">
      <PageHeader title="公告管理" description="管理客户端通知与启动弹窗，保存草稿后可单独发布；内容与投放由公告服务托管。">
        <Button variant="outline" disabled={busy || loading} onClick={() => void load(statusFilter)}>
          <RefreshCw className={loading ? "animate-spin" : undefined} />
          刷新
        </Button>
        <Button disabled={busy} onClick={() => edit()}>
          <Plus />
          新建公告
        </Button>
      </PageHeader>

      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}

      <Card className="min-w-0 overflow-hidden">
        <CardHeader className="border-b pb-4">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div className="grid gap-1.5">
              <CardTitle>公告列表</CardTitle>
              <CardDescription>
                支持按状态筛选与关键词搜索，最多加载最近 500 条。状态由公告服务按投放时间窗口计算，发布后可能处于已计划、生效中或已过期。
              </CardDescription>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative">
                <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
                <Input
                  aria-label="搜索公告"
                  placeholder="搜索标题、摘要或正文"
                  className="w-56 pl-8"
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                />
              </div>
              <Select value={statusFilter} onValueChange={(value) => setStatusFilter(value as "all" | AnnouncementStatus)}>
                <SelectTrigger className="w-36" aria-label="按状态筛选">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {statusFilters.map((filter) => (
                    <SelectItem key={filter.value} value={filter.value}>
                      {filter.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>
        </CardHeader>

        {loading ? (
          <div className="p-4">
            <TableSkeleton rows={5} />
          </div>
        ) : error && !items.length ? (
          <AdminEmpty label="加载未成功，请检查公告服务配置后刷新。" />
        ) : !visibleItems.length ? (
          <div className="grid justify-items-center gap-3 py-12">
            <p className="text-sm text-muted-foreground">
              {items.length === 0 ? "暂无公告，创建第一条草稿开始使用。" : "没有符合筛选条件的公告。"}
            </p>
            {items.length === 0 && (
              <Button variant="outline" onClick={() => edit()}>
                <Plus />
                新建公告
              </Button>
            )}
          </div>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>公告内容</TableHead>
                <TableHead>状态 / 优先级</TableHead>
                <TableHead>展示 / 投放范围</TableHead>
                <TableHead>更新时间</TableHead>
                <TableHead className="text-right">操作</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {visibleItems.map((item) => {
                const display = defaultTranslationOf(item);
                const title = display?.title || item.resolved?.title || item.translations[0]?.title || "（无标题）";
                const excerpt = display?.summary || display?.content_markdown || item.resolved?.summary || "";
                return (
                  <TableRow key={item.id}>
                    <TableCell className="min-w-48 whitespace-normal">
                      <p className="max-w-md break-words font-medium">{title}</p>
                      <p className="mt-1 line-clamp-2 max-w-md break-words text-xs text-muted-foreground">{excerpt}</p>
                    </TableCell>
                    <TableCell>
                      <div className="flex flex-wrap gap-1.5">
                        <Badge variant={statusVariants[item.status]}>{statusNames[item.status] ?? item.status}</Badge>
                        <Badge variant={priorityVariants[item.priority]}>{priorityNames[item.priority] ?? item.priority}</Badge>
                      </div>
                      <p className="mt-1.5 text-xs text-muted-foreground">
                        版本 r{item.revision}
                        {item.notify_revision > 0 ? ` · 通知版本 n${item.notify_revision}` : ""}
                      </p>
                    </TableCell>
                    <TableCell className="max-w-64 whitespace-normal">
                      <div className="flex flex-wrap gap-1.5">
                        {item.placements.map((placement) => (
                          <Badge key={placement} variant="outline">
                            {placementNames[placement] ?? placement}
                          </Badge>
                        ))}
                      </div>
                      <p className="mt-1.5 text-xs text-muted-foreground">{typeNames[item.type ?? ""] ?? item.type}</p>
                      <p className="mt-1 break-words text-xs text-muted-foreground">{targetingSummary(item.targeting)}</p>
                      <p className="mt-1 break-words text-xs text-muted-foreground">
                        语言：{item.translations.map((translation) => translation.lang).join(" / ") || "—"}
                      </p>
                    </TableCell>
                    <TableCell className="text-xs text-muted-foreground">
                      <p>更新：{formatDateTime(item.updated_at)}</p>
                      <p className="mt-1">发布：{item.published_at ? formatDateTime(item.published_at) : "尚未发布"}</p>
                    </TableCell>
                    <TableCell className="text-right">
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <Button variant="ghost" size="icon-sm" disabled={busy} aria-label={"管理公告：" + title}>
                            <MoreHorizontal />
                          </Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end">
                          <DropdownMenuItem onSelect={() => edit(item)}>
                            <Pencil />
                            编辑
                          </DropdownMenuItem>
                          {item.status === "draft" && (
                            <DropdownMenuItem onSelect={() => void runAction(item, "publish")}>
                              <Send />
                              发布
                            </DropdownMenuItem>
                          )}
                          {(item.status === "active" || item.status === "scheduled" || item.status === "expired") && (
                            <DropdownMenuItem onSelect={() => void runAction(item, "withdraw")}>
                              <Undo2 />
                              撤回
                            </DropdownMenuItem>
                          )}
                          <DropdownMenuSeparator />
                          <DropdownMenuItem
                            variant="destructive"
                            disabled={item.status !== "draft"}
                            onSelect={() => {
                              setDeleteError("");
                              setDeleting(item);
                            }}
                          >
                            <Trash2 />
                            {item.status === "draft" ? "删除" : "删除（仅草稿）"}
                          </DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        )}
      </Card>

      <Dialog open={editorOpen} onOpenChange={(open) => { if (!busy) setEditorOpen(open); }}>
        <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-4xl">
          <DialogHeader>
            <DialogTitle>{editing ? "编辑公告" : "新建公告"}</DialogTitle>
            <DialogDescription>
              保存现有公告不会自动改变发布状态。编辑已发布公告时请确认版本号，如内容已被其他人修改，服务端会返回版本冲突。
            </DialogDescription>
          </DialogHeader>
          <form className="grid gap-6" onSubmit={(event) => { event.preventDefault(); void save(); }}>
            {formError && (
              <Alert variant="destructive">
                <AlertDescription>{formError}</AlertDescription>
              </Alert>
            )}

            <fieldset disabled={busy} className="grid min-w-0 gap-4 border-t pt-4 sm:grid-cols-2">
              <legend className="pr-2 text-sm font-medium">基本设置与展示</legend>

              <div className="grid gap-2 sm:col-span-2">
                <span className="text-sm font-medium">展示位置（至少选择一项）</span>
                <div className="flex flex-wrap gap-4">
                  {PLACEMENTS.map((placement) => (
                    <label key={placement} className="flex items-center gap-2 text-sm">
                      <input
                        type="checkbox"
                        className="size-4 accent-primary"
                        checked={form.placements.includes(placement)}
                        disabled={busy}
                        onChange={(event) => togglePlacement(placement, event.target.checked)}
                      />
                      {placementNames[placement]}
                    </label>
                  ))}
                </div>
                <FieldError message={fieldErrors["placements"]} />
              </div>

              <Field id="priority" label="优先级">
                <Select
                  disabled={busy}
                  value={form.priority}
                  onValueChange={(value) => setForm({ ...form, priority: value as Priority })}
                >
                  <SelectTrigger id="priority" className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {Object.entries(priorityNames).map(([value, name]) => (
                      <SelectItem key={value} value={value}>
                        {name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>

              <Field id="type" label="类型">
                <Select
                  disabled={busy}
                  value={form.type === "" ? "none" : form.type}
                  onValueChange={(value) => setForm({ ...form, type: value === "none" ? "" : (value as AnnouncementType) })}
                >
                  <SelectTrigger id="type" className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="none">未指定类型</SelectItem>
                    <SelectItem value="modal">启动弹窗（modal）</SelectItem>
                    <SelectItem value="notification">通知（notification）</SelectItem>
                  </SelectContent>
                </Select>
              </Field>

              <Field id="default_lang" label="默认语言（需对应一项翻译）">
                <Select
                  disabled={busy || languageOptions.length <= 1}
                  value={form.default_lang}
                  onValueChange={(value) => setForm({ ...form, default_lang: value })}
                >
                  <SelectTrigger id="default_lang" className="w-full">
                    <SelectValue placeholder="默认语言" />
                  </SelectTrigger>
                  <SelectContent>
                    {languageOptions.map((lang) => (
                      <SelectItem key={lang} value={lang}>
                        {lang}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <FieldError message={fieldErrors["default_lang"]} />
              </Field>

              <div className="grid min-w-0 gap-2">
                <Label htmlFor="starts_at">开始时间（本地时区，留空为立即生效）</Label>
                <Input
                  id="starts_at"
                  type="datetime-local"
                  value={localDateTimeInput(form.starts_at)}
                  disabled={busy}
                  onChange={(event) => setForm({ ...form, starts_at: isoFromLocalInput(event.target.value) })}
                />
                <FieldError message={fieldErrors["starts_at"]} />
              </div>

              <div className="grid min-w-0 gap-2 sm:col-span-2 sm:grid-cols-2">
                <div className="grid min-w-0 gap-2">
                  <Label htmlFor="ends_at">结束时间（本地时区，可选）</Label>
                  <Input
                    id="ends_at"
                    type="datetime-local"
                    value={localDateTimeInput(form.ends_at)}
                    disabled={busy}
                    onChange={(event) => setForm({ ...form, ends_at: isoFromLocalInput(event.target.value) })}
                  />
                  <FieldError message={fieldErrors["ends_at"]} />
                </div>
              </div>

              {editing && editing.status !== "draft" && (
                <div className="grid gap-2 sm:col-span-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <label className="flex items-center gap-2 text-sm font-medium">
                      <input
                        type="checkbox"
                        className="size-4 accent-primary"
                        checked={form.notify_on_edit}
                        disabled={busy}
                        onChange={(event) => setForm({ ...form, notify_on_edit: event.target.checked })}
                      />
                      保存时通知客户端内容已更新（notify_on_edit）
                    </label>
                    <TooltipProvider>
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <span
                            tabIndex={0}
                            className="inline-flex size-4 cursor-help items-center justify-center rounded-full border text-[10px] text-muted-foreground"
                            aria-label="notify_on_edit 说明"
                          >
                            ?
                          </span>
                        </TooltipTrigger>
                        <TooltipContent>开启后保存修改会递增 notify_revision，提示已获取公告的客户端内容有更新。</TooltipContent>
                      </Tooltip>
                    </TooltipProvider>
                  </div>
                  <p className="text-xs text-muted-foreground">仅对非草稿公告显示；递增 notify_revision 后客户端可重新拉取正文。</p>
                </div>
              )}
            </fieldset>

            <TranslationsEditor
              translations={form.translations}
              defaultLang={form.default_lang}
              disabled={busy}
              errors={fieldErrors}
              onChange={updateTranslation}
              onAdd={addTranslation}
              onRemove={removeTranslation}
            />

            <TargetingEditor
              mode={form.targeting_mode}
              targeting={form.targeting}
              disabled={busy}
              errors={fieldErrors}
              onModeChange={(mode) => setForm({ ...form, targeting_mode: mode })}
              onChange={updateTargeting}
            />

            <DialogFooter>
              <Button type="button" variant="outline" disabled={busy} onClick={() => setEditorOpen(false)}>
                取消
              </Button>
              <Button disabled={busy} type="submit">
                <Save />
                {busy ? "正在保存…" : editing ? "保存修改" : "保存草稿"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <AlertDialog open={Boolean(deleting)} onOpenChange={(open) => { if (!open && !busy) setDeleting(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>永久删除公告？</AlertDialogTitle>
            <AlertDialogDescription className="break-words">
              “{deletingTitle}”将被永久删除，此操作无法撤销。仅草稿状态的公告可以删除。
            </AlertDialogDescription>
          </AlertDialogHeader>
          {deleteError && (
            <Alert variant="destructive">
              <AlertDescription>{deleteError}</AlertDescription>
            </Alert>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>取消</AlertDialogCancel>
            <Button
              variant="destructive"
              disabled={busy}
              onClick={() => deleting && void runAction(deleting, "delete")}
            >
              <Trash2 />
              {busy ? "正在删除…" : "确认删除"}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
