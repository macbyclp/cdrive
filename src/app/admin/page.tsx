"use client";

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import UpdatePanel from "@/components/UpdatePanel";
import AppShell from "@/components/AppShell";
import Avatar from "@/components/Avatar";
import { useToast } from "@/components/ToastProvider";
import { useMe } from "@/lib/useMe";
import { formatBytesStr, formatDate } from "@/lib/format";
import { withBasePath } from "@/lib/basePath";

type AdminUser = {
  id: string;
  name: string;
  email: string;
  role: "ADMIN" | "MANAGER" | "MEMBER";
  active: boolean;
  usedBytes: string;
  quotaBytes: string;
  department: { id: string; name: string } | null;
  createdAt: string;
  canCreateOrders: boolean;
  canManageOrders: boolean;
  canManageProduction: boolean;
  avatarKey: string | null;
  avatarParts: string | null;
  mustChangePassword: boolean;
};

type Department = { id: string; name: string; quotaBytes: string; _count: { users: number } };

type AuditLog = {
  id: string;
  action: string;
  detail: string | null;
  targetType: string | null;
  targetId: string | null;
  createdAt: string;
  user: { name: string; email: string } | null;
};

type Tab = "users" | "departments" | "analytics" | "settings" | "audit" | "groups" | "templates" | "update";

type GroupUser = { id: string; name: string; email: string };
type Group = { id: string; name: string; members: GroupUser[] };
type TemplateMember = { user: GroupUser | null; group: { id: string; name: string } | null };
type Template = { id: string; name: string; permission: "VIEW" | "EDIT"; members: TemplateMember[] };

