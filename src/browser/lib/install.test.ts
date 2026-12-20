import { expect, mock, test } from "bun:test";
import { createInstallStore } from "./install";

test("an early install offer survives mounting and can only be used once", () => {
  const target = new EventTarget();
  const store = createInstallStore(target, false);
  const prompt = mock(async () => {});
  const offer = () =>
    target.dispatchEvent(
      Object.assign(new Event("beforeinstallprompt", { cancelable: true }), {
        prompt,
      })
    );
  expect(store.available()).toBe(false);
  expect(offer()).toBe(false);
  const notify = mock(() => {});
  const unsubscribe = store.subscribe(notify);
  expect(store.available()).toBe(true);
  expect(prompt).not.toHaveBeenCalled();
  store.install();
  store.install();
  expect(prompt).toHaveBeenCalledTimes(1);
  expect(store.available()).toBe(false);
  expect(notify).toHaveBeenCalledTimes(1);
  unsubscribe();
  offer();
  expect(store.available()).toBe(true);
  target.dispatchEvent(new Event("appinstalled"));
  expect(store.available()).toBe(false);
  expect(notify).toHaveBeenCalledTimes(1);
});

test("standalone windows ignore install offers", () => {
  const target = new EventTarget();
  const store = createInstallStore(target, true);
  target.dispatchEvent(new Event("beforeinstallprompt"));
  expect(store.available()).toBe(false);
});
