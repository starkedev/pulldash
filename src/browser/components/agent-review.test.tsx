import { test, expect } from "bun:test";
import { act, useEffect, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { Window } from "happy-dom";
import {
  AgentBadge,
  AgentBar,
  AgentSession,
  agentLabels,
  SendForm,
  settleDraft,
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
  expect(agentLabels([job]).get(10)).toBe("Codex · Fix");
  expect(agentLabels([job]).get(11)).toBe("Claude · Review");
  expect(agentLabels([job]).get(12)).toBe("agy · Fix");
  expect(agentLabels([job]).get(13)).toBe("agy · Review");
  expect(agentLabels([job]).get(2)).toBeUndefined();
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

test("a stale full diff permits resuming only a group that saved its fix", () => {
  const render = (tip?: string, failed = false) =>
    renderToStaticMarkup(
      <ResumeGroup
        job={
          failed
            ? { status: "failed", retryable: true, tip }
            : { status: "paused", pauseId: "pause", tip }
        }
        stale
        busy={false}
        onResume={() => {}}
      />
    );
  expect(render()).toContain(" disabled=");
  expect(render("pushed")).toContain("Resume review");
  expect(render("pushed")).not.toContain(" disabled=");
  expect(render("pushed", true)).toContain("Resume group");
  expect(render("pushed", true)).not.toContain(" disabled=");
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

type Reply = { status?: number; body: unknown };
const sent = { head: "abc", ids: [42] };
const job = {
  id: "job",
  baseline: "abc",
  stage: "Preparing fix",
  comments: [{ id: 10, provider: "Codex", role: "fix" }],
};

// Timers fire only through page.tick(), so nothing here depends on the clock.
async function withPage(
  worker: (path: string, body: any) => Reply | Promise<Reply>,
  use: (page: ReturnType<typeof create>) => Promise<void>
) {
  const browser = new Window({ url: "https://pull.example.org/project/1" });
  const container = browser.document.createElement("div");
  browser.document.body.appendChild(container);
  const timers = new Map<number, () => void>();
  let timer = 0;
  Object.assign(browser, {
    setTimeout: (run: () => void) => (timers.set(++timer, run), timer),
    clearTimeout: (id: number) => timers.delete(id),
  });
  const settle = (action: () => void) =>
    act(async () => {
      action();
      for (let i = 0; i < 50; i++) await Promise.resolve();
    });
  const button = (label: string) =>
    [...container.querySelectorAll("button")].find(
      (b) => b.textContent === label
    )!;
  function create() {
    let root = createRoot(container as unknown as HTMLElement);
    return {
      browser,
      container,
      timers,
      settle,
      text: () => container.textContent,
      input: () => container.querySelector("textarea")!,
      button,
      send: () => button("Send to T3"),
      render: (
        props: Partial<Parameters<typeof AgentSession>[0]> = {},
        children: ReactNode = <AgentBar />
      ) =>
        settle(() =>
          root.render(
            <AgentSession
              scope="fixture"
              repo="owner/project"
              pr={1}
              enabled
              open
              mountedHead="abc"
              {...props}
            >
              {children}
            </AgentSession>
          )
        ),
      tick: () =>
        settle(() => {
          const due = [...timers.values()];
          timers.clear();
          for (const run of due) run();
        }),
      async reload() {
        await settle(() => root.unmount());
        root = createRoot(container as unknown as HTMLElement);
      },
      close: () => settle(() => root.unmount()),
    };
  }
  const globals = {
    window: browser,
    document: browser.document,
    sessionStorage: browser.sessionStorage,
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch: async (path: string, init: RequestInit) => {
      const { status = 200, body } = await worker(
        path.slice("/api/agent/".length).split("?")[0],
        init.body && JSON.parse(String(init.body))
      );
      return { ok: status < 400, status, json: async () => body };
    },
  };
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  Object.assign(globalThis, globals);
  const page = create();
  try {
    await use(page);
  } finally {
    await page.close();
    await browser.happyDOM.close();
    for (const key of Object.keys(globals)) {
      if (previous[key]) Object.defineProperty(globalThis, key, previous[key]);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
}

test("PR footer submits one request, survives refresh and restores a failed draft", async () => {
  for (const [ids, message] of [
    [[42], ""],
    [[], "instructions"],
    [[42], "both"],
  ] as const) {
    const calls: unknown[] = [];
    let jobs: unknown[] = [];
    await withPage(
      (path, body) => {
        if (path === "status") return { body: { jobs } };
        if (path === "inbox") return { body: { head: "abc", ids } };
        calls.push(body);
        jobs = [
          { ...job, id: body.id, status: "failed", error: "test failure" },
        ];
        return { body: jobs[0] };
      },
      async (page) => {
        page.browser.sessionStorage.setItem(
          "fixture",
          JSON.stringify({ message })
        );
        await page.render();
        await page.tick();
        expect(page.text()).toContain(ids.length + " new comment");
        expect(page.container.querySelectorAll("button")).toHaveLength(1);
        expect(page.send().disabled).toBe(false);
        await page.settle(() => page.send().click());
        expect(page.text()).toContain("test failure");
        expect(calls).toHaveLength(1);
        expect(calls[0]).toMatchObject({
          message,
          ids,
          repo: "owner/project",
          pr: 1,
          head: "abc",
        });
        await page.reload();
        await page.render();
        await page.tick();
        expect(page.text()).toContain(ids.length + " new comment");
        expect(page.text()).toContain("test failure");
        expect(page.input().value).toBe(message);
        expect(calls).toHaveLength(1);
      }
    );
  }
});

test("changing account keeps the page mounted and drops the previous account's state", async () => {
  let mounts = 0;
  function Page() {
    useEffect(() => void mounts++, []);
    return (
      <>
        <AgentBar />
        <AgentBadge id={10} />
      </>
    );
  }
  const page = <Page />;
  let answer = (_: Reply) => {};
  const jobs = [{ ...job, status: "done", result: "private answer" }];
  let held = false;
  await withPage(
    (path) => {
      if (path === "inbox") return { body: sent };
      if (held) return new Promise<Reply>((resolve) => (answer = resolve));
      return { body: { jobs } };
    },
    async ({ browser, render, tick, settle, text, input }) => {
      browser.sessionStorage.setItem("one", '{"message":"mine"}');
      await render({ scope: "none", enabled: false }, page);
      await render({ scope: "one" }, page);
      await tick();
      expect(text()).toContain("private answer");
      expect(text()).toContain("Codex · Fix");
      held = true;
      await settle(() => browser.dispatchEvent(new browser.Event("focus")));
      await tick();
      const late = answer;
      await render({ scope: "two" }, page);
      await settle(() => late({ body: { jobs } }));
      expect(text()).not.toContain("private answer");
      expect(text()).not.toContain("Codex · Fix");
      expect(input().value).toBe("");
      held = false;
      await render({ scope: "two", comments: [] }, page);
      await tick();
      expect(text()).toContain("Codex · Fix");
      await render({ scope: "none", enabled: false }, page);
      expect(text()).toBe("");
      expect(mounts).toBe(1);
    }
  );
});

test("instructions return only when no fix came of them and the form is free", () => {
  const group = { ...job, head: "abc", replies: [], comments: [] };
  const old = (rest: object) => ({ ...group, id: "old", ...rest }) as any;
  const newer = { ...group, id: "new", status: "done" as const };
  const paused = old({ status: "paused" });
  const held = [{ id: "old", message: "first" }];

  const waiting = settleDraft({ message: "first", id: "old" }, [paused]);
  expect(waiting).toEqual({ message: "", held });
  expect(settleDraft(waiting, [paused])).toBe(waiting);
  expect(settleDraft(waiting, [old({ status: "running" })])).toBe(waiting);

  const failed = old({ status: "failed" });
  const back = { message: "first", held: [] };
  expect(settleDraft(waiting, [failed])).toEqual(back);
  expect(settleDraft(waiting, [newer, paused])).toEqual(back);
  for (const busy of [
    { message: "typed since", held },
    { message: "", id: "unanswered", held },
  ])
    expect(settleDraft(busy, [failed])).toBe(busy);
  // The newer group frees the form, so the older text comes back.
  expect(
    settleDraft({ message: "second", id: "new", held }, [newer, paused])
  ).toEqual(back);
  // Until the worker says whether that push landed, neither drop nor return it.
  for (const stage of ["Preparing fix", "Checking push"]) {
    const unsettled = old({
      status: "failed",
      retryable: true,
      stage,
      tip: "fix",
    });
    expect(settleDraft(waiting, [newer, unsettled])).toBe(waiting);
  }
  // Used instructions never return.
  for (const jobs of [
    [old({ status: "done" })],
    [newer, old({ status: "paused", stage: "Claude review", tip: "fix" })],
  ])
    expect(settleDraft(waiting, jobs)).toEqual({ message: "", held: [] });
});

test("a group that pauses before its push frees the form and can return its text", async () => {
  let jobs: unknown[] = [];
  await withPage(
    (path, body) => {
      if (path === "status") return { body: { jobs } };
      if (path === "inbox") return { body: sent };
      if (path === "send") {
        expect(body.held).toBeUndefined();
        if (jobs.length) return { status: 409, body: { error: "PR busy" } };
      }
      jobs =
        path === "resume"
          ? [{ ...(jobs[0] as object), status: "failed" }]
          : [{ ...job, id: body.id, status: "running" }];
      return { body: jobs[0] };
    },
    async (page) => {
      page.browser.sessionStorage.setItem("fixture", '{"message":"private"}');
      await page.render();
      await page.tick();
      await page.settle(() => page.send().click());
      await page.tick();
      expect(page.input().disabled).toBe(true);
      jobs = [{ ...(jobs[0] as object), status: "paused", pauseId: "pause" }];
      await page.tick();
      expect(page.input().disabled).toBe(false);
      expect(page.input().value).toBe("");
      expect(page.send().disabled).toBe(false);

      // A refused request in between must not cost the held text.
      await page.settle(() => page.send().click());
      expect(page.text()).toContain("PR busy");
      await page.reload();
      await page.render();
      await page.tick();
      await page.settle(() => page.button("Retry fix").click());
      expect(page.input().value).toBe("private");
    }
  );
});

test("polling re-renders comment badges only when a label changes", async () => {
  let renders = 0;
  // Calling the badge here makes this component the one that reads its context.
  function Badge() {
    renders++;
    return AgentBadge({ id: 10 });
  }
  const children = (
    <>
      <AgentBar />
      <Badge />
    </>
  );
  let current = { ...job, status: "running" };
  await withPage(
    () => ({ body: { jobs: [structuredClone(current)] } }),
    async ({ render, tick, text }) => {
      await render({}, children);
      await tick();
      expect(text()).toContain("Codex · Fix");
      const before = renders;
      current.stage = "Reviewing changes";
      await tick();
      expect(text()).toContain("Reviewing changes");
      expect(renders).toBe(before);
      current.comments = [{ id: 10, provider: "agy", role: "fix" }];
      await tick();
      expect(text()).toContain("agy · Fix");
      expect(renders).toBe(before + 1);
    }
  );
});

test("a closed or ineligible PR neither polls nor shows an error", async () => {
  for (const open of [false, true]) {
    const calls: string[] = [];
    let eligible = false;
    await withPage(
      (path) => {
        calls.push(path);
        if (path === "status") return { body: { jobs: [] } };
        return {
          body: eligible ? sent : { eligible: false, head: "", ids: [] },
        };
      },
      async ({ browser, render, tick, settle, timers, text }) => {
        await render({ open });
        await tick();
        expect(timers.size).toBe(0);
        expect(calls).toEqual(open ? ["status", "inbox"] : ["status"]);
        expect(text()).toBe("");

        // Only the user coming back, or the PR reopening, checks again.
        eligible = true;
        if (open)
          await settle(() => browser.dispatchEvent(new browser.Event("focus")));
        else await render({ open: true });
        await tick();
        expect(text()).toContain("1 new comment");
      }
    );
  }
});

test("a closed PR recovers from one failed status read", async () => {
  let down = true;
  await withPage(
    () => {
      if (down) throw Error("connection lost");
      return { body: { jobs: [{ ...job, status: "done" }] } };
    },
    async ({ render, tick, text }) => {
      await render({ open: false });
      await tick();
      down = false;
      await tick();
      expect(text()).toContain("T3 done");
      expect(text()).not.toContain("Refresh failed");
    }
  );
});

test("an unanswered submission keeps its ID and payload until the worker accounts for it", async () => {
  const calls: { id: string }[] = [];
  let send: Reply | undefined;
  let head = "abc";
  await withPage(
    (path, body) => {
      if (path === "inbox") return { body: { head, ids: [42] } };
      if (path === "status") {
        if (calls.length === 1) throw Error("connection lost");
        return { body: { jobs: [] } };
      }
      calls.push(body);
      if (!send) throw Error("connection lost");
      return send;
    },
    async (page) => {
      page.browser.sessionStorage.setItem("fixture", '{"message":"check"}');
      await page.render();
      await page.tick();
      await page.settle(() => page.send().click());
      await page.tick();
      expect(page.input().disabled).toBe(true);
      expect(page.text()).toContain("has not confirmed your last request");

      // The branch moves and the page reloads before the user tries again.
      head = "def";
      send = { status: 503, body: { error: "unavailable" } };
      await page.reload();
      await page.render();
      await page.tick();
      await page.settle(() => page.send().click());
      expect(calls[1]).toEqual(calls[0]);
      expect(page.input().disabled).toBe(true);

      send = { status: 409, body: { error: "PR changed." } };
      await page.settle(() => page.send().click());
      await page.tick();
      expect(calls[2]).toEqual(calls[0]);
      expect(page.input().disabled).toBe(false);
      expect(page.input().value).toBe("check");
      await page.render({ mountedHead: "def" });
      await page.settle(() => page.send().click());
      expect(calls[3].id).not.toBe(calls[0].id);
    }
  );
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