export default function AdminPage() {
  const t = useTranslations("admin");
  const { user, refresh: refreshMe } = useMe();
  const [tab, setTab] = useState<Tab>("users");
  const [users, setUsers] = useState<AdminUser[]>([]);
  const [departments, setDepartments] = useState<Department[]>([]);
  const [logs, setLogs] = useState<AuditLog[]>([]);
  const [groups, setGroups] = useState<Group[]>([]);
  const [templates, setTemplates] = useState<Template[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  async function loadAll() {
    setError(null);
    try {
      const [u, d] = await Promise.all([
        fetch(withBasePath("/api/admin/users")).then((r) => (r.ok ? r.json() : Promise.reject(r))),
        fetch(withBasePath("/api/admin/departments")).then((r) => (r.ok ? r.json() : Promise.reject(r))),
      ]);
      setUsers(u);
      setDepartments(d);
      const l = await fetch(withBasePath("/api/admin/audit")).then((r) => (r.ok ? r.json() : []));
      setLogs(l);
      const g = await fetch(withBasePath("/api/admin/groups")).then((r) => (r.ok ? r.json() : []));
      setGroups(g);
      const t = await fetch(withBasePath("/api/admin/permission-templates")).then((r) => (r.ok ? r.json() : []));
      setTemplates(t);
    } catch {
      setError(t("loadError"));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    refreshMe();
    // eslint-disable-next-line react-hooks/set-state-in-effect -- ilk yüklemede admin verilerini sunucudan çek
    loadAll();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!user) return null;

  return (
    <AppShell user={user} active="admin">
      <div className="mx-auto max-w-5xl">
        <h1 className="mb-1 text-xl font-semibold" style={{ color: "var(--text-primary)" }}>
          {t("title")}
        </h1>
        <p className="mb-6 text-sm" style={{ color: "var(--text-secondary)" }}>
          {t("subtitle")}
        </p>

        <div className="mb-6 flex flex-wrap gap-1 border-b" style={{ borderColor: "var(--border)" }}>
          {(["users", "departments", "groups", "templates", "analytics", "settings", "update", "audit"] as Tab[]).map((tabKey) => (
            <button
              key={tabKey}
              onClick={() => setTab(tabKey)}
              className="border-b-2 px-4 py-2 text-sm font-medium"
              style={{
                borderColor: tab === tabKey ? "var(--accent)" : "transparent",
                color: tab === tabKey ? "var(--text-primary)" : "var(--text-secondary)",
              }}
            >
              {t(`tabs.${tabKey}`)}
            </button>
          ))}
        </div>

        {error && <p className="text-sm text-red-600 dark:text-red-400">{error}</p>}
        {loading && !error && (
          <div className="card overflow-hidden">
            {[0, 1, 2].map((i) => (
              <div key={i} className="flex items-center gap-3 border-b px-4 py-3 last:border-0" style={{ borderColor: "var(--border)" }}>
                <div className="skeleton h-8 w-8 rounded-full" />
                <div className="skeleton h-4 w-40" />
              </div>
            ))}
          </div>
        )}

        {!loading && !error && tab === "users" && (
          <UsersTab users={users} departments={departments} reload={loadAll} currentUserId={user.id} currentUserRole={user.role} />
        )}
        {!loading && !error && tab === "departments" && <DepartmentsTab departments={departments} reload={loadAll} />}
        {!loading && !error && tab === "groups" && <GroupsTab groups={groups} reload={loadAll} />}
        {!loading && !error && tab === "templates" && (
          <TemplatesTab templates={templates} groups={groups} reload={loadAll} />
        )}
        {!loading && !error && tab === "analytics" && <AnalyticsTab users={users} departments={departments} />}
        {!loading && !error && tab === "settings" && <SettingsTab />}
        {!loading && !error && tab === "audit" && <AuditTab logs={logs} />}
        {!loading && !error && tab === "update" && <UpdatePanel />}
      </div>
    </AppShell>
  );
}

function UsersTab({
  users,
  departments,
  reload,
  currentUserId,
  currentUserRole,
}: {
  users: AdminUser[];
  departments: Department[];
  reload: () => void;
  currentUserId: string;
  currentUserRole: "ADMIN" | "MANAGER" | "MEMBER";
}) {
  const t = useTranslations("admin");
  const toast = useToast();
  const [impersonating, setImpersonating] = useState<string | null>(null);
  const [showNew, setShowNew] = useState(false);
  const [form, setForm] = useState({ name: "", email: "", password: "", role: "MEMBER", departmentId: "" });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [quotaDrafts, setQuotaDrafts] = useState<Record<string, string>>({});
  const [passwordDrafts, setPasswordDrafts] = useState<Record<string, string>>({});
  const [expanded, setExpanded] = useState<Set<string>>(new Set());

  function toggleExpanded(id: string) {
    setExpanded((s) => {
      const next = new Set(s);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function createUser(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const res = await fetch(withBasePath("/api/admin/users"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...form, departmentId: form.departmentId || null }),
    });
    setBusy(false);
    if (!res.ok) {
      const d = await res.json().catch(() => ({}));
      setError(d.error ?? t("users.createFailed"));
      return;
    }
    toast(t("users.addedToast", { name: form.name }), "success");
    setForm({ name: "", email: "", password: "", role: "MEMBER", departmentId: "" });
    setShowNew(false);
    reload();
  }

  async function update(id: string, data: Record<string, unknown>, message?: string) {
    const res = await fetch(withBasePath(`/api/admin/users/${id}`), {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(data),
    });
    if (!res.ok) {
      const d = await res.json().catch(() => ({}));
      toast(d.error ?? t("users.updateFailed"), "error");
      return;
    }
    if (message) toast(message, "success");
    reload();
  }

  function quotaGb(quotaBytes: string) {
    return (Number(quotaBytes) / 1024 ** 3).toFixed(1);
  }

  function resetPassword(userId: string) {
    const pw = passwordDrafts[userId] ?? "";
    if (pw.length < 8) {
      toast(t("users.passwordTooShort"), "error");
      return;
    }
    // mustChangePassword: true — kullanıcı bir sonraki girişte kendi yeni şifresini
    // belirlemeye zorlanır (admin-oluşturdu hesap akışıyla aynı /onboarding kapısı);
    // admin'in belirlediği bu şifre yalnızca geçicidir, admin gerçek şifreyi bilmemeli.
    update(
      userId,
      { password: pw, mustChangePassword: true },
      t("users.passwordResetToast")
    );
    setPasswordDrafts((d) => {
      const next = { ...d };
      delete next[userId];
      return next;
    });
  }

  /** Şifreye hiç dokunmadan hedef kullanıcı olarak girer — bkz. src/lib/auth.ts startImpersonation. Tam sayfa yenileme şart: yeni oturum çerezi yazılıyor, client-side router yeterli olmaz. */
  async function impersonate(userId: string) {
    setImpersonating(userId);
    const res = await fetch(withBasePath(`/api/admin/users/${userId}/impersonate`), { method: "POST" });
    if (!res.ok) {
      const d = await res.json().catch(() => ({}));
      toast(d.error ?? t("users.impersonateFailed"), "error");
      setImpersonating(null);
      return;
    }
    window.location.href = withBasePath("/panel");
  }

  function saveQuota(userId: string) {
    const raw = quotaDrafts[userId];
    if (raw === undefined) return;
    const gb = Number(raw);
    if (!Number.isFinite(gb) || gb <= 0) {
      toast(t("users.quotaInvalid"), "error");
      return;
    }
    const bytes = Math.round(gb * 1024 ** 3);
    update(userId, { quotaBytes: bytes }, t("users.quotaUpdatedToast"));
    setQuotaDrafts((d) => {
      const next = { ...d };
      delete next[userId];
      return next;
    });
  }

  return (
    <div>
      <div className="mb-4 flex justify-end">
        <button className="btn-primary" onClick={() => setShowNew((s) => !s)}>
          {showNew ? t("users.cancel") : t("users.newUser")}
        </button>
      </div>

      {showNew && (
        <form onSubmit={createUser} className="card mb-6 grid grid-cols-1 gap-3 p-4 sm:grid-cols-2">
          <input required placeholder={t("users.form.namePlaceholder")} className="input" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
          <input required type="email" placeholder={t("users.form.emailPlaceholder")} className="input" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} />
          <input required minLength={8} type="password" placeholder={t("users.form.passwordPlaceholder")} className="input" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} />
          <select className="input" value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value })}>
            <option value="MEMBER">{t("users.form.roleMember")}</option>
            <option value="MANAGER">{t("users.form.roleManagerDept")}</option>
            <option value="ADMIN">{t("users.form.roleAdmin")}</option>
          </select>
          <select className="input sm:col-span-2" value={form.departmentId} onChange={(e) => setForm({ ...form, departmentId: e.target.value })}>
            <option value="">{t("users.form.noDepartment")}</option>
            {departments.map((d) => (
              <option key={d.id} value={d.id}>
                {d.name}
              </option>
            ))}
          </select>
          {error && <p className="text-sm text-red-600 dark:text-red-400 sm:col-span-2">{error}</p>}
          <button disabled={busy} className="btn-primary sm:col-span-2">
            {t("users.form.submit")}
          </button>
        </form>
      )}

      <div className="card overflow-hidden">
        {users.map((u) => {
          const usedPct = Math.min(100, Math.round((Number(u.usedBytes) / Math.max(Number(u.quotaBytes), 1)) * 100));
          const isOpen = expanded.has(u.id);
          return (
            <div key={u.id} className="border-b last:border-0" style={{ borderColor: "var(--border)" }}>
              <button
                type="button"
                onClick={() => toggleExpanded(u.id)}
                className="flex w-full items-center gap-3 px-4 py-3 text-left hover:opacity-90"
              >
                <Avatar name={u.name} email={u.email} avatarKey={u.avatarKey} avatarParts={u.avatarParts} size={32} />
                <div className="min-w-[10rem] flex-1">
                  <div className="text-sm font-medium" style={{ color: "var(--text-primary)" }}>
                    {u.name}
                    {!u.active && (
                      <span className="ml-2 text-xs font-normal" style={{ color: "var(--danger)" }}>
                        {t("users.inactiveLabel")}
                      </span>
                    )}
                    {u.mustChangePassword && (
                      <span className="ml-2 text-xs font-normal" style={{ color: "var(--warning, #b45309)" }}>
                        {t("users.pendingFirstLoginLabel")}
                      </span>
                    )}
                  </div>
                  <div className="text-xs" style={{ color: "var(--text-secondary)" }}>
                    {u.email}
                  </div>
                </div>
                <span
                  className="shrink-0 text-sm transition-transform"
                  style={{ color: "var(--text-tertiary)", transform: isOpen ? "rotate(180deg)" : "none" }}
                  aria-label={isOpen ? t("users.collapseLabel") : t("users.expandLabel")}
                >
                  ▾
                </span>
              </button>

              {isOpen && (
                <div className="px-4 pb-4">
                  <div className="mb-3 flex justify-end">
                    <button
                      disabled={u.id === currentUserId}
                      className={`btn-ghost text-xs ${u.active ? "text-red-600 dark:text-red-400" : "text-emerald-600 dark:text-emerald-400"}`}
                      onClick={() => update(u.id, { active: !u.active }, u.active ? t("users.deactivatedToast") : t("users.activatedToast"))}
                    >
                      {u.active ? t("users.deactivate") : t("users.activate")}
                    </button>
                  </div>

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
                <label className="block">
                  <span className="mb-1 block text-xs font-medium" style={{ color: "var(--text-secondary)" }}>
                    {t("users.roleLabel")}
                  </span>
                  <select
                    className="input w-full"
                    value={u.role}
                    disabled={u.id === currentUserId}
                    onChange={(e) => update(u.id, { role: e.target.value }, t("users.roleUpdatedToast"))}
                  >
                    <option value="MEMBER">{t("users.form.roleMember")}</option>
                    <option value="MANAGER">{t("users.roleManager")}</option>
                    <option value="ADMIN">{t("users.form.roleAdmin")}</option>
                  </select>
                </label>

                <label className="block">
                  <span className="mb-1 block text-xs font-medium" style={{ color: "var(--text-secondary)" }}>
                    {t("users.departmentLabel")}
                  </span>
                  <select
                    className="input w-full"
                    value={u.department?.id ?? ""}
                    onChange={(e) => update(u.id, { departmentId: e.target.value || null }, t("users.departmentUpdatedToast"))}
                  >
                    <option value="">{t("users.form.noDepartment")}</option>
                    {departments.map((d) => (
                      <option key={d.id} value={d.id}>
                        {d.name}
                      </option>
                    ))}
                  </select>
                </label>

                <div className="block">
                  <span className="mb-1 block text-xs font-medium" style={{ color: "var(--text-secondary)" }}>
                    {t("users.orderPermissionLabel")}
                  </span>
                  <div className="flex flex-col gap-1 pt-1.5 text-xs" style={{ color: "var(--text-primary)" }}>
                    <label className="flex items-center gap-1.5">
                      <input
                        type="checkbox"
                        className="h-3.5 w-3.5"
                        checked={u.canCreateOrders}
                        onChange={(e) => update(u.id, { canCreateOrders: e.target.checked }, t("users.canCreateOrdersUpdatedToast"))}
                      />
                      {t("users.canCreateOrdersLabel")}
                    </label>
                    <label className="flex items-center gap-1.5">
                      <input
                        type="checkbox"
                        className="h-3.5 w-3.5"
                        checked={u.canManageOrders}
                        onChange={(e) => update(u.id, { canManageOrders: e.target.checked }, t("users.canManageOrdersUpdatedToast"))}
                      />
                      {t("users.canManageOrdersLabel")}
                    </label>
                    <label className="flex items-center gap-1.5">
                      <input
                        type="checkbox"
                        className="h-3.5 w-3.5"
                        checked={u.canManageProduction}
                        onChange={(e) => update(u.id, { canManageProduction: e.target.checked }, t("users.canManageProductionUpdatedToast"))}
                      />
                      {t("users.canManageProductionLabel")}
                    </label>
                  </div>
                </div>

                <div className="block">
                  <span className="mb-1 block text-xs font-medium" style={{ color: "var(--text-secondary)" }}>
                    {t("users.quotaLabel")}
                  </span>
                  <div className="mb-1 flex justify-between text-[11px]" style={{ color: "var(--text-secondary)" }}>
                    <span>{formatBytesStr(u.usedBytes)}</span>
                    <span>/ {formatBytesStr(u.quotaBytes)}</span>
                  </div>
                  <div className="mb-1.5 h-1.5 w-full rounded-full" style={{ background: "var(--surface-muted)" }}>
                    <div
                      className="h-1.5 rounded-full transition-all"
                      style={{ width: `${usedPct}%`, background: usedPct > 90 ? "var(--danger)" : "var(--accent)" }}
                    />
                  </div>
                  <div className="flex items-center gap-1">
                    <input
                      type="number"
                      min={0.1}
                      step={0.5}
                      placeholder={quotaGb(u.quotaBytes)}
                      className="input min-w-0 flex-1 px-2 py-1 text-xs"
                      value={quotaDrafts[u.id] ?? ""}
                      onChange={(e) => setQuotaDrafts((d) => ({ ...d, [u.id]: e.target.value }))}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") saveQuota(u.id);
                      }}
                    />
                    <span className="text-xs" style={{ color: "var(--text-tertiary)" }}>
                      {t("users.gbSuffix")}
                    </span>
                    <button className="btn-ghost shrink-0 text-xs" onClick={() => saveQuota(u.id)}>
                      {t("users.save")}
                    </button>
                  </div>
                </div>
              </div>

              <div className="mt-4">
                <span className="mb-1 block text-xs font-medium" style={{ color: "var(--text-secondary)" }}>
                  {t("users.resetPasswordLabel")}
                </span>
                <p className="mb-1.5 text-[11px]" style={{ color: "var(--text-tertiary)" }}>
                  {t("users.resetPasswordHint")}
                </p>
                <div className="flex items-center gap-1">
                  <input
                    type="password"
                    minLength={8}
                    placeholder={t("users.newPasswordPlaceholder")}
                    className="input min-w-0 flex-1 px-2 py-1 text-xs"
                    value={passwordDrafts[u.id] ?? ""}
                    onChange={(e) => setPasswordDrafts((d) => ({ ...d, [u.id]: e.target.value }))}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") resetPassword(u.id);
                    }}
                  />
                  <button className="btn-ghost shrink-0 text-xs" onClick={() => resetPassword(u.id)}>
                    {t("users.resetButton")}
                  </button>
                </div>
              </div>

              {currentUserRole === "ADMIN" && u.role !== "ADMIN" && u.id !== currentUserId && (
                <div className="mt-4">
                  <span className="mb-1 block text-xs font-medium" style={{ color: "var(--text-secondary)" }}>
                    {t("users.impersonateLabel")}
                  </span>
                  <p className="mb-1.5 text-[11px]" style={{ color: "var(--text-tertiary)" }}>
                    {t("users.impersonateHint")}
                    {u.mustChangePassword && t("users.impersonateDisabledHint")}
                  </p>
                  <button
                    disabled={impersonating === u.id || u.mustChangePassword}
                    className="btn-ghost text-xs"
                    onClick={() => impersonate(u.id)}
                  >
                    {impersonating === u.id ? t("users.impersonateInProgress") : t("users.impersonateButton")}
                  </button>
                </div>
              )}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function DepartmentsTab({ departments, reload }: { departments: Department[]; reload: () => void }) {
  const t = useTranslations("admin");
  const toast = useToast();
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [quotaDrafts, setQuotaDrafts] = useState<Record<string, string>>({});

  async function create(e: React.FormEvent) {
    e.preventDefault();
    if (!name.trim()) return;
    setBusy(true);
    const res = await fetch(withBasePath("/api/admin/departments"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
    });
    setBusy(false);
    if (!res.ok) {
      const d = await res.json().catch(() => ({}));
      toast(d.error ?? t("departments.createFailed"), "error");
      return;
    }
    toast(t("departments.addedToast", { name }), "success");
    setName("");
    reload();
  }

  return (
    <div>
      <form onSubmit={create} className="mb-6 flex gap-2">
        <input className="input" placeholder={t("departments.namePlaceholder")} value={name} onChange={(e) => setName(e.target.value)} />
        <button disabled={busy} className="btn-primary shrink-0">
          {t("departments.add")}
        </button>
      </form>
      <div className="card overflow-hidden">
        {departments.map((d) => (
          <div key={d.id} className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-3 last:border-0" style={{ borderColor: "var(--border)" }}>
            <div>
              <span className="text-sm font-medium" style={{ color: "var(--text-primary)" }}>
                {d.name}
              </span>
              <span className="ml-2 text-xs" style={{ color: "var(--text-tertiary)" }}>
                {t("departments.usersCount", { count: d._count.users })}
              </span>
            </div>
            <div className="flex items-center gap-1">
              <span className="text-xs" style={{ color: "var(--text-secondary)" }}>
                {t("departments.quotaPrefix")} {formatBytesStr(d.quotaBytes)}
              </span>
              <input
                type="number"
                min={0.1}
                step={0.5}
                placeholder={(Number(d.quotaBytes) / 1024 ** 3).toFixed(1)}
                className="input w-20 px-2 py-1 text-xs"
                value={quotaDrafts[d.id] ?? ""}
                onChange={(e) => setQuotaDrafts((q) => ({ ...q, [d.id]: e.target.value }))}
              />
              <span className="text-xs" style={{ color: "var(--text-tertiary)" }}>
                {t("departments.gbSuffix")}
              </span>
              <button
                className="btn-ghost text-xs"
                onClick={async () => {
                  const gb = Number(quotaDrafts[d.id]);
                  if (!Number.isFinite(gb) || gb <= 0) {
                    toast(t("departments.quotaInvalid"), "error");
                    return;
                  }
                  const res = await fetch(withBasePath(`/api/admin/departments/${d.id}`), {
                    method: "PATCH",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ quotaBytes: Math.round(gb * 1024 ** 3) }),
                  });
                  if (!res.ok) {
                    const err = await res.json().catch(() => ({}));
                    toast(err.error ?? t("departments.quotaUpdateFailed"), "error");
                    return;
                  }
                  toast(t("departments.quotaUpdatedToast"), "success");
                  setQuotaDrafts((q) => {
                    const next = { ...q };
                    delete next[d.id];
                    return next;
                  });
                  reload();
                }}
              >
                {t("departments.save")}
              </button>
            </div>
          </div>
        ))}
        {departments.length === 0 && (
          <p className="p-4 text-sm" style={{ color: "var(--text-tertiary)" }}>
            {t("departments.empty")}
          </p>
        )}
      </div>
    </div>
  );
}

