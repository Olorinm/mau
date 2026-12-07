import { afterEach, describe, expect, it, vi } from "vitest";
import { normalizeFileMarkdownLinks, normalizePartFileLinks, openChatResource } from "../web/src/screens/resource-open.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("normalizeFileMarkdownLinks", () => {
  it("converts file:/// markdown links and line ranges to POSIX paths while skipping code blocks and inline code", () => {
    const input = [
      "See [handler.go](file:///Users/alice/repo/handler.go#L13-L30) and [doc](file://localhost/Users/alice/a%20b.md#L5).",
      "Inline code `[keep](file:///Users/alice/skip.go)` stays untouched.",
      "```md",
      "[fenced](file:///Users/alice/in-fence.go#L1)",
      "```",
      "After fence: [ok.ts](file:///Users/alice/ok.ts).",
    ].join("\n");

    expect(normalizeFileMarkdownLinks(input)).toBe([
      "See [handler.go](/Users/alice/repo/handler.go#L13) and [doc](/Users/alice/a%20b.md#L5).",
      "Inline code `[keep](file:///Users/alice/skip.go)` stays untouched.",
      "```md",
      "[fenced](file:///Users/alice/in-fence.go#L1)",
      "```",
      "After fence: [ok.ts](/Users/alice/ok.ts).",
    ].join("\n"));
  });

  it("normalizes text parts only", () => {
    const parts = normalizePartFileLinks([
      { id: "p1", type: "text", text: "[a](file:///tmp/a.txt#L2-L4)" },
      { id: "p2", type: "note", text: "[b](file:///tmp/b.txt)", tone: "info" },
    ]);
    expect(parts[0]).toEqual({ id: "p1", type: "text", text: "[a](/tmp/a.txt#L2)" });
    expect(parts[1]).toEqual({ id: "p2", type: "note", text: "[b](file:///tmp/b.txt)", tone: "info" });
  });
});

describe("openChatResource", () => {
  it("opens https URLs in a new window in regular browsers and blocks javascript: URLs", () => {
    const open = vi.fn();
    vi.stubGlobal("window", { open });

    openChatResource(
      { id: "1", kind: "url", origin: "http", title: "Docs", uri: "https://example.com/docs" },
      "open",
      { zh: true },
    );
    expect(open).toHaveBeenCalledWith("https://example.com/docs", "_blank", "noopener,noreferrer");

    open.mockClear();
    openChatResource(
      { id: "2", kind: "url", origin: "http", title: "Bad", uri: "javascript:alert(1)" },
      "open",
      { zh: true },
    );
    expect(open).not.toHaveBeenCalled();
  });

  it("routes http URLs and local paths through Mau native bridge when present", () => {
    const postMessage = vi.fn();
    vi.stubGlobal("window", { webkit: { messageHandlers: { mauNative: { postMessage } } } });

    openChatResource(
      { id: "1", kind: "url", origin: "http", title: "Feishu", uri: "https://bytedance.larkoffice.com/wiki/abc" },
      "open",
      { zh: true },
    );
    expect(postMessage).toHaveBeenCalledWith({ action: "openUrl", url: "https://bytedance.larkoffice.com/wiki/abc" });

    openChatResource(
      { id: "2", kind: "file", origin: "local", title: "handler.go", path: "/Users/alice/handler.go" },
      "reveal",
      { zh: true },
    );
    expect(postMessage).toHaveBeenCalledWith({ action: "revealPath", path: "/Users/alice/handler.go" });

    openChatResource(
      { id: "3", kind: "file", origin: "local", title: "handler.go", path: "/Users/alice/handler.go" },
      "open",
      { zh: true },
    );
    expect(postMessage).toHaveBeenCalledWith({ action: "openPath", path: "/Users/alice/handler.go" });
  });

  it("copies link/path to clipboard and notifies when requested or in browser for local files", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const notify = vi.fn();
    vi.stubGlobal("window", {});
    vi.stubGlobal("navigator", { clipboard: { writeText } });

    openChatResource(
      { id: "1", kind: "url", origin: "http", title: "Docs", uri: "https://example.com/docs" },
      "copy-contents",
      { notify, zh: true },
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(writeText).toHaveBeenCalledWith("https://example.com/docs");
    expect(notify).toHaveBeenCalledWith("已复制链接");

    writeText.mockClear();
    notify.mockClear();
    openChatResource(
      { id: "2", kind: "file", origin: "local", title: "handler.go", path: "/Users/alice/handler.go" },
      "reveal",
      { notify, zh: true },
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(writeText).toHaveBeenCalledWith("/Users/alice/handler.go");
    expect(notify).toHaveBeenCalledWith("已复制文件路径");
  });
});
