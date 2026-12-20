import { test, expect } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import {
  agentLabel,
  SendForm,
  AgentPatch,
  AgentRecording,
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

import { act } from "react";
import { Window } from "happy-dom";
import { createRoot } from "react-dom/client";
import { AgentSession, AgentBar } from "./agent-review";

test("PR footer submits one request, survives refresh and restores a failed draft", async () => {
  const browser = new Window({ url: "https://pull.example.org/project/1" });
  // Drive the initial inbox refresh explicitly, before unmounting React.
  let refresh: () => void;
  Object.assign(browser, {
    setTimeout(fn: () => void) {
      refresh = fn;
      return 1;
    },
  });
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  const calls: unknown[] = [];
  let ids: number[] = [];
  let jobs: unknown[] = [];
  const globals = {
    IS_REACT_ACT_ENVIRONMENT: true,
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
      const mount = async () => {
        const root = createRoot(container as unknown as HTMLElement);
        await act(async () => {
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
        });
        await act(async () => refresh());
        return root;
      };
      browser.sessionStorage.setItem(
        "fixture" + index,
        JSON.stringify({ message })
      );
      let root = await mount();
      expect(container.querySelectorAll("button")).toHaveLength(1);
      expect(container.textContent).toContain(count + " new comment");
      expect(container.textContent).not.toContain("Unlock");
      const button = container.querySelector("button")!;
      expect(button.disabled).toBe(false);
      await act(async () => button.click());
      expect(calls).toHaveLength(index + 1);
      expect(calls[index]).toMatchObject({
        message,
        ids,
        repo: "owner/project",
        pr: 1,
        head: "abc",
      });
      await act(async () => root.unmount());
      root = await mount();
      expect(container.querySelector("textarea")?.value).toBe(message);
      expect(container.textContent).toContain("test failure");
      expect(calls).toHaveLength(index + 1);
      await act(async () => root.unmount());
    }
  } finally {
    await browser.happyDOM.close();
    for (const key of Object.keys(globals)) {
      if (previous[key]) Object.defineProperty(globalThis, key, previous[key]);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

test("recordings stay unloaded until playback and explain unavailable apps", () => {
  const render = (job: Parameters<typeof AgentRecording>[0]["job"]) =>
    renderToStaticMarkup(
      <AgentRecording job={job} query="repo=owner%2Fproject&pr=1" />
    );
  const output = render({ id: "job", recorded: true, tip: "aabbccdd123" });
  expect(output).toContain("App recording · aabbccdd");
  expect(output).toContain('preload="none"');
  expect(output).toContain(
    "/api/agent/recording?repo=owner%2Fproject&amp;pr=1&amp;id=job"
  );
  expect(render({ id: "job", recordingError: "No app" })).toBe(
    "<span>No app</span>"
  );
});