function GroupsTab({ groups, reload }: { groups: Group[]; reload: () => void }) {
  const t = useTranslations("admin");
  const toast = useToast();
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [emailDrafts, setEmailDrafts] = useState<Record<string, string>>({});

  async function create(e: React.FormEvent) {
    e.preventDefault();
    if (!name.trim()) return;
    setBusy(true);
    const res = await fetch(withBasePath("/api/admin/groups"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
    });
    setBusy(false);
    if (!res.ok) {
      const d = await res.json().catch(() => ({}));
      toast(d.error ?? t("groups.createFailed"), "error");
      return;
    }
    toast(t("groups.addedToast", { name }), "success");
    setName("");
    reload();
  }

  async function remove(id: string, groupName: string) {
    await fetch(withBasePath(`/api/admin/groups/${id}`), { method: "DELETE" });
    toast(t("groups.deletedToast", { name: groupName }));
    reload();
  }

  async function addMember(groupId: string) {
    const email = (emailDrafts[groupId] ?? "").trim();
    if (!email) return;
    const res = await fetch(withBasePath(`/api/admin/groups/${groupId}/members`), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ userEmail: email }),
    });
    if (!res.ok) {
      const d = await res.json().catch(() => ({}));
      toast(d.error ?? t("groups.addMemberFailed"), "error");
      return;
    }
    setEmailDrafts((d) => ({ ...d, [groupId]: "" }));
    reload();
  }

  async function removeMember(groupId: string, userId: string) {
    await fetch(withBasePath(`/api/admin/groups/${groupId}/members/${userId}`), { method: "DELETE" });
    reload();
  }

  return (
    <div>
      <form onSubmit={create} className="mb-6 flex gap-2">
        <input className="input" placeholder={t("groups.namePlaceholder")} value={name} onChange={(e) => setName(e.target.value)} />
        <button disabled={busy} className="btn-primary shrink-0">
          {t("groups.add")}
        </button>
      </form>
      <div className="space-y-3">
        {groups.map((g) => (
          <div key={g.id} className="card p-4">
            <div className="mb-3 flex items-center justify-between">
              <h3 className="text-sm font-semibold" style={{ color: "var(--text-primary)" }}>
                {g.name}
              </h3>
              <button className="btn-ghost text-xs text-red-600 dark:text-red-400" onClick={() => remove(g.id, g.name)}>
                {t("groups.deleteGroup")}
              </button>
            </div>
            <div className="mb-2 flex flex-wrap gap-1.5">
              {g.members.map((m) => (
                <span key={m.id} className="badge flex items-center gap-1">
                  {m.name}
                  <button className="text-red-600 dark:text-red-400" onClick={() => removeMember(g.id, m.id)}>
                    ×
                  </button>
                </span>
              ))}
              {g.members.length === 0 && (
                <span className="text-xs" style={{ color: "var(--text-tertiary)" }}>
                  {t("groups.noMembers")}
                </span>
              )}
            </div>
            <div className="flex gap-2">
              <input
                type="email"
                placeholder={t("groups.emailPlaceholder")}
                className="input px-2 py-1 text-xs"
                value={emailDrafts[g.id] ?? ""}
                onChange={(e) => setEmailDrafts((d) => ({ ...d, [g.id]: e.target.value }))}
                onKeyDown={(e) => {
                  if (e.key === "Enter") addMember(g.id);
                }}
              />
              <button className="btn-ghost text-xs" onClick={() => addMember(g.id)}>
                {t("groups.addMember")}
              </button>
            </div>
          </div>
        ))}
        {groups.length === 0 && (
          <p className="text-sm" style={{ color: "var(--text-tertiary)" }}>
            {t("groups.empty")}
          </p>
        )}
      </div>
    </div>
  );
}

