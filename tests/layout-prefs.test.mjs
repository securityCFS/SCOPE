import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import ts from "typescript";
import { JSDOM } from "jsdom";

const layoutUrl = new URL("../lib/layout-prefs.ts", import.meta.url).href;
const clipUrl = new URL("../lib/clipboard.ts", import.meta.url).href;
const hostPillsUrl = new URL("../lib/host-pills.ts", import.meta.url).href;
const hooks = registerHooks({
  load(url, context, next) {
    if (url !== layoutUrl && url !== clipUrl && url !== hostPillsUrl) return next(url, context);
    return {
      format: "module",
      shortCircuit: true,
      source: ts.transpileModule(readFileSync(new URL(url), "utf8"), {
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
        },
      }).outputText,
    };
  },
});

const dom = new JSDOM("<!doctype html><html><body></body></html>", {
  url: "http://localhost:3000",
});
globalThis.window = dom.window;
globalThis.document = dom.window.document;

const {
  DEFAULT_LAYOUT_PREFS,
  layoutCssVars,
  normalizeLayoutPrefs,
  resetLayoutPrefs,
  setLayoutPrefs,
} = await import(layoutUrl);
const { copyTextToClipboard } = await import(clipUrl);
const { partitionHostPills } = await import(hostPillsUrl);
hooks.deregister();

test("normalizeLayoutPrefs clamps module proportions safely and supports full-width mode", () => {
  const clamped = normalizeLayoutPrefs({
    sidebarWidth: 90,
    mobileSidebarVw: 120,
    sidebarNavMode: "compact",
    sidebarHostsMaxH: 12,
    sidebarArchiveVh: 99,
    conversationMaxWidth: 0,
    composerMaxHeight: 40,
    workbenchActivityWidth: 999,
    drawerWidth: 200,
  });
  assert.equal(clamped.sidebarWidth, 200);
  assert.equal(clamped.mobileSidebarVw, 96);
  assert.equal(clamped.sidebarNavMode, "compact");
  assert.equal(clamped.sidebarHostsMaxH, 64);
  assert.equal(clamped.sidebarArchiveVh, 50);
  assert.equal(clamped.conversationMaxWidth, 0);
  assert.equal(clamped.composerMaxHeight, 120);
  assert.equal(clamped.workbenchActivityWidth, 520);
  assert.equal(clamped.drawerWidth, 480);

  const vars = layoutCssVars(clamped);
  assert.equal(vars["--conversation-max-width"], "100%");
  assert.equal(vars["--mobile-sidebar-width"], "96vw");
  assert.equal(vars["--sidebar-width"], "200px");
  assert.equal(vars["--sidebar-hosts-max-h"], "64px");
  assert.equal(vars["--drawer-width"], "480px");
});

test("setLayoutPrefs persists across localStorage and resetLayoutPrefs restores defaults", () => {
  const updated = setLayoutPrefs({
    sidebarWidth: 340,
    mobileSidebarVw: 78,
    conversationMaxWidth: 960,
  });
  assert.equal(updated.sidebarWidth, 340);
  assert.equal(updated.mobileSidebarVw, 78);
  assert.equal(updated.conversationMaxWidth, 960);
  assert.match(window.localStorage.getItem("scope:layout-prefs") || "", /340/);

  const restored = resetLayoutPrefs();
  assert.deepEqual(restored, DEFAULT_LAYOUT_PREFS);
});

test("copyTextToClipboard falls back to execCommand when navigator.clipboard rejects", async () => {
  let execCalled = false;
  Object.defineProperty(globalThis.navigator, "clipboard", {
    configurable: true,
    value: {
      writeText: async () => {
        throw new Error("blocked on insecure http origin");
      },
    },
  });
  document.execCommand = (cmd) => {
    if (cmd === "copy") execCalled = true;
    return true;
  };
  const ok = await copyTextToClipboard("echo hello");
  assert.equal(ok, true);
  assert.equal(execCalled, true);
});

test("partitionHostPills folds excess online hosts while keeping @local, active host, and high-priority hosts visible", () => {
  const hosts = [
    { alias: "baidu1", reachable: true },
    { alias: "baidu2", reachable: true },
    { alias: "@local", reachable: true },
    { alias: "sim_eval8", reachable: true },
    { alias: "baidu3", reachable: true },
    { alias: "aibox", reachable: false },
    { alias: "jt", reachable: false },
  ];

  // Collapsed default: keeps 1 priority host (@local) and reports +4 online hidden
  const collapsed = partitionHostPills(hosts, {
    activeHost: "all",
    showAllOnline: false,
    showOffline: false,
    collapsedOnlineLimit: 1,
    collapseThreshold: 2,
    priorityCounts: { sim_eval8: 5 },
  });
  assert.equal(collapsed.canCollapseOnline, true);
  assert.deepEqual(
    collapsed.onlineHosts.map((h) => h.alias),
    ["@local", "sim_eval8", "baidu1", "baidu2", "baidu3"],
  );
  assert.deepEqual(
    collapsed.visibleOnline.map((h) => h.alias),
    ["@local"],
  );
  assert.equal(collapsed.hiddenOnlineCount, 4);
  assert.equal(collapsed.hiddenOfflineCount, 2);

  // Collapsed with active online host selected: surfaces selected host even if lower priority
  const collapsedSelected = partitionHostPills(hosts, {
    activeHost: "baidu3",
    showAllOnline: false,
    showOffline: false,
    collapsedOnlineLimit: 1,
    collapseThreshold: 2,
    priorityCounts: { sim_eval8: 5 },
  });
  assert.deepEqual(
    collapsedSelected.visibleOnline.map((h) => h.alias),
    ["baidu3"],
  );
  assert.equal(collapsedSelected.hiddenOnlineCount, 4);

  // Expanded: shows all online hosts, keeps offline folded until toggled
  const expanded = partitionHostPills(hosts, {
    activeHost: "all",
    showAllOnline: true,
    showOffline: false,
    collapsedOnlineLimit: 1,
    collapseThreshold: 2,
  });
  assert.equal(expanded.visibleOnline.length, 5);
  assert.equal(expanded.hiddenOnlineCount, 0);
  assert.equal(expanded.visibleOffline.length, 0);
  assert.equal(expanded.hiddenOfflineCount, 2);

  // Small host count (<= threshold): does not collapse online hosts
  const small = partitionHostPills(
    [
      { alias: "@local", reachable: true },
      { alias: "sim_eval8", reachable: true },
    ],
    {
      activeHost: "all",
      showAllOnline: false,
      showOffline: false,
      collapsedOnlineLimit: 1,
      collapseThreshold: 2,
    },
  );
  assert.equal(small.canCollapseOnline, false);
  assert.equal(small.visibleOnline.length, 2);
  assert.equal(small.hiddenOnlineCount, 0);
});
