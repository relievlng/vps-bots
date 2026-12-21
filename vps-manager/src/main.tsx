import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, Route, Routes, useLocation } from "react-router";
import "./index.css";
import { api, ApiError, takeReturnTo } from "./lib/api";
import { SessionProvider, type Me } from "./lib/session";
import { FeedbackProvider } from "./components/feedback";
import { Layout } from "./components/Layout";
import { Loading, ErrorBox, Empty } from "./components/ui";
import { Login } from "./pages/Login";
import { Overview } from "./pages/Overview";
import { BotDetail } from "./pages/BotDetail";
import { ActivityPage } from "./pages/Activity";
import { Team } from "./pages/Team";
import { SettingsPage } from "./pages/Settings";
import { DeployPage } from "./pages/Deploy";
import { ScreensPage } from "./pages/Screens";
import { SubscriptionsHub } from "./pages/subs/SubscriptionsHub";
import { SubscriptionDetail } from "./pages/subs/SubscriptionDetail";
import { CustomerDetail } from "./pages/subs/CustomerDetail";
import { Compass } from "lucide-react";

function Authed() {
  const [me, setMe] = useState<Me | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [denied, setDenied] = useState<string | null | false>(false);
  useEffect(() => {
    api<Me>("/me").then((m) => {
      // Logged out when a page was opened (a link from a Discord alert, a bookmark): the login came back to the front
      // page, so carry on to the page that was asked for. Once: the note is gone after it's read.
      const to = takeReturnTo();
      if (to && to !== location.pathname + location.search) location.replace(to);
      else setMe(m);
    }).catch((e) => {
      if (e instanceof ApiError && e.status === 403 && e.data?.denied) setDenied(e.data.id ?? null);
      else setError(e.message);
    });
  }, []);
  if (denied !== false) return <Login denied={denied} />;
  if (error) return <div className="route-in mx-auto max-w-lg px-6 pt-[22vh]"><ErrorBox error={error} onRetry={() => location.reload()} /></div>;
  if (!me) return <div className="grid min-h-screen place-items-center"><Loading label="Connecting" /></div>;
  return (
    <SessionProvider me={me}>
      <Routes>
        <Route element={<Layout />}>
          <Route index element={<Overview />} />
          <Route path="bots/:id" element={<BotDetail />} />
          <Route path="subscriptions" element={<SubscriptionsHub />} />
          <Route path="subscriptions/:id" element={<SubscriptionDetail />} />
          <Route path="customers/:id" element={<CustomerDetail />} />
          <Route path="activity" element={<ActivityPage />} />
          <Route path="team" element={<Team />} />
          <Route path="deploy" element={<DeployPage />} />
          <Route path="screens" element={<ScreensPage />} />
          <Route path="settings" element={<SettingsPage />} />
          <Route path="*" element={<Empty icon={Compass} title="Page not found">That page doesn't exist.</Empty>} />
        </Route>
      </Routes>
    </SessionProvider>
  );
}

function App() {
  const location = useLocation();
  if (location.pathname === "/login") return <Login />;
  return <Authed />;
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <BrowserRouter basename={import.meta.env.BASE_URL.replace(/\/$/, "")}>
      <FeedbackProvider>
        <App />
      </FeedbackProvider>
    </BrowserRouter>
  </StrictMode>,
);