function TemplatesTab({
  templates,
  groups,
  reload,
}: {
  templates: Template[];
  groups: Group[];
  reload: () => void;
}) {
  const t = useTranslations("admin");
  const toast = useToast();
  const [showNew, setShowNew] = useState(false);
  const [name, setName] = useState("");
  const [permission, setPermission] = useState<"VIEW" | "EDIT">("VIEW");
  const [emails, setEmails] = useState("");
  const [selectedGroups, setSelectedGroups] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);

  function toggleGroup(id: string) {
    setSelectedGroups((s) => (s.includes(id) ? s.filter((g) => g !== id) : [...s, id]));
  }

  async function create(e: React.FormEvent) {
    e.preventDefault();
    if (!name.trim()) return;
    setBusy(true);
    const userEmails = emails
      .split(/[,\s]+/)
      .map((e) => e.trim())
      .filter(Boolean);
    const res = await fetch(withBasePath("/api/admin/permission-templates"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, permission, userEmails, groupIds: selectedGroups }),
    });
    setBusy(false);
    if (!res.ok) {
      const d = await res.json().catch(() => ({}));
      toast(d.error ?? t("templates.createFailed"), "error");
      return;
    }
    toast(t("templates.addedToast", { name }), "success");
    setName("");
    setEmails("");
    setSelectedGroups([]);
    setShowNew(false);
    reload();
  }

  async function remove(id: string, templateName: string) {
    await fetch(withBasePath(`/api/admin/permission-templates/${id}`), { method: "DELETE" });
    toast(t("templates.deletedToast", { name: templateName }));
    reload();
  }

  return (
    <div>
      <div className="mb-4 flex justify-end">
        <button className="btn-primary" onClick={() => setShowNew((s) => !s)}>
          {showNew ? t("templates.cancel") : t("templates.newTemplate")}
        </button>
      </div>

      {showNew && (
        <form onSubmit={create} className="card mb-6 space-y-3 p-4">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <input required placeholder={t("templates.namePlaceholder")} className="input" value={name} onChange={(e) => setName(e.target.value)} />
            <select className="input" value={permission} onChange={(e) => setPermission(e.target.value as "VIEW" | "EDIT")}>
              <option value="VIEW">{t("templates.viewOption")}</option>
              <option value="EDIT">{t("templates.editOption")}</option>
            </select>
          </div>
          <input
            placeholder={t("templates.emailsPlaceholder")}
            className="input"
            value={emails}
            onChange={(e) => setEmails(e.target.value)}
          />
          {groups.length > 0 && (
            <div>
              <span className="mb-1.5 block text-xs font-medium" style={{ color: "var(--text-primary)" }}>
                {t("templates.groupsLabel")}
              </span>
              <div className="flex flex-wrap gap-1.5">
                {groups.map((g) => (
                  <button
                    key={g.id}
                    type="button"
                    onClick={() => toggleGroup(g.id)}
                    className="rounded-full border px-3 py-1 text-xs font-medium transition-colors"
                    style={
                      selectedGroups.includes(g.id)
                        ? { background: "var(--accent)", color: "var(--accent-foreground)", borderColor: "var(--accent)" }
                        : { background: "var(--surface)", color: "var(--text-secondary)", borderColor: "var(--border)" }
                    }
                  >
                    {g.name}
                  </button>
                ))}
              </div>
            </div>
          )}
          <button disabled={busy} className="btn-primary">
            {t("templates.submit")}
          </button>
        </form>
      )}

      <div className="space-y-3">
        {templates.map((tpl) => (
          <div key={tpl.id} className="card flex items-start justify-between gap-3 p-4">
            <div>
              <div className="flex items-center gap-2">
                <h3 className="text-sm font-semibold" style={{ color: "var(--text-primary)" }}>
                  {tpl.name}
                </h3>
                <span className="badge">{tpl.permission === "EDIT" ? t("templates.editOption") : t("templates.viewOption")}</span>
              </div>
              <p className="mt-1 text-xs" style={{ color: "var(--text-secondary)" }}>
                {tpl.members
                  .map((m) => m.user?.name ?? (m.group ? `${t("templates.groupPrefix")} ${m.group.name}` : null))
                  .filter(Boolean)
                  .join(", ") || t("templates.noMembers")}
              </p>
            </div>
            <button className="btn-ghost text-xs text-red-600 dark:text-red-400" onClick={() => remove(tpl.id, tpl.name)}>
              {t("templates.delete")}
            </button>
          </div>
        ))}
        {templates.length === 0 && (
          <p className="text-sm" style={{ color: "var(--text-tertiary)" }}>
            {t("templates.empty")}
          </p>
        )}
      </div>
    </div>
  );
}

