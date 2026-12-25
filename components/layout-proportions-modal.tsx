"use client";
import { useEffect } from "react";
import { RotateCcw, SlidersHorizontal, X } from "lucide-react";
import { useLocale } from "@/lib/i18n";
import {
  DEFAULT_LAYOUT_PREFS,
  useLayoutPrefs,
  type SidebarNavMode,
} from "@/lib/layout-prefs";

const CONV_WIDTH_PRESETS = [
  { value: 680, zh: "紧凑", en: "Narrow" },
  { value: 780, zh: "标准", en: "Standard" },
  { value: 960, zh: "宽屏", en: "Wide" },
  { value: 0, zh: "铺满", en: "Full" },
] as const;

export function LayoutProportionsModal({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const { tr } = useLocale();
  const { prefs, update, reset } = useLayoutPrefs();

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const navOptions: Array<{ value: SidebarNavMode; label: string }> = [
    { value: "auto", label: tr("自动（手机紧凑）", "Auto (mobile compact)") },
    { value: "compact", label: tr("单行紧凑（更多会话）", "Compact 1-row") },
    { value: "expanded", label: tr("标准展开", "Expanded") },
  ];

  return (
    <div
      className="modal-backdrop layout-prefs-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={tr("页面模块比例设置", "Layout Proportions")}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="layout-prefs-modal">
        <header className="layout-prefs-head">
          <div>
            <h2>
              <SlidersHorizontal size={16} />
              {tr("页面模块比例", "Layout Proportions")}
            </h2>
            <p>
              {tr(
                "可实时调节各区域占比，桌面端也支持直接拖动模块边界分隔线。",
                "Tune panel proportions live; on desktop you can also drag panel edges directly.",
              )}
            </p>
          </div>
          <button
            type="button"
            className="layout-prefs-close"
            aria-label={tr("关闭", "Close")}
            onClick={onClose}
          >
            <X size={18} />
          </button>
        </header>

        <div className="layout-prefs-body">
          <div className="layout-prefs-field">
            <div className="layout-prefs-label">
              <span>{tr("侧边栏顶部导航样式", "Sidebar top navigation")}</span>
              <small>{tr("减少顶部占用，露出更多对话", "Reclaims height for sessions")}</small>
            </div>
            <div className="layout-prefs-segmented" role="group">
              {navOptions.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  className={prefs.sidebarNavMode === opt.value ? "is-active" : ""}
                  onClick={() => update({ sidebarNavMode: opt.value })}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          <label className="layout-prefs-field">
            <div className="layout-prefs-label">
              <span>{tr("主机列表展开最大高度", "Expanded host list max height")}</span>
              <strong>{prefs.sidebarHostsMaxH} px</strong>
            </div>
            <input
              type="range"
              min={64}
              max={360}
              step={8}
              value={prefs.sidebarHostsMaxH}
              onChange={(e) =>
                update({ sidebarHostsMaxH: Number(e.target.value) })
              }
            />
          </label>

          <label className="layout-prefs-field">
            <div className="layout-prefs-label">
              <span>{tr("手机版左侧抽屉占比", "Mobile left drawer width")}</span>
              <strong>{prefs.mobileSidebarVw}%</strong>
            </div>
            <input
              type="range"
              min={65}
              max={96}
              step={1}
              value={prefs.mobileSidebarVw}
              onChange={(e) => update({ mobileSidebarVw: Number(e.target.value) })}
            />
          </label>

          <label className="layout-prefs-field">
            <div className="layout-prefs-label">
              <span>{tr("桌面端左侧边栏宽度", "Desktop sidebar width")}</span>
              <strong>{prefs.sidebarWidth} px</strong>
            </div>
            <input
              type="range"
              min={200}
              max={520}
              step={4}
              value={prefs.sidebarWidth}
              onChange={(e) => update({ sidebarWidth: Number(e.target.value) })}
            />
          </label>

          <div className="layout-prefs-field">
            <div className="layout-prefs-label">
              <span>{tr("对话正文阅读宽度", "Conversation reading width")}</span>
              <strong>
                {prefs.conversationMaxWidth === 0
                  ? tr("100% 铺满", "Full width")
                  : `${prefs.conversationMaxWidth} px`}
              </strong>
            </div>
            <div className="layout-prefs-segmented" role="group">
              {CONV_WIDTH_PRESETS.map((preset) => (
                <button
                  key={preset.value}
                  type="button"
                  className={
                    prefs.conversationMaxWidth === preset.value ? "is-active" : ""
                  }
                  onClick={() => update({ conversationMaxWidth: preset.value })}
                >
                  {tr(preset.zh, preset.en)}
                </button>
              ))}
            </div>
          </div>

          <label className="layout-prefs-field">
            <div className="layout-prefs-label">
              <span>{tr("输入框最大高度", "Composer max height")}</span>
              <strong>{prefs.composerMaxHeight} px</strong>
            </div>
            <input
              type="range"
              min={120}
              max={360}
              step={10}
              value={prefs.composerMaxHeight}
              onChange={(e) => update({ composerMaxHeight: Number(e.target.value) })}
            />
          </label>

          <label className="layout-prefs-field">
            <div className="layout-prefs-label">
              <span>{tr("桌面端归档区最大占比", "Desktop archive max height")}</span>
              <strong>{prefs.sidebarArchiveVh} vh</strong>
            </div>
            <input
              type="range"
              min={14}
              max={50}
              step={2}
              value={prefs.sidebarArchiveVh}
              onChange={(e) => update({ sidebarArchiveVh: Number(e.target.value) })}
            />
          </label>

          <label className="layout-prefs-field">
            <div className="layout-prefs-label">
              <span>{tr("右侧抽屉宽度（子代理 / 文件预览）", "Side drawer width (Subagents / Files)")}</span>
              <strong>{prefs.drawerWidth} px</strong>
            </div>
            <input
              type="range"
              min={480}
              max={1160}
              step={10}
              value={prefs.drawerWidth}
              onChange={(e) => update({ drawerWidth: Number(e.target.value) })}
            />
          </label>

          <label className="layout-prefs-field">
            <div className="layout-prefs-label">
              <span>{tr("任务队列右侧栏宽度", "Task queue right panel width")}</span>
              <strong>{prefs.workbenchActivityWidth} px</strong>
            </div>
            <input
              type="range"
              min={240}
              max={520}
              step={8}
              value={prefs.workbenchActivityWidth}
              onChange={(e) =>
                update({ workbenchActivityWidth: Number(e.target.value) })
              }
            />
          </label>
        </div>

        <footer className="layout-prefs-footer">
          <button
            type="button"
            className="secondary-action"
            onClick={() => reset()}
            disabled={
              JSON.stringify(prefs) === JSON.stringify(DEFAULT_LAYOUT_PREFS)
            }
          >
            <RotateCcw size={13} />
            {tr("恢复默认比例", "Reset defaults")}
          </button>
          <button type="button" className="primary-action" onClick={onClose}>
            {tr("完成", "Done")}
          </button>
        </footer>
      </div>
    </div>
  );
}
