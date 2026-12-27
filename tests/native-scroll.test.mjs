import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import ts from "typescript";
import { JSDOM } from "jsdom";

const source = new URL(
  "../features/conversation/use-native-scroll.ts",
  import.meta.url,
).href;
const hooks = registerHooks({
  load(url, context, next) {
    if (url !== source) return next(url, context);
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
const dom = new JSDOM("<div id='root'></div>");
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const frames = [];
globalThis.requestAnimationFrame = (callback) => frames.push(callback);
let resize;
globalThis.ResizeObserver = class {
  constructor(callback) {
    resize = callback;
  }
  observe() {}
  disconnect() {}
};
const { createElement: h, act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { useNativeScroll } = await import(source);
hooks.deregister();

test("async history opens at latest, upward reading stays put, older pages retain viewport", async () => {
  let api;
  function Harness(props) {
    api = useNativeScroll(props);
    return h(
      "div",
      { ref: api.scroll, onScroll: api.onScroll },
      h("div", { ref: api.content }),
    );
  }
  const root = createRoot(document.getElementById("root"));
  let history = null;
  const render = (extra = {}) =>
    act(() =>
      root.render(
        h(Harness, {
          history,
          ready: history !== null,
          working: false,
          ...extra,
        }),
      ),
    );
  try {
    await render();
    const viewport = document.querySelector("#root > div");
    let height = 300,
      top = 0;
    Object.defineProperties(viewport, {
      scrollHeight: { get: () => height },
      clientHeight: { get: () => 300 },
      scrollTop: {
        get: () => top,
        set: (value) => {
          top = Math.max(0, Math.min(value, height - 300));
        },
      },
    });
    height = 1800;
    history = { messages: ["delayed Claude history"] };
    await render();
    assert.equal(
      top,
      1500,
      "history arriving after mount must scroll to latest",
    );
    viewport.scrollTop = 400;
    await act(() => viewport.dispatchEvent(new window.Event("scroll")));
    height = 2100;
    history = { messages: ["new reply"] };
    await render();
    resize();
    assert.equal(
      top,
      400,
      "new replies and image layout must not interrupt reading",
    );
    viewport.scrollTop = 1780;
    await act(() => viewport.dispatchEvent(new window.Event("scroll")));
    // Async downward expansion that emits a scroll event before next layout must keep bottom-follow active.
    height = 2250;
    await act(() => viewport.dispatchEvent(new window.Event("scroll")));
    assert.equal(api.atBottom, true);
    height = 2300;
    resize();
    assert.equal(
      top,
      2000,
      "readers near the latest message follow layout changes",
    );
    viewport.scrollTop = 400;
    await act(() => viewport.dispatchEvent(new window.Event("scroll")));
    assert.equal(api.atBottom, false);
    viewport.scrollTop = 0;
    await act(() => viewport.dispatchEvent(new window.Event("scroll")));
    let finish;
    const loading = api.older(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    await render({ working: true });
    assert.equal(
      top,
      0,
      "unrelated status changes must not consume the older-page anchor",
    );
    height = 3200;
    history = { messages: ["older", "existing"] };
    await render();
    finish();
    await loading;
    frames.splice(0).forEach((callback) => callback());
    assert.equal(
      top,
      900,
      "prepending a page preserves the visible existing message",
    );
    await act(async () => {
      api.toBottom();
    });
    assert.equal(top, 2900, "sending returns to the latest message");
    assert.equal(api.atBottom, true);
  } finally {
    await act(() => root.unmount());
  }
});

test("active touch drag and upward wheel never fight ResizeObserver or streaming updates", async () => {
  let api;
  function Harness(props) {
    api = useNativeScroll(props);
    return h(
      "div",
      { ref: api.scroll, onScroll: api.onScroll },
      h("div", { ref: api.content }),
    );
  }
  const root = createRoot(document.getElementById("root"));
  let history = { messages: ["initial"] };
  const render = (extra = {}) =>
    act(() =>
      root.render(
        h(Harness, {
          history,
          turns: [],
          ready: true,
          working: true,
          ...extra,
        }),
      ),
    );
  try {
    await render();
    const viewport = document.querySelector("#root > div");
    let height = 2000,
      top = 0;
    Object.defineProperties(viewport, {
      scrollHeight: { get: () => height },
      clientHeight: { get: () => 400 },
      scrollTop: {
        get: () => top,
        set: (value) => {
          top = Math.max(0, Math.min(value, height - 400));
        },
      },
    });
    await render({ turns: [{ id: "t1" }] });
    assert.equal(top, 1600);
    assert.equal(api.atBottom, true);
    assert.equal(api.hasUnread, false);

    // Simulate finger touching down and dragging downward (scrolling up into history)
    const touchStart = new window.Event("touchstart");
    Object.defineProperty(touchStart, "touches", { value: [{ clientY: 300 }] });
    const touchMove = new window.Event("touchmove");
    Object.defineProperty(touchMove, "touches", { value: [{ clientY: 332 }] });
    const touchEnd = new window.Event("touchend");

    await act(() => {
      viewport.dispatchEvent(touchStart);
      viewport.dispatchEvent(touchMove);
    });
    assert.equal(api.atBottom, false, "upward touch drag must immediately detach bottom-follow");

    // Simulate streaming growth + ResizeObserver while finger is still down
    viewport.scrollTop = 1560; // still within 80px of bottom, must NOT snap back!
    await act(() => viewport.dispatchEvent(new window.Event("scroll")));
    height = 2400;
    history = { messages: ["initial", "streamed chunk"] };
    await render({ turns: [{ id: "t1", partial: "more" }] });
    await act(() => resize());
    assert.equal(top, 1560, "streaming and ResizeObserver must never yank active touch drag back to bottom");
    assert.equal(api.hasUnread, true, "new streamed content while scrolled up sets unread badge");

    await act(() => viewport.dispatchEvent(touchEnd));
    assert.equal(top, 1560, "releasing finger must stay at reading position");

    // Jump back to bottom clears unread state
    await act(() => api.toBottom());
    assert.equal(top, 2000);
    assert.equal(api.atBottom, true);
    assert.equal(api.hasUnread, false);

    // Upward mouse wheel followed by small smooth-scroll frames (3px each) must stay detached
    const wheelUp = new window.Event("wheel");
    Object.defineProperty(wheelUp, "deltaY", { value: -40 });
    await act(() => viewport.dispatchEvent(wheelUp));
    assert.equal(api.atBottom, false, "upward wheel must immediately detach bottom-follow");
    for (let step = 1; step <= 10; step++) {
      viewport.scrollTop = 2000 - step * 3;
      await act(() => viewport.dispatchEvent(new window.Event("scroll")));
    }
    assert.equal(
      api.atBottom,
      false,
      "small smooth-scroll upward frames inside the 80px zone must not snap atBottom back to true",
    );
  } finally {
    await act(() => root.unmount());
  }
});

test("detached reading near bottom stays put on passive scroll events, keyboard PageUp detaches, and unchanged polls do not churn", async () => {
  let api;
  function Harness(props) {
    api = useNativeScroll(props);
    return h(
      "div",
      { ref: api.scroll, onScroll: api.onScroll },
      h("div", { ref: api.content }),
    );
  }
  const root = createRoot(document.getElementById("root"));
  const history = { messages: ["m1"] };
  const render = (extra = {}) =>
    act(() =>
      root.render(
        h(Harness, {
          history,
          turns: [{ id: "t1" }],
          contentKey: "k1",
          ready: true,
          working: true,
          ...extra,
        }),
      ),
    );
  try {
    await render();
    const viewport = document.querySelector("#root > div");
    let height = 2000,
      top = 0,
      scrollSetCount = 0;
    Object.defineProperties(viewport, {
      scrollHeight: { get: () => height },
      clientHeight: { get: () => 400 },
      scrollTop: {
        get: () => top,
        set: (value) => {
          scrollSetCount += 1;
          top = Math.max(0, Math.min(value, height - 400));
        },
      },
    });
    await render({ contentKey: "k2" });
    assert.equal(top, 1600);
    const setsAfterSync = scrollSetCount;

    // Repeated poll renders with new object identity but identical contentKey must not rewrite scrollTop
    await render({ history: { messages: ["m1"] }, turns: [{ id: "t1" }], contentKey: "k2" });
    await render({ history: { messages: ["m1"] }, turns: [{ id: "t1" }], contentKey: "k2" });
    assert.equal(
      scrollSetCount,
      setsAfterSync,
      "unchanged poll refreshes must not trigger redundant scrollTop assignments",
    );

    // Keyboard PageUp detaches bottom-follow immediately
    const pageUp = new window.Event("keydown");
    Object.defineProperty(pageUp, "key", { value: "PageUp" });
    await act(() => viewport.dispatchEvent(pageUp));
    assert.equal(api.atBottom, false);

    // Scroll slightly upward (still within 80px of bottom)
    viewport.scrollTop = 1550;
    await act(() => viewport.dispatchEvent(new window.Event("scroll")));
    assert.equal(api.atBottom, false);

    // Passive scroll event (scrolledDown === false, e.g. from layout shift) inside 80px zone MUST NOT re-attach!
    await act(() => viewport.dispatchEvent(new window.Event("scroll")));
    assert.equal(api.atBottom, false);

    // Unchanged contentKey poll while detached must NOT set false unread badge
    await render({ history: { messages: ["m1"] }, turns: [{ id: "t1" }], contentKey: "k2" });
    assert.equal(api.hasUnread, false);

    // New content arriving while detached must NOT yank reader down, and sets unread badge
    height = 2400;
    await render({ contentKey: "k3" });
    await act(() => resize());
    assert.equal(top, 1550, "passive near-bottom pause must never re-attach and yank down");
    assert.equal(api.hasUnread, true);

    // Explicit downward scroll to the bottom re-attaches cleanly
    const wheelDown = new window.Event("wheel");
    Object.defineProperty(wheelDown, "deltaY", { value: 60 });
    await act(() => viewport.dispatchEvent(wheelDown));
    viewport.scrollTop = 1980;
    await act(() => viewport.dispatchEvent(new window.Event("scroll")));
    assert.equal(api.atBottom, true);
    assert.equal(api.hasUnread, false);
  } finally {
    await act(() => root.unmount());
  }
});