function AnalyticsTab({ users, departments }: { users: AdminUser[]; departments: Department[] }) {
  const t = useTranslations("admin");
  const totalUsed = users.reduce((sum, u) => sum + Number(u.usedBytes), 0);
  const totalQuota = users.reduce((sum, u) => sum + Number(u.quotaBytes), 0);

  const byDept = departments.map((d) => {
    const deptUsers = users.filter((u) => u.department?.id === d.id);
    const used = deptUsers.reduce((sum, u) => sum + Number(u.usedBytes), 0);
    return { id: d.id, name: d.name, used, quota: Number(d.quotaBytes), userCount: deptUsers.length };
  });
  const noDeptUsed = users.filter((u) => !u.department).reduce((sum, u) => sum + Number(u.usedBytes), 0);

  const topUsers = [...users].sort((a, b) => Number(b.usedBytes) - Number(a.usedBytes)).slice(0, 8);
  const maxUserUsage = Math.max(1, ...topUsers.map((u) => Number(u.usedBytes)));

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div className="card p-4">
          <p className="text-xs" style={{ color: "var(--text-secondary)" }}>
            {t("analytics.totalUsed")}
          </p>
          <p className="mt-1 text-2xl font-semibold" style={{ color: "var(--text-primary)" }}>
            {formatBytesStr(totalUsed)}
          </p>
        </div>
        <div className="card p-4">
          <p className="text-xs" style={{ color: "var(--text-secondary)" }}>
            {t("analytics.totalQuota")}
          </p>
          <p className="mt-1 text-2xl font-semibold" style={{ color: "var(--text-primary)" }}>
            {formatBytesStr(totalQuota)}
          </p>
        </div>
      </div>

      <div>
        <h3 className="mb-3 text-sm font-semibold" style={{ color: "var(--text-primary)" }}>
          {t("analytics.usageByDepartment")}
        </h3>
        <div className="card space-y-4 p-4">
          {byDept.map((d) => {
            const pct = Math.min(100, Math.round((d.used / Math.max(d.quota, 1)) * 100));
            return (
              <div key={d.id}>
                <div className="mb-1 flex justify-between text-xs" style={{ color: "var(--text-secondary)" }}>
                  <span>
                    {t("analytics.deptUsageLabel", { name: d.name, count: d.userCount })}
                  </span>
                  <span>
                    {formatBytesStr(d.used)} / {formatBytesStr(d.quota)}
                  </span>
                </div>
                <div className="h-2 w-full rounded-full" style={{ background: "var(--surface-muted)" }}>
                  <div
                    className="h-2 rounded-full transition-all"
                    style={{ width: `${pct}%`, background: pct > 90 ? "var(--danger)" : "var(--accent)" }}
                  />
                </div>
              </div>
            );
          })}
          {noDeptUsed > 0 && (
            <div>
              <div className="mb-1 flex justify-between text-xs" style={{ color: "var(--text-secondary)" }}>
                <span>{t("analytics.noDeptUsers")}</span>
                <span>{formatBytesStr(noDeptUsed)}</span>
              </div>
              <div className="h-2 w-full rounded-full" style={{ background: "var(--surface-muted)" }}>
                <div className="h-2 rounded-full" style={{ width: "100%", background: "var(--text-tertiary)" }} />
              </div>
            </div>
          )}
          {byDept.length === 0 && noDeptUsed === 0 && (
            <p className="text-sm" style={{ color: "var(--text-tertiary)" }}>
              {t("analytics.noData")}
            </p>
          )}
        </div>
      </div>

      <div>
        <h3 className="mb-3 text-sm font-semibold" style={{ color: "var(--text-primary)" }}>
          {t("analytics.topUsers")}
        </h3>
        <div className="card space-y-3 p-4">
          {topUsers.map((u) => {
            const used = Number(u.usedBytes);
            const barPct = Math.round((used / maxUserUsage) * 100);
            return (
              <div key={u.id} className="flex items-center gap-3">
                <span className="w-32 shrink-0 truncate text-xs" style={{ color: "var(--text-primary)" }}>
                  {u.name}
                </span>
                <div className="h-2 flex-1 rounded-full" style={{ background: "var(--surface-muted)" }}>
                  <div className="h-2 rounded-full" style={{ width: `${barPct}%`, background: "var(--accent)" }} />
                </div>
                <span className="w-16 shrink-0 text-right text-xs" style={{ color: "var(--text-secondary)" }}>
                  {formatBytesStr(used)}
                </span>
              </div>
            );
          })}
          {topUsers.length === 0 && (
            <p className="text-sm" style={{ color: "var(--text-tertiary)" }}>
              {t("analytics.noUsers")}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}

type BackupEntry = {
  name: string;
  kind: "database" | "storage";
  sizeBytes: number;
  modifiedAt: string;
};

/**
 * VDS'teki otomatik günlük yedeklemenin (backup-all.sh) durumunu SADECE gösterir —
 * bilerek buradan geri yükleme YAPILAMAZ (bkz. /api/admin/backups'taki gerekçe). Amaç:
 * "yedekleme gerçekten çalışıyor mu" sorusuna admin panelinden hızlıca cevap verebilmek.
 *
 * Veritabanı ve yüklenen dosyalar ayrı ayrı gösterilir: ikisi birlikte olmadan yedek
 * "tam" değildir (sadece DB geri yüklenirse dosya kayıtları var olmayan dosyaları
 * işaret eder), o yüzden dosya yedeği hiç yoksa kart açık bir uyarı gösterir.
 */
function BackupsCard() {
  const t = useTranslations("admin");
  const [data, setData] = useState<{
    configured: boolean;
    backups: BackupEntry[];
    hasStorageBackup?: boolean;
    error?: string;
  } | null>(null);

  useEffect(() => {
    fetch(withBasePath("/api/admin/backups"))
      .then((r) => r.json())
      .then(setData)
      .catch(() => setData({ configured: false, backups: [] }));
  }, []);

  if (!data) return <div className="skeleton h-20 w-full" />;
  if (!data.configured) return null; // yerel geliştirmede BACKUP_DIR yok — kart hiç görünmesin

  const dbBackups = data.backups.filter((b) => b.kind === "database");
  const storageBackups = data.backups.filter((b) => b.kind === "storage");
  const latestDb = dbBackups[0];
  const latestStorage = storageBackups[0];

  return (
    <div className="card space-y-3 p-5">
      <h2 className="text-sm font-semibold" style={{ color: "var(--text-primary)" }}>
        {t("backups.title")}
      </h2>
      {data.error ? (
        <p className="text-sm" style={{ color: "var(--danger)" }}>
          {data.error}
        </p>
      ) : data.backups.length === 0 ? (
        <p className="text-sm" style={{ color: "var(--text-secondary)" }}>
          {t("backups.empty")}
        </p>
      ) : (
        <>
          <div className="space-y-1.5">
            <p className="text-sm" style={{ color: "var(--text-primary)" }}>
              {t("backups.databaseLabel")}{" "}
              {latestDb ? (
                <>
                  <strong>{formatDate(latestDb.modifiedAt)}</strong> · {formatBytesStr(latestDb.sizeBytes)} ·{" "}
                  {t("backups.filesCount", { count: dbBackups.length })}
                </>
              ) : (
                <span style={{ color: "var(--danger)" }}>{t("backups.noBackup")}</span>
              )}
            </p>
            <p className="text-sm" style={{ color: "var(--text-primary)" }}>
              {t("backups.storageLabel")}{" "}
              {latestStorage ? (
                <>
                  <strong>{formatDate(latestStorage.modifiedAt)}</strong> ·{" "}
                  {formatBytesStr(latestStorage.sizeBytes)} · {t("backups.filesCount", { count: storageBackups.length })}
                </>
              ) : (
                <span style={{ color: "var(--danger)" }}>{t("backups.noBackup")}</span>
              )}
            </p>
          </div>
          {!data.hasStorageBackup && (
            <p
              className="rounded-lg px-3 py-2 text-xs"
              style={{ backgroundColor: "var(--danger-bg, #fef2f2)", color: "var(--danger)" }}
            >
              <strong>{t("backups.warningTitle")}</strong> {t("backups.warningBody")}{" "}
              <code>backup-all.sh</code> {t("backups.warningBodySuffix")}
            </p>
          )}
          <p className="text-xs" style={{ color: "var(--text-secondary)" }}>
            {t("backups.rotationNote")}
          </p>
        </>
      )}
    </div>
  );
}

type SystemSettingsData = {
  trashRetentionDays: number | null;
  versionRetentionDays: number | null;
  maxFileSizeBytes: string | null;
  blockedExtensions: string | null;
  uiSkin: "glass" | "modern" | "archive" | "panel";
  require2faForAdmins: boolean;
  orgName: string;
  smtpHost: string | null;
  smtpPort: number | null;
  smtpUser: string | null;
  smtpPasswordSet: boolean;
  mailFrom: string | null;
};

/**
 * E-posta (SMTP) ayarları — artık tamamen admin panelinden girilir, SSH/env değişkeni
 * gerekmez (önceki oturumda VDS docker-compose.yml'e elle eklenmişti). Şifre API'den
 * asla geri dönmediği için (bkz. /api/admin/settings) sadece "ayarlı mı" gösteriliyor;
 * yeni bir şifre girilmeden kaydedilirse eskisi (varsa) korunur.
 */
function ClaudeCard() {
  const toast = useToast();
  type ClaudeState = {
    configured: boolean;
    source: "panel" | "env" | null;
    last4: string | null;
    enabled: boolean;
    roles: string[];
    limits: { dailyTokens: number; dailyChats: number };
  };
  type ClaudeUsageReport = {
    days: number;
    totals: { inputTokens: number; outputTokens: number; requests: number; chats: number };
    users: { userId: string; name: string; email: string; inputTokens: number; outputTokens: number; requests: number; chats: number; todayTokens: number }[];
  };
  const [state, setState] = useState<ClaudeState | null>(null);
  const [usage, setUsage] = useState<ClaudeUsageReport | null>(null);
  const [apiKey, setApiKey] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    fetch(withBasePath("/api/admin/claude"))
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => (d ? setState(d) : setError("Claude ayarları yüklenemedi")))
      .catch(() => setError("Claude ayarları yüklenemedi"));
    fetch(withBasePath("/api/admin/claude/usage"))
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => (d ? setUsage(d) : setError("Claude kullanım verisi yüklenemedi")))
      .catch(() => setError("Claude kullanım verisi yüklenemedi"));
  }, []);

  async function patch(body: { enabled?: boolean; roles?: string[] }) {
    setBusy(true);
    const res = await fetch(withBasePath("/api/admin/claude"), {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    setBusy(false);
    if (res.ok) setState(await res.json());
    else toast("Ayar kaydedilemedi", "error");
  }

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    const res = await fetch(withBasePath("/api/admin/claude"), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ apiKey }),
    });
    setBusy(false);
    const d = await res.json().catch(() => ({}));
    if (!res.ok) {
      setError(d.error ?? "Anahtar kaydedilemedi");
      return;
    }
    setApiKey("");
    setState(d);
    toast("Claude API anahtarı kaydedildi", "success");
  }

  async function remove() {
    setBusy(true);
    const res = await fetch(withBasePath("/api/admin/claude"), { method: "DELETE" });
    setBusy(false);
    if (res.ok) {
      setState(await res.json());
      toast("Claude API anahtarı silindi", "success");
    }
  }

  return (
    <div className="card space-y-3 p-5">
      <div>
        <h2 className="text-sm font-semibold" style={{ color: "var(--text-primary)" }}>
          Claude yardımcısı (API anahtarı)
        </h2>
        <p className="mt-1 text-sm" style={{ color: "var(--text-secondary)" }}>
          Üst çubuktaki Claude düğmesi herkes için bu tek anahtarla çalışır; kullanım Anthropic hesabından faturalanır. Anahtar şifreli
          saklanır ve bir daha gösterilmez. Claude her kullanıcıda yalnızca o kullanıcının erişebildiği dosyaları görür ve onay olmadan
          hiçbir şeyi değiştirmez. Kişi başına sınırlar: dakikada 12 / saatte 60 sohbet, günlük {state ? `${state.limits.dailyChats} sohbet ve ${state.limits.dailyTokens.toLocaleString("tr-TR")} token` : "—"} (UTC günü; sunucuda CLAUDE_DAILY_TOKENS / CLAUDE_DAILY_CHATS ile değiştirilir).
        </p>
      </div>
      {state && (
        <div className="space-y-2 rounded-xl p-3 text-sm" style={{ background: "var(--surface-muted)" }}>
          <label className="flex items-center gap-2" style={{ color: "var(--text-primary)" }}>
            <input type="checkbox" checked={state.enabled} disabled={busy} onChange={(e) => patch({ enabled: e.target.checked })} />
            Claude yardımcısı açık
          </label>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1" style={{ color: "var(--text-secondary)" }}>
            <span>Kullanabilen roller:</span>
            {(["ADMIN", "MANAGER", "MEMBER"] as const).map((r) => (
              <label key={r} className="flex items-center gap-1.5">
                <input
                  type="checkbox"
                  checked={state.roles.includes(r)}
                  disabled={busy || !state.enabled}
                  onChange={(e) => patch({ roles: e.target.checked ? [...state.roles, r] : state.roles.filter((x) => x !== r) })}
                />
                {r}
              </label>
            ))}
          </div>
        </div>
      )}
      {state?.configured && (
        <div className="flex items-center justify-between gap-3 rounded-xl p-3 text-sm" style={{ background: "var(--surface-muted)" }}>
          <span style={{ color: "var(--text-primary)" }}>
            Kayıtlı anahtar: sk-ant-••••{state.last4}
            {state.source === "env" && " (sunucu ortam değişkeninden)"}
          </span>
          {state.source === "panel" && (
            <button type="button" className="btn-secondary shrink-0 text-sm" disabled={busy} onClick={remove}>
              Sil
            </button>
          )}
        </div>
      )}
      <form onSubmit={save} className="space-y-3">
        <input
          required
          type="password"
          autoComplete="off"
          spellCheck={false}
          placeholder="sk-ant-…"
          className="input"
          value={apiKey}
          onChange={(e) => setApiKey(e.target.value)}
        />
        {error && (
          <p className="text-sm" style={{ color: "var(--danger)" }}>
            {error}
          </p>
        )}
        <button className="btn-primary" disabled={busy || apiKey.trim().length < 20}>
          {state?.configured ? "Anahtarı değiştir" : "Kaydet"}
        </button>
      </form>
      {usage && (
        <div className="space-y-2">
          <h3 className="text-sm font-semibold" style={{ color: "var(--text-primary)" }}>
            Kullanım (son {usage.days} gün)
          </h3>
          {usage.users.length === 0 ? (
            <p className="text-sm" style={{ color: "var(--text-secondary)" }}>
              Henüz kullanım yok.
            </p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead style={{ color: "var(--text-secondary)" }}>
                  <tr>
                    <th className="py-1 pr-3 font-medium">Kullanıcı</th>
                    <th className="py-1 pr-3 text-right font-medium">Sohbet</th>
                    <th className="py-1 pr-3 text-right font-medium">İstek</th>
                    <th className="py-1 pr-3 text-right font-medium">Girdi tok.</th>
                    <th className="py-1 pr-3 text-right font-medium">Çıktı tok.</th>
                    <th className="py-1 text-right font-medium">Bugün</th>
                  </tr>
                </thead>
                <tbody style={{ color: "var(--text-primary)" }}>
                  {usage.users.map((u) => (
                    <tr key={u.userId} className="border-t" style={{ borderColor: "var(--border)" }}>
                      <td className="py-1 pr-3">{u.name}</td>
                      <td className="py-1 pr-3 text-right">{u.chats}</td>
                      <td className="py-1 pr-3 text-right">{u.requests}</td>
                      <td className="py-1 pr-3 text-right">{u.inputTokens.toLocaleString("tr-TR")}</td>
                      <td className="py-1 pr-3 text-right">{u.outputTokens.toLocaleString("tr-TR")}</td>
                      <td className="py-1 text-right">{u.todayTokens.toLocaleString("tr-TR")}</td>
                    </tr>
                  ))}
                  <tr className="border-t font-medium" style={{ borderColor: "var(--border)" }}>
                    <td className="py-1 pr-3">Toplam</td>
                    <td className="py-1 pr-3 text-right">{usage.totals.chats}</td>
                    <td className="py-1 pr-3 text-right">{usage.totals.requests}</td>
                    <td className="py-1 pr-3 text-right">{usage.totals.inputTokens.toLocaleString("tr-TR")}</td>
                    <td className="py-1 pr-3 text-right">{usage.totals.outputTokens.toLocaleString("tr-TR")}</td>
                    <td className="py-1 text-right" />
                  </tr>
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function SmtpCard() {
  const t = useTranslations("admin");
  const toast = useToast();
  const [host, setHost] = useState("");
  const [port, setPort] = useState("");
  const [user, setUser] = useState("");
  const [pass, setPass] = useState("");
  const [passwordSet, setPasswordSet] = useState(false);
  const [from, setFrom] = useState("");
  const [busy, setBusy] = useState(false);
  const [testTo, setTestTo] = useState("");
  const [testBusy, setTestBusy] = useState(false);

  function load() {
    fetch(withBasePath("/api/admin/settings"))
      .then((r) => r.json())
      .then((d: SystemSettingsData) => {
        setHost(d.smtpHost ?? "");
        setPort(d.smtpPort ? String(d.smtpPort) : "");
        setUser(d.smtpUser ?? "");
        setFrom(d.mailFrom ?? "");
        setPasswordSet(!!d.smtpPasswordSet);
      });
  }

  useEffect(() => {
    load();
  }, []);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    const body: Record<string, unknown> = {
      smtpHost: host.trim() || null,
      smtpPort: port.trim() ? Number(port) : null,
      smtpUser: user.trim() || null,
      mailFrom: from.trim() || "",
    };
    if (pass.trim()) body.smtpPass = pass.trim();
    const res = await fetch(withBasePath("/api/admin/settings"), {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    setBusy(false);
    if (!res.ok) {
      const d = await res.json().catch(() => ({}));
      toast(d.error ?? t("smtp.saveFailed"), "error");
      return;
    }
    setPass("");
    load();
    toast(t("smtp.savedToast"), "success");
  }

  async function sendTest(e: React.FormEvent) {
    e.preventDefault();
    if (!testTo.trim()) return;
    setTestBusy(true);
    const res = await fetch(withBasePath("/api/admin/settings/test-email"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ to: testTo.trim() }),
    });
    setTestBusy(false);
    const d = await res.json().catch(() => ({}));
    if (!res.ok) {
      toast(d.error ?? t("smtp.testEmailFailed"), "error");
      return;
    }
    toast(t("smtp.testEmailSentToast", { to: testTo.trim() }), "success");
  }

  return (
    <div className="card space-y-4 p-5">
      <div>
        <h2 className="text-sm font-semibold" style={{ color: "var(--text-primary)" }}>
          {t("smtp.title")}
        </h2>
        <p className="mt-1 text-sm" style={{ color: "var(--text-secondary)" }}>
          {t("smtp.description")}
        </p>
      </div>
      <form onSubmit={save} className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <label className="block">
          <span className="mb-1 block text-xs font-medium" style={{ color: "var(--text-primary)" }}>
            {t("smtp.hostLabel")}
          </span>
          <input className="input" value={host} onChange={(e) => setHost(e.target.value)} placeholder={t("smtp.hostPlaceholder")} />
        </label>
        <label className="block">
          <span className="mb-1 block text-xs font-medium" style={{ color: "var(--text-primary)" }}>
            {t("smtp.portLabel")}
          </span>
          <input type="number" className="input" value={port} onChange={(e) => setPort(e.target.value)} placeholder={t("smtp.portPlaceholder")} />
        </label>
        <label className="block">
          <span className="mb-1 block text-xs font-medium" style={{ color: "var(--text-primary)" }}>
            {t("smtp.userLabel")}
          </span>
          <input className="input" value={user} onChange={(e) => setUser(e.target.value)} placeholder={t("smtp.userPlaceholder")} />
        </label>
        <label className="block">
          <span className="mb-1 block text-xs font-medium" style={{ color: "var(--text-primary)" }}>
            {t("smtp.passwordLabel")}
          </span>
          <input
            type="password"
            className="input"
            value={pass}
            onChange={(e) => setPass(e.target.value)}
            placeholder={passwordSet ? t("smtp.passwordPlaceholderSet") : t("smtp.passwordPlaceholderUnset")}
          />
        </label>
        <label className="block sm:col-span-2">
          <span className="mb-1 block text-xs font-medium" style={{ color: "var(--text-primary)" }}>
            {t("smtp.fromLabel")}
          </span>
          <input type="email" className="input" value={from} onChange={(e) => setFrom(e.target.value)} placeholder={t("smtp.fromPlaceholder")} />
        </label>
        <div className="sm:col-span-2">
          <button disabled={busy} className="btn-primary">
            {busy ? t("smtp.saving") : t("smtp.save")}
          </button>
        </div>
      </form>
      <form onSubmit={sendTest} className="flex gap-2 border-t pt-4" style={{ borderColor: "var(--border)" }}>
        <input
          type="email"
          required
          className="input flex-1"
          value={testTo}
          onChange={(e) => setTestTo(e.target.value)}
          placeholder={t("smtp.testEmailPlaceholder")}
        />
        <button disabled={testBusy} className="btn-secondary shrink-0">
          {testBusy ? t("smtp.testEmailSending") : t("smtp.testEmailSend")}
        </button>
      </form>
    </div>
  );
}

function SettingsTab() {
  const t = useTranslations("admin");
  const toast = useToast();
  const [settings, setSettings] = useState<SystemSettingsData | null>(null);
  const [trashDays, setTrashDays] = useState("");
  const [versionDays, setVersionDays] = useState("");
  const [maxSizeMb, setMaxSizeMb] = useState("");
  const [blockedExt, setBlockedExt] = useState("");
  const [uiSkin, setUiSkin] = useState<"glass" | "modern" | "archive" | "panel">("glass");
  const [require2fa, setRequire2fa] = useState(false);
  const [orgName, setOrgName] = useState("");
  const [orgNameBusy, setOrgNameBusy] = useState(false);
  const [busy, setBusy] = useState(false);
  const [cleanupResult, setCleanupResult] = useState<string | null>(null);

  function load() {
    fetch(withBasePath("/api/admin/settings"))
      .then((r) => r.json())
      .then((d: SystemSettingsData) => {
        setSettings(d);
        setOrgName(d.orgName ?? "MACBYMAC");
        setTrashDays(d.trashRetentionDays?.toString() ?? "");
        setVersionDays(d.versionRetentionDays?.toString() ?? "");
        setMaxSizeMb(d.maxFileSizeBytes ? (Number(d.maxFileSizeBytes) / 1024 ** 2).toString() : "");
        setBlockedExt(d.blockedExtensions ?? "");
        setUiSkin(d.uiSkin ?? "glass");
        setRequire2fa(!!d.require2faForAdmins);
      });
  }

  async function toggleRequire2fa(next: boolean) {
    setRequire2fa(next);
    const res = await fetch(withBasePath("/api/admin/settings"), {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ require2faForAdmins: next }),
    });
    if (!res.ok) {
      const d = await res.json().catch(() => ({}));
      toast(d.error ?? t("settings.security.saveFailed"), "error");
      setRequire2fa(!next);
      return;
    }
    toast(next ? t("settings.security.enabledToast") : t("settings.security.disabledToast"), "success");
  }

  async function saveOrgName(e: React.FormEvent) {
    e.preventDefault();
    const trimmed = orgName.trim();
    if (!trimmed) return;
    setOrgNameBusy(true);
    const res = await fetch(withBasePath("/api/admin/settings"), {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ orgName: trimmed }),
    });
    setOrgNameBusy(false);
    if (!res.ok) {
      const d = await res.json().catch(() => ({}));
      toast(d.error ?? t("settings.orgName.saveFailed"), "error");
      return;
    }
    toast(t("settings.orgName.savedToast"), "success");
  }

  async function saveSkin(skin: "glass" | "modern" | "archive" | "panel") {
    setUiSkin(skin);
    const res = await fetch(withBasePath("/api/admin/settings"), {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ uiSkin: skin }),
    });
    if (!res.ok) {
      const d = await res.json().catch(() => ({}));
      toast(d.error ?? t("settings.uiSkin.saveFailed"), "error");
      return;
    }
    const label =
      skin === "archive"
        ? t("settings.uiSkin.archiveTitle")
        : skin === "panel"
          ? t("settings.uiSkin.panelTitle")
          : skin === "glass"
            ? t("settings.uiSkin.glassTitle")
            : t("settings.uiSkin.modernTitle");
    toast(t("settings.uiSkin.savedToast", { label }), "success");
  }

  useEffect(() => {
    load();
  }, []);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    const res = await fetch(withBasePath("/api/admin/settings"), {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        trashRetentionDays: trashDays ? Number(trashDays) : null,
        versionRetentionDays: versionDays ? Number(versionDays) : null,
        maxFileSizeBytes: maxSizeMb ? Math.round(Number(maxSizeMb) * 1024 ** 2) : null,
        blockedExtensions: blockedExt.trim() || null,
      }),
    });
    setBusy(false);
    if (!res.ok) {
      const d = await res.json().catch(() => ({}));
      toast(d.error ?? t("settings.cleanup.saveFailed"), "error");
      return;
    }
    toast(t("settings.cleanup.savedToast"), "success");
    load();
  }

  async function runNow() {
    setBusy(true);
    setCleanupResult(null);
    const res = await fetch(withBasePath("/api/admin/cleanup"), { method: "POST" });
    setBusy(false);
    if (!res.ok) {
      const d = await res.json().catch(() => ({}));
      toast(d.error ?? t("settings.runCleanup.runFailed"), "error");
      return;
    }
    const d = await res.json();
    setCleanupResult(
      t("settings.runCleanup.resultText", {
        folders: d.purgedFolders,
        files: d.purgedFiles,
        versions: d.purgedVersions,
        orders: d.overdueOrdersNotified ?? 0,
      })
    );
    toast(t("settings.runCleanup.completedToast"), "success");
  }

  if (!settings) return <div className="skeleton h-40 w-full" />;

  return (
    <div className="space-y-6">
      <form onSubmit={saveOrgName} className="card space-y-3 p-5">
        <div>
          <h2 className="text-sm font-semibold" style={{ color: "var(--text-primary)" }}>
            {t("settings.orgName.title")}
          </h2>
          <p className="mt-1 text-sm" style={{ color: "var(--text-secondary)" }}>
            {t("settings.orgName.description", { year: new Date().getFullYear(), orgName: orgName || "…" })}
          </p>
        </div>
        <div className="flex gap-2">
          <input
            required
            maxLength={100}
            className="input flex-1"
            value={orgName}
            onChange={(e) => setOrgName(e.target.value)}
            placeholder={t("settings.orgName.placeholder")}
          />
          <button disabled={orgNameBusy} className="btn-primary shrink-0">
            {orgNameBusy ? t("settings.orgName.saving") : t("settings.orgName.save")}
          </button>
        </div>
      </form>

      <SmtpCard />

      <ClaudeCard />

      <BackupsCard />

      <div className="card space-y-4 p-5">
        <div>
          <h2 className="text-sm font-semibold" style={{ color: "var(--text-primary)" }}>
            {t("settings.uiSkin.title")}
          </h2>
          <p className="mt-1 text-sm" style={{ color: "var(--text-secondary)" }}>
            {t("settings.uiSkin.description")}
          </p>
        </div>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <button
            type="button"
            onClick={() => saveSkin("glass")}
            className="rounded-xl border p-4 text-left transition-colors"
            style={
              uiSkin === "glass"
                ? { borderColor: "var(--accent)", background: "var(--accent-soft)" }
                : { borderColor: "var(--border)" }
            }
          >
            <div className="flex items-center gap-2">
              <span className="text-lg">🫧</span>
              <span className="text-sm font-medium" style={{ color: "var(--text-primary)" }}>
                {t("settings.uiSkin.glassTitle")}
              </span>
              {uiSkin === "glass" && <span className="badge">{t("settings.uiSkin.active")}</span>}
            </div>
            <p className="mt-1 text-xs" style={{ color: "var(--text-secondary)" }}>
              {t("settings.uiSkin.glassDesc")}
            </p>
          </button>
          <button
            type="button"
            onClick={() => saveSkin("modern")}
            className="rounded-xl border p-4 text-left transition-colors"
            style={
              uiSkin === "modern"
                ? { borderColor: "var(--accent)", background: "var(--accent-soft)" }
                : { borderColor: "var(--border)" }
            }
          >
            <div className="flex items-center gap-2">
              <span className="text-lg">🗂️</span>
              <span className="text-sm font-medium" style={{ color: "var(--text-primary)" }}>
                {t("settings.uiSkin.modernTitle")}
              </span>
              {uiSkin === "modern" && <span className="badge">{t("settings.uiSkin.active")}</span>}
            </div>
            <p className="mt-1 text-xs" style={{ color: "var(--text-secondary)" }}>
              {t("settings.uiSkin.modernDesc")}
            </p>
          </button>
          <button
            type="button"
            onClick={() => saveSkin("archive")}
            className="rounded-xl border p-4 text-left transition-colors"
            style={
              uiSkin === "archive"
                ? { borderColor: "var(--accent)", background: "var(--accent-soft)" }
                : { borderColor: "var(--border)" }
            }
          >
            <div className="flex items-center gap-2">
              <span className="text-lg">🗄️</span>
              <span className="text-sm font-medium" style={{ color: "var(--text-primary)" }}>
                {t("settings.uiSkin.archiveTitle")}
              </span>
              {uiSkin === "archive" && <span className="badge">{t("settings.uiSkin.active")}</span>}
            </div>
            <p className="mt-1 text-xs" style={{ color: "var(--text-secondary)" }}>
              {t("settings.uiSkin.archiveDesc")}
            </p>
          </button>
          <button
            type="button"
            onClick={() => saveSkin("panel")}
            className="rounded-xl border p-4 text-left transition-colors"
            style={
              uiSkin === "panel"
                ? { borderColor: "var(--accent)", background: "var(--accent-soft)" }
                : { borderColor: "var(--border)" }
            }
          >
            <div className="flex items-center gap-2">
              <span className="text-lg">📊</span>
              <span className="text-sm font-medium" style={{ color: "var(--text-primary)" }}>
                {t("settings.uiSkin.panelTitle")}
              </span>
              {uiSkin === "panel" && <span className="badge">{t("settings.uiSkin.active")}</span>}
            </div>
            <p className="mt-1 text-xs" style={{ color: "var(--text-secondary)" }}>
              {t("settings.uiSkin.panelDesc")}
            </p>
          </button>
        </div>
      </div>

      <div className="card space-y-3 p-5">
        <h2 className="text-sm font-semibold" style={{ color: "var(--text-primary)" }}>
          {t("settings.security.title")}
        </h2>
        <label className="flex items-start gap-3">
          <input
            type="checkbox"
            className="mt-0.5"
            checked={require2fa}
            onChange={(e) => toggleRequire2fa(e.target.checked)}
          />
          <span>
            <span className="block text-sm font-medium" style={{ color: "var(--text-primary)" }}>
              {t("settings.security.require2faLabel")}
            </span>
            <span className="block text-xs" style={{ color: "var(--text-secondary)" }}>
              {t("settings.security.require2faHint")}
            </span>
          </span>
        </label>
      </div>

      <form onSubmit={save} className="card space-y-4 p-5">
        <h2 className="text-sm font-semibold" style={{ color: "var(--text-primary)" }}>
          {t("settings.cleanup.title")}
        </h2>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label className="block">
            <span className="mb-1 block text-xs font-medium" style={{ color: "var(--text-primary)" }}>
              {t("settings.cleanup.trashRetentionLabel")}
            </span>
            <input
              type="number"
              min={1}
              placeholder={t("settings.cleanup.disabledPlaceholder")}
              className="input"
              value={trashDays}
              onChange={(e) => setTrashDays(e.target.value)}
            />
          </label>
          <label className="block">
            <span className="mb-1 block text-xs font-medium" style={{ color: "var(--text-primary)" }}>
              {t("settings.cleanup.versionRetentionLabel")}
            </span>
            <input
              type="number"
              min={1}
              placeholder={t("settings.cleanup.disabledPlaceholder")}
              className="input"
              value={versionDays}
              onChange={(e) => setVersionDays(e.target.value)}
            />
          </label>
        </div>
        <p className="text-xs" style={{ color: "var(--text-tertiary)" }}>
          {t("settings.cleanup.retentionHint")}
        </p>

        <h2 className="pt-2 text-sm font-semibold" style={{ color: "var(--text-primary)" }}>
          {t("settings.cleanup.uploadPoliciesTitle")}
        </h2>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label className="block">
            <span className="mb-1 block text-xs font-medium" style={{ color: "var(--text-primary)" }}>
              {t("settings.cleanup.maxFileSizeLabel")}
            </span>
            <input
              type="number"
              min={1}
              placeholder={t("settings.cleanup.unlimitedPlaceholder")}
              className="input"
              value={maxSizeMb}
              onChange={(e) => setMaxSizeMb(e.target.value)}
            />
          </label>
          <label className="block">
            <span className="mb-1 block text-xs font-medium" style={{ color: "var(--text-primary)" }}>
              {t("settings.cleanup.blockedExtensionsLabel")}
            </span>
            <input
              type="text"
              placeholder={t("settings.cleanup.blockedExtensionsPlaceholder")}
              className="input"
              value={blockedExt}
              onChange={(e) => setBlockedExt(e.target.value)}
            />
          </label>
        </div>

        <button disabled={busy} className="btn-primary">
          {t("settings.cleanup.save")}
        </button>
      </form>

      <div className="card p-5">
        <h2 className="mb-1 text-sm font-semibold" style={{ color: "var(--text-primary)" }}>
          {t("settings.runCleanup.title")}
        </h2>
        <p className="mb-3 text-sm" style={{ color: "var(--text-secondary)" }}>
          {t("settings.runCleanup.descBefore")}{" "}
          <code className="text-xs">POST /api/admin/cleanup</code> {t("settings.runCleanup.descMiddle")}{" "}
          <code className="text-xs">Authorization: Bearer CRON_SECRET</code>{" "}
          {t("settings.runCleanup.descAfter")}
        </p>
        <button disabled={busy} className="btn-secondary" onClick={runNow}>
          {t("settings.runCleanup.run")}
        </button>
        {cleanupResult && (
          <p className="mt-3 text-sm" style={{ color: "var(--text-secondary)" }}>
            {cleanupResult}
          </p>
        )}
      </div>
    </div>
  );
}

