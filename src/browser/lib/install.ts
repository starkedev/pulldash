type InstallPrompt = Event & { prompt(): Promise<unknown> };

// Capture the browser's one-shot offer before React mounts and keep it across routes.
export function createInstallStore(target: EventTarget, standalone: boolean) {
  let offer: InstallPrompt | null = null;
  const listeners = new Set<() => void>();
  function update(next: InstallPrompt | null) {
    offer = next;
    for (const notify of listeners) notify();
  }

  if (!standalone) {
    target.addEventListener("beforeinstallprompt", (event) => {
      event.preventDefault();
      update(event as InstallPrompt);
    });
    target.addEventListener("appinstalled", () => update(null));
  }

  return {
    subscribe(notify: () => void) {
      listeners.add(notify);
      return () => {
        listeners.delete(notify);
      };
    },
    available: () => offer !== null,
    install() {
      if (!offer) return;
      const current = offer;
      update(null);
      void current.prompt().catch(console.error);
    },
  };
}
