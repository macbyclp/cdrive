"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import type { MeUser } from "@/lib/types";
import { formatBytesStr } from "@/lib/format";
import ThemeToggle from "@/components/ThemeToggle";
import NotificationBell from "@/components/NotificationBell";
import Avatar from "@/components/Avatar";
import FeatureTourGate from "@/components/FeatureTourGate";
import ImpersonationBanner from "@/components/ImpersonationBanner";
import { withBasePath } from "@/lib/basePath";
import { unsubscribeBrowserPush } from "@/lib/push-client";
import { isGlassSkin } from "@/lib/skin";
import NavIcon from "@/components/NavIcons";
import { ClaudeLogo } from "@/components/ClaudePanel";

export default function TopBar({
  user,
  onSearch,
  onMenuClick,
  hideQuickNav,
  onClaude,
}: {
  user: MeUser;
  onSearch?: (q: string) => void;
  onMenuClick?: () => void;
  /** Verilirse "Cdrive" yazısının yanında yuvarlak Claude düğmesi çıkar; Claude yardımcı panelini açar. */
  onClaude?: () => void;
  // Satış/Muhasebe/Yönetim kısayolları burada tekrar gösterilmesin — sayfa zaten
  // AppShell'in kenar çubuğuyla açılıyorsa (bkz. src/components/AppShell.tsx) aynı
  // linkler orada var, üstte tekrarlamaya gerek yok.
  hideQuickNav?: boolean;
}) {
  const router = useRouter();
  const glass = isGlassSkin(user.uiSkin);
  const [q, setQ] = useState("");
  const usedPct = Math.min(
    100,
    Math.round((Number(user.usedBytes) / Math.max(Number(user.quotaBytes), 1)) * 100)
  );

  async function logout() {
    const endpoint = await unsubscribeBrowserPush();
    await fetch(withBasePath("/api/auth/logout"), {
      method: "POST",
      headers: endpoint ? { "Content-Type": "application/json" } : undefined,
      body: endpoint ? JSON.stringify({ endpoint }) : undefined,
    });
    router.push("/login");
    router.refresh();
  }

  return (
    <>
    <FeatureTourGate user={user} />
    <ImpersonationBanner user={user} />
    <header
      className={
        glass
          ? "lg-shell-bar flex items-center gap-2.5 py-2.5 sm:gap-4"
          : "sticky top-0 z-10 flex items-center gap-3 border-b px-4 py-3 sm:gap-4 sm:px-5"
      }
      style={glass ? undefined : { background: "var(--surface)", borderColor: "var(--border)" }}
    >
      {/* Liquid Glass'ta mobil gezinme alt sekme çubuğunda ("Menü"); ☰ yalnız eski görünümlerde. */}
      {onMenuClick && !glass && (
        <button onClick={onMenuClick} className="btn-ghost shrink-0 sm:hidden" aria-label="Menü">
          ☰
        </button>
      )}

      <a href={withBasePath("/drive")} className="flex shrink-0 items-center gap-2">
        <div
          className="flex h-8 w-8 items-center justify-center rounded-[0.65rem] text-sm font-bold"
          style={
            glass
              ? {
                  background: "linear-gradient(160deg, var(--accent-hover), var(--accent))",
                  color: "var(--accent-foreground)",
                  boxShadow: "var(--glass-edge), var(--shadow-sm)",
                }
              : { background: "linear-gradient(135deg, var(--accent), #a78bfa)", color: "#fff", boxShadow: "var(--shadow-sm)" }
          }
        >
          C
        </div>
        <span className="hidden text-base font-semibold sm:inline" style={{ color: "var(--text-primary)" }}>
          Cdrive
        </span>
      </a>

      {/* Claude yardımcısı: "Cdrive"ın hemen yanında yuvarlak cam düğme (arama kutusu onun sağına kayar). */}
      {onClaude && (
        <button
          type="button"
          onClick={onClaude}
          aria-label="Claude"
          title="Claude'a sor — dosyalarında ara, oku, düzenleme öner"
          className={
            glass
              ? "glass lg-nav-link flex h-10 w-10 shrink-0 items-center justify-center !rounded-full !p-0"
              : "btn-secondary flex h-10 w-10 shrink-0 items-center justify-center !rounded-full !p-0"
          }
        >
          <ClaudeLogo size={22} />
        </button>
      )}

      {onSearch && (
        <form
          className="ml-1 max-w-lg flex-1 sm:ml-3"
          onSubmit={(e) => {
            e.preventDefault();
            onSearch(q);
          }}
        >
          <input
            id="cdrive-search-input"
            className={glass ? "input !rounded-full !pl-4" : "input"}
            placeholder="Dosya ara… (/ )"
            value={q}
            onChange={(e) => setQ(e.target.value)}
          />
        </form>
      )}

      <div className="ml-auto flex items-center gap-2 sm:gap-4">
        <div className="hidden w-40 md:block">
          <div className="mb-1 flex justify-between text-[11px]" style={{ color: "var(--text-secondary)" }}>
            <span>{formatBytesStr(user.usedBytes)}</span>
            <span>/ {formatBytesStr(user.quotaBytes)}</span>
          </div>
          <div className="h-1.5 w-full rounded-full" style={{ background: "var(--surface-muted)" }}>
            <div
              className="h-1.5 rounded-full transition-all"
              style={{ width: `${usedPct}%`, background: usedPct > 90 ? "var(--danger)" : "var(--accent)" }}
            />
          </div>
        </div>

        {!hideQuickNav && (user.role === "ADMIN" || user.canCreateOrders) && (
          <a href={withBasePath("/orders")} className="btn-secondary hidden text-sm sm:inline-block">
            Satış
          </a>
        )}

        {!hideQuickNav && (user.role === "ADMIN" || user.canManageOrders) && (
          <a href={withBasePath("/accounting")} className="btn-secondary hidden text-sm sm:inline-block">
            Muhasebe
          </a>
        )}

        {!hideQuickNav && (user.role === "ADMIN" || user.role === "MANAGER") && (
          <a href={withBasePath("/admin")} className="btn-secondary hidden text-sm sm:inline-block">
            Yönetim
          </a>
        )}

        <NotificationBell canManageOrders={user.role === "ADMIN" || user.canManageOrders} />
        <ThemeToggle />

        <a href={withBasePath("/account")} className="hidden items-center gap-2 sm:flex" title="Hesap ayarları">
          <Avatar name={user.name} email={user.email} avatarKey={user.avatarKey} avatarParts={user.avatarParts} size={32} />
          <div className="hidden text-sm md:block">
            <div className="font-medium leading-tight" style={{ color: "var(--text-primary)" }}>
              {user.name}
            </div>
            <div className="text-xs leading-tight" style={{ color: "var(--text-secondary)" }}>
              {user.role}
            </div>
          </div>
        </a>
        <button onClick={logout} className={glass ? "btn-ghost hidden sm:inline-flex" : "btn-ghost"} title="Çıkış">
          {glass ? <NavIcon name="logout" size={18} /> : "Çıkış"}
          {glass && <span className="sr-only">Çıkış</span>}
        </button>
      </div>
    </header>
    </>
  );
}