const AUDIT_ACTIONS = [
  "LOGIN", "LOGIN_FAILED", "LOGOUT", "UPLOAD", "DOWNLOAD", "DELETE", "RESTORE", "RENAME", "MOVE", "CREATE_FOLDER",
  "SHARE_CREATE", "SHARE_REVOKE", "PERMISSION_GRANT", "PERMISSION_REVOKE", "USER_CREATE", "USER_UPDATE",
  "USER_DEACTIVATE", "DEPARTMENT_CREATE", "DEPARTMENT_UPDATE", "PURGE", "SETTINGS_UPDATE", "AUTO_CLEANUP",
  "IMPERSONATE_START", "IMPERSONATE_STOP", "APPROVAL_REQUEST", "APPROVAL_APPROVE", "APPROVAL_REJECT",
  "UPLOAD_REQUEST_CREATE", "UPLOAD_REQUEST_REVOKE", "UPLOAD_REQUEST_UPLOAD",
  "FOLDER_SHARE_CREATE", "FOLDER_SHARE_REVOKE", "FOLDER_SHARE_DOWNLOAD",
  "VIRUS_DETECTED",
];
const AUDIT_PAGE = 100;

function AuditTab({ logs: initial }: { logs: AuditLog[] }) {
  const t = useTranslations("admin");
  const [logs, setLogs] = useState<AuditLog[]>(initial);
  const [action, setAction] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [busy, setBusy] = useState(false);
  const [hasMore, setHasMore] = useState(initial.length >= AUDIT_PAGE);

  function filterQuery() {
    const q = new URLSearchParams();
    if (action) q.set("action", action);
    if (from) q.set("from", from);
    if (to) q.set("to", `${to}T23:59:59.999Z`);
    return q;
  }
  async function fetchLogs(skip: number) {
    const q = filterQuery();
    q.set("take", String(AUDIT_PAGE));
    q.set("skip", String(skip));
    const res = await fetch(withBasePath(`/api/admin/audit?${q}`));
    return res.ok ? ((await res.json()) as AuditLog[]) : [];
  }
  async function apply() {
    setBusy(true);
    const rows = await fetchLogs(0);
    setLogs(rows);
    setHasMore(rows.length >= AUDIT_PAGE);
    setBusy(false);
  }
  async function more() {
    setBusy(true);
    const rows = await fetchLogs(logs.length);
    setLogs((l) => [...l, ...rows]);
    setHasMore(rows.length >= AUDIT_PAGE);
    setBusy(false);
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-end gap-2">
        <label className="text-xs" style={{ color: "var(--text-secondary)" }}>
          {t("audit.actionLabel")}
          <select className="input mt-1" value={action} onChange={(e) => setAction(e.target.value)} aria-label={t("audit.actionFilterAria")}>
            <option value="">{t("audit.actionAll")}</option>
            {AUDIT_ACTIONS.map((a) => (
              <option key={a} value={a}>{a}</option>
            ))}
          </select>
        </label>
        <label className="text-xs" style={{ color: "var(--text-secondary)" }}>
          {t("audit.fromLabel")}
          <input type="date" className="input mt-1" value={from} onChange={(e) => setFrom(e.target.value)} aria-label={t("audit.fromAria")} />
        </label>
        <label className="text-xs" style={{ color: "var(--text-secondary)" }}>
          {t("audit.toLabel")}
          <input type="date" className="input mt-1" value={to} onChange={(e) => setTo(e.target.value)} aria-label={t("audit.toAria")} />
        </label>
        <button className="btn-primary" disabled={busy} onClick={apply}>{t("audit.filter")}</button>
        <a
          href={withBasePath(`/api/admin/audit?${filterQuery()}&format=csv`)}
          className="btn-secondary"
          title={t("audit.csvDownloadTitle")}
        >
          {t("audit.csvDownload")}
        </a>
      </div>
      <div className="card overflow-hidden">
        {logs.map((l) => (
          <div key={l.id} className="flex flex-wrap items-center gap-2 border-b px-4 py-2.5 text-sm last:border-0" style={{ borderColor: "var(--border)" }}>
            <span className="w-40 shrink-0 text-xs" style={{ color: "var(--text-tertiary)" }}>
              {formatDate(l.createdAt)}
            </span>
            <span className="badge font-mono">{l.action}</span>
            <span style={{ color: "var(--text-secondary)" }}>{l.user ? l.user.name : t("audit.anonymous")}</span>
            {l.detail && (
              <span className="truncate" style={{ color: "var(--text-tertiary)" }}>
                — {l.detail}
              </span>
            )}
          </div>
        ))}
        {logs.length === 0 && (
          <p className="p-4 text-sm" style={{ color: "var(--text-tertiary)" }}>
            {t("audit.noRecords")}
          </p>
        )}
      </div>
      {hasMore && (
        <button className="btn-ghost" disabled={busy} onClick={more}>
          {busy ? t("audit.loading") : t("audit.loadOlder")}
        </button>
      )}
    </div>
  );
}
