import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeVM from "node:vm";

import { describe, expect, it } from "vite-plus/test";

import {
  THREAD_FEED_MAINTAIN_SCROLL_AT_END,
  THREAD_FEED_MAINTAIN_SCROLL_AT_END_THRESHOLD,
} from "./threadFeedEndFollow";

const require = NodeModule.createRequire(import.meta.url);

interface ListInternals {
  readonly checkAtBottom: (ctx: unknown) => void;
  readonly getPreservedEndAnchorOffsetDiff: (ctx: unknown) => number | undefined;
  readonly settleUserScroll: (ctx: unknown) => void;
}

interface KeyboardChatHelpers {
  readonly isScrollAtEnd: (
    scrollOffset: number,
    layoutHeight: number,
    contentHeight: number,
    inverted?: boolean,
    endInset?: number,
  ) => boolean;
}

// The end checks are internal to the patched bundle; expose them from the native build as seen on iOS.
function loadPatchedListInternals(): ListInternals {
  const webBundlePath = require.resolve("@legendapp/list/react-native");
  const bundlePath = NodePath.join(NodePath.dirname(webBundlePath), "react-native.js");
  const source = `${NodeFS.readFileSync(bundlePath, "utf8")}\nmodule.exports.internals = { checkAtBottom, getPreservedEndAnchorOffsetDiff, settleUserScroll };`;
  const inert: object = new Proxy(function () {}, {
    get: (_target, key) => (key === Symbol.toPrimitive ? () => "" : inert),
    apply: () => inert,
    construct: () => inert,
  });
  const withInertFallback = (target: object) =>
    new Proxy(target, {
      get: (object, key) => (key in object ? Reflect.get(object, key) : inert),
    });
  const reactNative = withInertFallback({ Platform: withInertFallback({ OS: "ios" }) });
  const module = { exports: {} as { internals?: ListInternals } };
  NodeVM.compileFunction(source, ["exports", "require", "module"], { filename: bundlePath })(
    module.exports,
    (id: string) => (id === "react-native" ? reactNative : inert),
    module,
  );
  const internals = module.exports.internals;
  if (!internals) throw new Error(`list internals not found in ${bundlePath}`);
  return internals;
}

function loadPatchedKeyboardChatHelpers(): KeyboardChatHelpers {
  const helpersPath =
    require.resolve("react-native-keyboard-controller/lib/commonjs/components/KeyboardChatScrollView/useChatKeyboard/helpers.js");
  const source = NodeFS.readFileSync(helpersPath, "utf8");
  const module = { exports: {} as Partial<KeyboardChatHelpers> };
  NodeVM.compileFunction(source, ["exports", "require", "module"], { filename: helpersPath })(
    module.exports,
    () => ({ interpolate: () => 0 }),
    module,
  );
  if (typeof module.exports.isScrollAtEnd !== "function") {
    throw new Error(`isScrollAtEnd not found in ${helpersPath}`);
  }
  return { isScrollAtEnd: module.exports.isScrollAtEnd };
}

const { checkAtBottom, getPreservedEndAnchorOffsetDiff, settleUserScroll } =
  loadPatchedListInternals();
const { isScrollAtEnd } = loadPatchedKeyboardChatHelpers();

// iPhone 17 Pro thread feed: header inset 116, composer inset 142.5, rows 693.29,
// so the end rests at -38.21 and the start at -116.
const scrollLength = 874;
const insetTop = 116;
const insetBottom = 142.5;
const contentSize = 835.79;

function createFeedList(scroll: number, rowsLength = contentSize - insetBottom) {
  const values = new Map<string, unknown>([["totalSize", rowsLength]]);
  const ctx = {
    values,
    listeners: new Map(),
    scrollAxisGap: 0,
    state: {
      queuedInitialLayout: true,
      didFinishInitialScroll: true,
      scroll,
      scrollLength,
      scheduledWork: { cancel: () => {}, has: () => false },
      props: {
        data: [{}],
        contentInset: { top: insetTop, bottom: insetBottom },
        maintainScrollAtEnd: THREAD_FEED_MAINTAIN_SCROLL_AT_END,
        maintainScrollAtEndThreshold: THREAD_FEED_MAINTAIN_SCROLL_AT_END_THRESHOLD,
        onEndReachedThreshold: 0.5,
      },
    },
  };
  return { ctx, values };
}

