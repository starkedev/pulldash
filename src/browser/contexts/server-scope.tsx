import {
  createContext,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from "react";
import { resolveServerScope, type ServerScope } from "../lib/org-scope";

const ScopeContext = createContext<{
  serverScope: ServerScope;
  retryScope: () => void;
  defaultOwner?: string;
  mediaEnabled: boolean;
} | null>(null);

export function useServerScope() {
  const value = useContext(ScopeContext);
  if (!value) throw new Error("Missing ServerScopeProvider");
  return value;
}

export function useMediaEnabled(): boolean {
  const value = useContext(ScopeContext);
  return value?.mediaEnabled ?? false;
}

export function ServerScopeProvider({ children }: { children: ReactNode }) {
  // Runtime org scope from self-hosted server (/api/config)
  // Fails closed: searches stay paused until the scope is known.
  const [serverScope, setServerScope] = useState<ServerScope>({
    status: "loading",
  });
  const [mediaEnabled, setMediaEnabled] = useState(false);
  const [scopeAttempt, setScopeAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setServerScope({ status: "loading" });
    setMediaEnabled(false);
    (async () => {
      let scope: ServerScope;
      let nextMediaEnabled = false;
      try {
        const res = await fetch("/api/config");
        const isJson = (res.headers.get("content-type") ?? "").includes("json");
        if (res.ok && !isJson) {
          const html = await res.text().catch(() => "");
          scope = resolveServerScope(res.status, null, {
            redirected: res.redirected,
            html,
          });
        } else {
          const body = res.ok ? await res.json().catch(() => null) : null;
          scope = resolveServerScope(res.status, body);
          nextMediaEnabled =
            scope.status === "ready" &&
            body !== null &&
            typeof body === "object" &&
            (body as { mediaEnabled?: unknown }).mediaEnabled === true;
        }
      } catch {
        scope = resolveServerScope(null, null);
      }
      if (!cancelled) {
        setServerScope(scope);
        setMediaEnabled(nextMediaEnabled);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [scopeAttempt]);

  const defaultOwner =
    serverScope.status === "ready" && serverScope.allowedOrgs.length === 1
      ? serverScope.allowedOrgs[0]
      : undefined;
  return (
    <ScopeContext.Provider
      value={{
        serverScope,
        defaultOwner,
        mediaEnabled,
        retryScope: () => setScopeAttempt((n) => n + 1),
      }}
    >
      {children}
    </ScopeContext.Provider>
  );
}
