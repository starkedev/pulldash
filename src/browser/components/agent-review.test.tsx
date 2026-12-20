import { test, expect } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import {
  agentLabel,
  SendForm,
  AgentPatch,
  ResumeGroup,
  withCachedPatches,
} from "./agent-review";

test("published agent comments retain provider attribution", () => {
  const group = {
    head: "a",
    baseline: "b",
    replies: [
      { root: 1, reply: 2 },
      { root: 3, reply: 4 },
    ],
  };
  const job = {
    ...group,
    id: "job",
    status: "running" as const,
    stage: "fix",
    comments: [
      { id: 10, provider: "Codex" as const },
      { id: 11, provider: "Claude" as const },
      { id: 12, provider: "agy" as const, role: "fix" as const },
      { id: 13, provider: "agy" as const, role: "review" as const },
    ],
  };
  expect(agentLabel([job], 10)).toBe("Codex · Fix");
  expect(agentLabel([job], 11)).toBe("Claude · Review");
  expect(agentLabel([job], 12)).toBe("agy · Fix");
  expect(agentLabel([job], 13)).toBe("agy · Review");
  expect(agentLabel([job], 2)).toBeUndefined();
});

test("each round shows its range without mounting the patch until expanded", () => {
  const output = renderToStaticMarkup(
    <AgentPatch
      job={{
        baseline: "db741b90",
        tip: "ca664821",
        patch: "-old\n+<script>new</script>",
      }}
    />
  );
  expect(output).toContain("db741b90 → ca664821");
  expect(output).not.toContain("<pre");
});

test("status polling retains only patches for matching job IDs", () => {
  const base = {
    head: "abc",
    baseline: "def",
    status: "running" as const,
    stage: "review",
    replies: [],
    comments: [],
  };
  const old = { ...base, id: "old", patch: "first diff" };
  const current = { ...base, id: "new", patch: undefined };
  expect(withCachedPatches([old], [current, { ...base, id: "old" }])).toEqual([
    current,
    old,
  ]);
});

test("a stale full diff permits resuming only the saved review", () => {
  const render = (tip?: string) =>
    renderToStaticMarkup(
      <ResumeGroup
        job={{ status: "paused", pauseId: "pause", tip }}
        stale
        busy={false}
        onResume={() => {}}
      />
    );
  expect(render()).toContain(" disabled=");
  expect(render("pushed")).toContain("Resume review");
  expect(render("pushed")).not.toContain(" disabled=");
});

test("one send control accepts comments, instructions or both", () => {
  for (const [count, message] of [
    [0, " "],
    [1, ""],
    [0, "check"],
    [2, "check"],
  ] as const) {
    const html = renderToStaticMarkup(
      <SendForm
        count={count}
        message={message}
        disabled={false}
        busy={false}
        onSubmit={() => {}}
        onChange={() => {}}
      />
    );
    expect(html.match(/<button/g)).toHaveLength(1);
    expect(html).toContain("Send to T3");
    expect(html.includes("disabled=")).toBe(!count && !message.trim());
  }
});

import { Window } from "happy-dom";
import { createRoot } from "react-dom/client";
import { AgentSession, AgentBar } from "./agent-review";

test("PR footer submits one request, survives refresh and restores a failed draft", async () => {
  const browser = new Window({ url: "https://pull.example.org/project/1" });
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  const calls: unknown[] = [];
  let ids: number[] = [];
  let jobs: unknown[] = [];
  const globals = {
    window: browser,
    document: browser.document,
    sessionStorage: browser.sessionStorage,
    fetch: async (path: string, init: RequestInit) => {
      if (path.includes("/status?")) return Response.json({ jobs });
      if (path.includes("/inbox?")) return Response.json({ head: "abc", ids });
      if (!path.endsWith("/send")) throw Error("Unexpected route");
      const body = JSON.parse(String(init.body));
      calls.push(body);
      jobs = [
        {
          id: body.id,
          status: "failed",
          stage: "Preparing fix",
          error: "test failure",
          comments: [],
        },
      ];
      return Response.json(jobs[0]);
    },
  };
  const container = browser.document.createElement("div");
  browser.document.body.appendChild(container);
  function waitForText(text: string) {
    return new Promise<void>((resolve) => {
      if (container.textContent.includes(text)) return resolve();
      const observer = new browser.MutationObserver(() => {
        if (container.textContent.includes(text)) {
          observer.disconnect();
          resolve();
        }
      });
      observer.observe(container, {
        subtree: true,
        characterData: true,
        childList: true,
      });
    });
  }
  try {
    Object.assign(globalThis, globals);
    for (const [index, [count, message]] of (
      [
        [1, ""],
        [0, "instructions"],
        [1, "both"],
      ] as const
    ).entries()) {
      jobs = [];
      ids = count ? [42] : [];
      const mount = () => {
        const root = createRoot(container as unknown as HTMLElement);
        root.render(
          <AgentSession
            scope={"fixture" + index}
            repo="owner/project"
            pr={1}
            enabled
            mountedHead="abc"
          >
            <AgentBar />
          </AgentSession>
        );
        return root;
      };
      browser.sessionStorage.setItem(
        "fixture" + index,
        JSON.stringify({ message })
      );
      let root = mount();
      await waitForText(count + " new comment");
      expect(container.querySelectorAll("button")).toHaveLength(1);
      expect(container.textContent).toContain(count + " new comment");
      expect(container.textContent).not.toContain("Unlock");
      const button = container.querySelector("button")!;
      expect(button.disabled).toBe(false);
      button.click();
      await waitForText("test failure");
      expect(calls).toHaveLength(index + 1);
      expect(calls[index]).toMatchObject({
        message,
        ids,
        repo: "owner/project",
        pr: 1,
        head: "abc",
      });
      root.unmount();
      root = mount();
      await waitForText(count + " new comment");
      expect(container.querySelector("textarea")?.value).toBe(message);
      expect(container.textContent).toContain("test failure");
      expect(calls).toHaveLength(index + 1);
      root.unmount();
    }
  } finally {
    await browser.happyDOM.close();
    for (const key of Object.keys(globals)) {
      if (previous[key]) Object.defineProperty(globalThis, key, previous[key]);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