function isAtEnd(scroll: number, rowsLength?: number) {
  const { ctx, values } = createFeedList(scroll, rowsLength);
  checkAtBottom(ctx);
  return values.get("isAtEnd");
}

describe("patched LegendList end detection in the thread feed", () => {
  it("does not report the start edge as the end when content overflows below the header inset", () => {
    expect(isAtEnd(contentSize - scrollLength)).toBe(true);
    expect(isAtEnd(-insetTop, 758 - insetBottom), "content that exactly fits").toBe(true);

    expect(
      isAtEnd(-insetTop),
      "a feed pulled to its start edge (scroll -116) is 77.8pt from its end",
    ).toBe(false);
    expect(isAtEnd(-114), "a feed just below its start edge is 75.8pt from its end").toBe(false);
  });

  it("does not re-arm end following when a pull to the start edge is released", () => {
    const { ctx, values } = createFeedList(-insetTop);
    checkAtBottom(ctx);
    Object.assign(ctx.state, { userScrollContentSize: contentSize });
    settleUserScroll(ctx);
    checkAtBottom(ctx);

    expect(values.get("isFollowingEnd")).toBe(false);
    expect(values.get("isWithinMaintainScrollAtEndThreshold")).toBe(false);
  });

  it("ignores preserved bootstrap end-anchor correction once the user interrupted end following", () => {
    const firstRowSize = 1800;
    const lastRowSize = 200;
    const totalRowsSize = firstRowSize + lastRowSize;
    const { ctx } = createFeedList(1200, totalRowsSize);
    const items = [{ id: "m-0" }, { id: "m-1" }];
    Object.assign(ctx.state.props, {
      data: items,
      keyExtractor: (item: { id: string }) => item.id,
      estimatedItemSize: lastRowSize,
    });
    Object.assign(ctx.state, {
      idCache: [],
      positions: [0, firstRowSize],
      sizes: new Map<string, number>([
        ["m-0", firstRowSize],
        ["m-1", lastRowSize],
      ]),
      sizesKnown: new Map<string, number>([
        ["m-0", firstRowSize],
        ["m-1", lastRowSize],
      ]),
      endFollowInterrupted: false,
      initialScroll: { index: 1, viewPosition: 1 },
      lastNativeScroll: 800,
    });

    // While end-following has NOT been interrupted, LegendList computes a non-zero correction
    // back to the end anchor (2000 - 874 + 142.5 = 1268.5; diff from 800 = 468.5).
    const activeDiff = getPreservedEndAnchorOffsetDiff(ctx);
    expect(activeDiff).toBeDefined();
    expect(activeDiff).toBeGreaterThan(0);

    // Once the user interrupted end-following, the preserved bootstrap anchor is suppressed.
    Object.assign(ctx.state, { endFollowInterrupted: true });
    expect(getPreservedEndAnchorOffsetDiff(ctx)).toBeUndefined();
  });
});

describe("patched KeyboardChatScrollView isScrollAtEnd", () => {
  it("accounts for endInset (extraContentPadding) so scrolling up inside Project Hub does not read as at-end", () => {
    // Live iPhone 18 Pro Project Hub Coordinator measurements:
    // layoutHeight = 638, raw contentHeight = 20268, extraContentPadding = 106 -> maxScroll = 19736.
    const layoutHeight = 638;
    const contentHeight = 20268;
    const endInset = 106;
    const maxScroll = contentHeight - layoutHeight + endInset;

    expect(isScrollAtEnd(maxScroll, layoutHeight, contentHeight, false, endInset)).toBe(true);
    expect(isScrollAtEnd(maxScroll - 15, layoutHeight, contentHeight, false, endInset)).toBe(true);
    // Scrolled up 75pt: previously evaluated to true when endInset was omitted, shifting scroll down.
    expect(isScrollAtEnd(maxScroll - 75, layoutHeight, contentHeight, false, endInset)).toBe(false);
    expect(isScrollAtEnd(maxScroll - 120, layoutHeight, contentHeight, false, endInset)).toBe(
      false,
    );
  });
});
