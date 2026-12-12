import { useSearchParams } from "react-router";
import { CreditCard, Database, KeyRound, LayoutDashboard, Package, Plug, Receipt, Users } from "lucide-react";
import { useOverview } from "../../lib/session";
import { PageHeader, TabPanel, Tabs } from "../../components/ui";
import { OverviewTab } from "./OverviewTab";
import { SubsTab } from "./SubsTab";
import { CustomersTab } from "./CustomersTab";
import { ProductsTab } from "./ProductsTab";
import { KeysTab } from "./KeysTab";
import { PaymentsTab } from "./PaymentsTab";
import { ApiKeysTab } from "./ApiKeysTab";
import { NovelSubs } from "./NovelSubs";

const BASE_TABS = [
  { id: "overview", label: "Overview", icon: LayoutDashboard },
  { id: "subscriptions", label: "Subscriptions", icon: CreditCard },
  { id: "customers", label: "Customers", icon: Users },
  { id: "products", label: "Products & plans", icon: Package },
  { id: "keys", label: "License keys", icon: KeyRound },
  { id: "payments", label: "Payments", icon: Receipt },
  { id: "api", label: "API keys", icon: Plug },
];

export function SubscriptionsHub() {
  const [params, setParams] = useSearchParams();
  const bots = useOverview().data?.bots || [];
  // Bots with their own subscription system (Novel) get a live tab each
  const liveTabs = bots.filter((b) => b.subscriptions === "novel").map((b) => ({ id: `bot:${b.id}`, label: `${b.name.split(" ")[0]} (live)`, icon: Database }));
  const tabs = [...BASE_TABS, ...liveTabs];
  const requested = params.get("tab") || "overview";
  const tab = tabs.some((t) => t.id === requested) || requested.startsWith("bot:") ? requested : "overview";
  const go = (id: string) => setParams(id === "overview" ? {} : { tab: id }, { replace: true });

  return (
    <div>
      <PageHeader title="Subscriptions" subtitle="Plans, customers, license keys and payments for every bot you sell." />
      <Tabs className="mb-6" tabs={tabs} value={tab} onChange={go} />
      <TabPanel value={tab} order={tabs.map((t) => t.id)}>
        {tab === "overview" && <OverviewTab onGoto={go} />}
        {tab === "subscriptions" && <SubsTab />}
        {tab === "customers" && <CustomersTab />}
        {tab === "products" && <ProductsTab />}
        {tab === "keys" && <KeysTab />}
        {tab === "payments" && <PaymentsTab />}
        {tab === "api" && <ApiKeysTab />}
        {tab.startsWith("bot:") && <NovelSubs key={tab} botId={tab.slice(4)} />}
      </TabPanel>
    </div>
  );
}
