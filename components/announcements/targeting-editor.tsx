"use client";

import { FieldError } from "@/components/announcements/field-error";
import { Input } from "@/components/ui/input";
import { TARGETING_CHANNELS, TARGETING_PLATFORMS, type TargetingChannel, type TargetingPlatform } from "@/lib/announcements/schema";
import type { TargetingDraft } from "@/lib/announcements/form";

const channelNames: Record<TargetingChannel, string> = {
  release: "Release（稳定）",
  beta: "Beta",
  canary: "Canary",
};

const platformNames: Record<TargetingPlatform, string> = {
  windows: "Windows",
  linux: "Linux",
  darwin: "macOS",
};

type Props = {
  mode: "all" | "targeted";
  targeting: TargetingDraft;
  disabled: boolean;
  errors: Record<string, string>;
  onModeChange: (mode: "all" | "targeted") => void;
  onChange: (targeting: TargetingDraft) => void;
};

export function TargetingEditor({ mode, targeting, disabled, errors, onModeChange, onChange }: Props) {
  function toggleChannel(channel: TargetingChannel, checked: boolean) {
    onChange({
      ...targeting,
      channels: checked ? [...targeting.channels, channel] : targeting.channels.filter((value) => value !== channel),
    });
  }

  function togglePlatform(platform: TargetingPlatform, checked: boolean) {
    onChange({
      ...targeting,
      platforms: checked ? [...targeting.platforms, platform] : targeting.platforms.filter((value) => value !== platform),
    });
  }

  return (
    <fieldset disabled={disabled} className="grid min-w-0 gap-4 border-t pt-4">
      <legend className="pr-2 text-sm font-medium">投放条件</legend>
      <div role="radiogroup" aria-label="投放条件模式" className="flex flex-wrap gap-3">
        <label className="flex cursor-pointer items-center gap-2 rounded-lg border px-3 py-2 text-sm has-[:checked]:border-primary has-[:checked]:bg-primary/5">
          <input
            type="radio"
            name="targeting_mode"
            className="size-4 accent-primary"
            checked={mode === "all"}
            onChange={() => onModeChange("all")}
          />
          全部用户
        </label>
        <label className="flex cursor-pointer items-center gap-2 rounded-lg border px-3 py-2 text-sm has-[:checked]:border-primary has-[:checked]:bg-primary/5">
          <input
            type="radio"
            name="targeting_mode"
            className="size-4 accent-primary"
            checked={mode === "targeted"}
            onChange={() => onModeChange("targeted")}
          />
          指定条件
        </label>
      </div>
      <p className="text-xs text-muted-foreground">
        “全部用户”发送 <code>{"{all:true}"}</code>；“指定条件”只填写需要的维度，留空的维度不限制，全部留空时同样发送{" "}
        <code>{"{all:true}"}</code>。
      </p>
      <FieldError message={errors["targeting.all"]} />

      {mode === "targeted" && (
        <div className="grid min-w-0 gap-4 sm:grid-cols-2">
          <div className="grid gap-2">
            <span className="text-sm font-medium">渠道（可多选）</span>
            <div className="flex flex-wrap gap-4">
              {TARGETING_CHANNELS.map((channel) => (
                <label key={channel} className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    className="size-4 accent-primary"
                    checked={targeting.channels.includes(channel)}
                    disabled={disabled}
                    onChange={(event) => toggleChannel(channel, event.target.checked)}
                  />
                  {channelNames[channel]}
                </label>
              ))}
            </div>
            <FieldError message={errors["targeting.channels"]} />
          </div>

          <div className="grid gap-2">
            <label htmlFor="targeting_version_range" className="text-sm font-medium">
              客户端版本范围
            </label>
            <Input
              id="targeting_version_range"
              maxLength={256}
              placeholder=">=1.0.0 <2.0.0"
              value={targeting.version_range}
              aria-invalid={Boolean(errors["targeting.version_range"])}
              onChange={(event) => onChange({ ...targeting, version_range: event.target.value })}
            />
            <FieldError message={errors["targeting.version_range"]} />
          </div>

          <div className="grid gap-2">
            <span className="text-sm font-medium">平台（可多选）</span>
            <div className="flex flex-wrap gap-4">
              {TARGETING_PLATFORMS.map((platform) => (
                <label key={platform} className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    className="size-4 accent-primary"
                    checked={targeting.platforms.includes(platform)}
                    disabled={disabled}
                    onChange={(event) => togglePlatform(platform, event.target.checked)}
                  />
                  {platformNames[platform]}
                </label>
              ))}
            </div>
            <FieldError message={errors["targeting.platforms"]} />
          </div>

          <div className="grid gap-2">
            <label htmlFor="targeting_package_kinds" className="text-sm font-medium">
              包类型（可选，用逗号分隔）
            </label>
            <Input
              id="targeting_package_kinds"
              placeholder="例如 installer, portable"
              value={targeting.package_kinds}
              aria-invalid={Boolean(errors["targeting.package_kinds"])}
              onChange={(event) => onChange({ ...targeting, package_kinds: event.target.value })}
            />
            <FieldError message={errors["targeting.package_kinds"]} />
          </div>

          <div className="grid gap-2 sm:col-span-2">
            <label htmlFor="targeting_recommended_version_range" className="text-sm font-medium">
              推荐版本范围（可选）
            </label>
            <Input
              id="targeting_recommended_version_range"
              maxLength={256}
              placeholder=">=1.0.0 <2.0.0"
              value={targeting.recommended_version_range}
              aria-invalid={Boolean(errors["targeting.recommended_version_range"])}
              onChange={(event) => onChange({ ...targeting, recommended_version_range: event.target.value })}
            />
            <FieldError message={errors["targeting.recommended_version_range"]} />
          </div>
        </div>
      )}
    </fieldset>
  );
}
