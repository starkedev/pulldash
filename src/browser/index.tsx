import { SHORT_REVIEW_ROUTE, FULL_REVIEW_ROUTE } from "./lib/review-path";
import { ServerScopeProvider } from "./contexts/server-scope";
import { createRoot } from "react-dom/client";
import { BrowserRouter, Routes, Route } from "react-router-dom";
import { AuthProvider } from "./contexts/auth";
import { GitHubProvider } from "./contexts/github";
import { TelemetryProvider } from "./contexts/telemetry";
import { TabProvider } from "./contexts/tabs";
import { CommandPaletteProvider } from "./components/command-palette";
import { AppShell } from "./components/app-shell";
import { WelcomeDialog } from "./components/welcome-dialog";
import "./index.css";

createRoot(document.getElementById("app")!).render(
  <AuthProvider>
    <GitHubProvider>
      <TelemetryProvider>
        <BrowserRouter>
          <ServerScopeProvider>
            <TabProvider>
              <CommandPaletteProvider>
                <Routes>
                  {/* Home */}
                  <Route path="/" element={<AppShell />} />
                  <Route path={SHORT_REVIEW_ROUTE} element={<AppShell />} />
                  <Route path={FULL_REVIEW_ROUTE} element={<AppShell />} />
                </Routes>
                {/* Auth dialog - shown when not authenticated */}
                <WelcomeDialog />
              </CommandPaletteProvider>
            </TabProvider>
          </ServerScopeProvider>
        </BrowserRouter>
      </TelemetryProvider>
    </GitHubProvider>
  </AuthProvider>
);
