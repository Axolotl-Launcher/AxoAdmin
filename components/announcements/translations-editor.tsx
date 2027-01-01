"use client";

import dynamic from "next/dynamic";
import { Plus, Trash2 } from "lucide-react";
import { FieldError } from "@/components/announcements/field-error";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import type { TranslationDraft } from "@/lib/announcements/form";

const MarkdownPreview = dynamic(() => import("@/components/announcements/markdown-preview"), {
  loading: () => (
    <p role="status" className="text-sm text-muted-foreground">
      正在加载预览…
    </p>
  ),
});

const languageSuggestions = ["zh-CN", "zh-TW", "en-US", "ja-JP", "ko-KR", "ru-RU"];

type Props = {
  translations: TranslationDraft[];
  defaultLang: string;
  disabled: boolean;
  errors: Record<string, string>;
  onChange: (index: number, patch: Partial<TranslationDraft>) => void;
  onAdd: () => void;
  onRemove: (index: number) => void;
};

export function TranslationsEditor({ translations, defaultLang, disabled, errors, onChange, onAdd, onRemove }: Props) {
  return (
    <fieldset disabled={disabled} className="grid min-w-0 gap-4 border-t pt-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="text-sm font-medium">翻译内容（至少一种语言）</div>
          <p className="mt-1 text-xs text-muted-foreground">每种语言包含标题、摘要、Markdown 正文与可选链接按钮；语言标签不可重复。</p>
        </div>
        <Button type="button" variant="outline" size="sm" disabled={disabled} onClick={onAdd}>
          <Plus />
          添加语言
        </Button>
      </div>
      <FieldError message={errors["translations"]} />
      <datalist id="announcement-language-tags">
        {languageSuggestions.map((language) => (
          <option key={language} value={language} />
        ))}
      </datalist>

      {translations.map((translation, index) => {
        const prefix = `translations.${index}`;
        const isDefault = translation.lang.trim().toLowerCase() === defaultLang.trim().toLowerCase();
        return (
          <div key={index} className="grid min-w-0 gap-4 rounded-xl border p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant="secondary">{translation.lang.trim() || "未命名语言"}</Badge>
                {isDefault && <Badge variant="outline">默认语言</Badge>}
              </div>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={disabled || translations.length <= 1}
                onClick={() => onRemove(index)}
                aria-label={`移除第 ${index + 1} 项翻译`}
              >
                <Trash2 />
                移除
              </Button>
            </div>

            <div className="grid min-w-0 gap-4 sm:grid-cols-2">
              <div className="grid min-w-0 gap-2">
                <Label htmlFor={`translation_lang_${index}`}>语言标签（必填）</Label>
                <Input
                  id={`translation_lang_${index}`}
                  list="announcement-language-tags"
                  maxLength={35}
                  placeholder="例如 zh-CN / en-US"
                  value={translation.lang}
                  aria-invalid={Boolean(errors[`${prefix}.lang`])}
                  onChange={(event) => onChange(index, { lang: event.target.value })}
                />
                <FieldError message={errors[`${prefix}.lang`]} />
              </div>

              <div className="grid min-w-0 gap-2">
                <Label htmlFor={`translation_title_${index}`}>标题（必填）</Label>
                <Input
                  id={`translation_title_${index}`}
                  maxLength={120}
                  value={translation.title}
                  aria-invalid={Boolean(errors[`${prefix}.title`])}
                  onChange={(event) => onChange(index, { title: event.target.value })}
                />
                <FieldError message={errors[`${prefix}.title`]} />
              </div>

              <div className="grid min-w-0 gap-2 sm:col-span-2">
                <Label htmlFor={`translation_summary_${index}`}>摘要（可选）</Label>
                <Input
                  id={`translation_summary_${index}`}
                  maxLength={300}
                  value={translation.summary}
                  aria-invalid={Boolean(errors[`${prefix}.summary`])}
                  onChange={(event) => onChange(index, { summary: event.target.value })}
                />
                <FieldError message={errors[`${prefix}.summary`]} />
              </div>

              <div className="min-w-0 sm:col-span-2">
                <Tabs defaultValue="edit" className="w-full">
                  <div className="flex items-center justify-between pb-1.5">
                    <Label htmlFor={`translation_content_${index}`}>正文（必填，支持 Markdown）</Label>
                    <TabsList className="h-8">
                      <TabsTrigger value="edit" className="text-xs">
                        编辑正文
                      </TabsTrigger>
                      <TabsTrigger value="preview" className="text-xs">
                        实时预览
                      </TabsTrigger>
                    </TabsList>
                  </div>
                  <TabsContent value="edit" className="mt-1">
                    <Textarea
                      id={`translation_content_${index}`}
                      maxLength={20000}
                      rows={8}
                      className="min-h-48 font-mono text-xs"
                      value={translation.content_markdown}
                      placeholder="编写 Markdown 正文内容..."
                      aria-invalid={Boolean(errors[`${prefix}.content_markdown`])}
                      onChange={(event) => onChange(index, { content_markdown: event.target.value })}
                    />
                    <p className="mt-1.5 text-xs text-muted-foreground">
                      Popup 模式先展示纯文本摘要，点击展开完整正文；支持标题、列表、表格及安全链接。
                    </p>
                    <FieldError message={errors[`${prefix}.content_markdown`]} />
                  </TabsContent>
                  <TabsContent value="preview" className="mt-1">
                    <div className="max-h-80 min-h-48 overflow-y-auto rounded-xl border bg-muted/20 p-4">
                      {translation.content_markdown.trim() ? (
                        <MarkdownPreview content={translation.content_markdown} />
                      ) : (
                        <p className="py-10 text-center text-xs text-muted-foreground">输入正文后在此实时预览呈现效果。</p>
                      )}
                    </div>
                  </TabsContent>
                </Tabs>
              </div>

              <div className="grid min-w-0 gap-2 border-t pt-4 sm:col-span-2 sm:grid-cols-2">
                <p className="text-xs text-muted-foreground sm:col-span-2">
                  可选外部链接按钮：文字和链接需同时填写，例如“查看更新详情”；全部留空不会显示额外按钮。
                </p>
                <div className="grid min-w-0 gap-2">
                  <Label htmlFor={`translation_action_label_${index}`}>按钮文字</Label>
                  <Input
                    id={`translation_action_label_${index}`}
                    maxLength={80}
                    value={translation.action_label}
                    aria-invalid={Boolean(errors[`${prefix}.action_label`])}
                    onChange={(event) => onChange(index, { action_label: event.target.value })}
                  />
                  <FieldError message={errors[`${prefix}.action_label`]} />
                </div>
                <div className="grid min-w-0 gap-2">
                  <Label htmlFor={`translation_action_url_${index}`}>链接（HTTP / HTTPS）</Label>
                  <Input
                    id={`translation_action_url_${index}`}
                    type="url"
                    maxLength={2048}
                    value={translation.action_url}
                    aria-invalid={Boolean(errors[`${prefix}.action_url`])}
                    onChange={(event) => onChange(index, { action_url: event.target.value })}
                  />
                  <FieldError message={errors[`${prefix}.action_url`]} />
                </div>
              </div>
            </div>
          </div>
        );
      })}
    </fieldset>
  );
}
