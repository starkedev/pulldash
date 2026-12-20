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
} | null>(null);

export function useServerScope() {
  const value = useContext(ScopeContext);
  if (!value) throw new Error("Missing ServerScopeProvider");
  return value;
}

export function ServerScopeProvider({ children }: { children: ReactNode }) {
  // Runtime org scope from self-hosted server (/api/config)
  // Fails closed: searches stay paused until the scope is known.
  const [serverScope, setServerScope] = useState<ServerScope>({
    status: "loading",
  });
  const [scopeAttempt, setScopeAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setServerScope({ status: "loading" });
    (async () => {
      let scope: ServerScope;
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
        }
      } catch {
        scope = resolveServerScope(null, null);
      }
      if (!cancelled) setServerScope(scope);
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
        retryScope: () => setScopeAttempt((n) => n + 1),
      }}
    >
      {children}
    </ScopeContext.Provider>
  );
}
