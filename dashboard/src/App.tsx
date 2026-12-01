import React, { useEffect, useState } from "react";
import { Moon, Sun } from "lucide-react";
import { GatewayOverview } from "./components/GatewayOverview.js";
import { ClusterOverview } from "./components/ClusterOverview.js";
import { AuditLog } from "./components/AuditLog.js";
import { AccountsPage } from "./components/AccountsPage.js";
import { IncidentsPage } from "./components/IncidentsPage.js";
import { TerminalModal } from "./components/TerminalModal.js";
import { useSession } from "./hooks/useSession.js";
import { ConsoleLayout, ConsoleTab } from "./layouts/ConsoleLayout.js";
import { LoginPage } from "./pages/LoginPage.js";
import { NodeItem } from "./types/index.js";
import { canUserOpenNodeSsh } from "./utils/fleet.js";

export const App: React.FC = () => {
  const session = useSession();
  const [selectedTerminalNode, setSelectedTerminalNode] =
    useState<NodeItem | null>(null);
  const [isDarkMode, setIsDarkMode] = useState(() => {
    try { return localStorage.getItem("zt_theme") !== "light"; }
    catch { return true; }
  });
  const [activeTab, setActiveTab] = useState<ConsoleTab>("dashboard");
  const [auditContext, setAuditContext] = useState({ action: "", q: "", revision: 0 });
  const [fleetContext, setFleetContext] = useState<{ id: string; name: string | null } | null>(null);

  const openAudit = (action = "", q = "") => {
    setAuditContext(previous => ({ action, q, revision: previous.revision + 1 }));
    setActiveTab("audit");
  };
  const openFleet = (id?: string, name: string | null = null) => {
    setFleetContext(id ? { id, name } : null);
    setActiveTab("fleet");
  };
  const selectTab = (tab: ConsoleTab) => {
    if (tab === "audit") openAudit();
    else if (tab === "fleet") openFleet();
    else setActiveTab(tab);
  };

  useEffect(() => {
    try { localStorage.setItem("zt_theme", isDarkMode ? "dark" : "light"); }
    catch { /* Theme remains usable when browser storage is unavailable. */ }
  }, [isDarkMode]);

  useEffect(() => {
    if (!session.currentUser || (selectedTerminalNode && !canUserOpenNodeSsh(selectedTerminalNode, session.currentUser))) {
      setSelectedTerminalNode(null);
    }
  }, [session.currentUser, selectedTerminalNode]);

  const openTerminal = (node: NodeItem) => {
    if (!canUserOpenNodeSsh(node, session.currentUser)) {
      return;
    }
    setSelectedTerminalNode(node);
  };

  const handleLogin = async (password: string) => {
    const loggedIn = await session.login(password);
    if (loggedIn) setActiveTab("dashboard");
    return loggedIn;
  };

  const themeButton = (
    <button
      className="icon-button"
      onClick={() => setIsDarkMode(!isDarkMode)}
      title={
        isDarkMode ? "Chuyển sang giao diện sáng" : "Chuyển sang giao diện tối"
      }
    >
      {isDarkMode ? <Sun size={18} /> : <Moon size={18} />}
    </button>
  );

  if (!session.currentUser) {
    return (
      <LoginPage
        isDarkMode={isDarkMode}
        themeButton={themeButton}
        username={session.username}
        onUsernameChange={session.setUsername}
        loginError={session.loginError}
        logoutWarning={session.logoutWarning}
        isSubmitting={session.isSubmitting}
        onLogin={handleLogin}
      />
    );
  }

  return (
    <ConsoleLayout
      currentUser={session.currentUser}
      activeTab={activeTab}
      onSelectTab={selectTab}
      onLogout={session.logout}
      isDarkMode={isDarkMode}
      themeButton={themeButton}
      terminal={
        selectedTerminalNode && (
          <TerminalModal
            node={selectedTerminalNode}
            isOpen
            onClose={() => setSelectedTerminalNode(null)}
          />
        )
      }
    >
      {activeTab === "accounts" ? <AccountsPage currentUser={session.currentUser} />
      : activeTab === "incidents" ? <IncidentsPage onOpenNode={openFleet} onOpenAudit={name => openAudit('', name)} />
      : activeTab === "audit" ? (
        <AuditLog
          key={auditContext.revision}
          initialFilters={auditContext}
          onOpenNode={(id, name) => openFleet(id, name)}
        />
      ) : activeTab === "dashboard" ? (
        <GatewayOverview
          currentUser={session.currentUser}
          onNavigateFleet={() => openFleet()}
          onNavigateAudit={action => openAudit(action)}
        />
      ) : (
        <ClusterOverview
          key={fleetContext?.id ?? "fleet"}
          currentUser={session.currentUser}
          onOpenTerminal={openTerminal}
          focusSection="fleet"
          onNavigateFleet={() => setActiveTab("fleet")}
          initialNode={fleetContext}
          onNavigateAudit={node => openAudit("", node.name)}
        />
      )}
    </ConsoleLayout>
  );
};
