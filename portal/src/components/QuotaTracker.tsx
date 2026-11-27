"use client";
import { useEffect, useRef, useState } from "react";
import { Activity, AlertTriangle, CalendarClock, Gauge, Loader2, RefreshCw, Timer } from "lucide-react";
import { api, QuotaResponse, QuotaWindow, TokenTotals } from "@/lib/api";
import { useApi } from "@/lib/useApi";
import { Skeleton } from "@/components/ui";

const tone = (pct: number) =>
  pct > 85 ? { bar: "bg-rose-500", text: "text-rose-300", ring: "border-rose-500/30" }
  : pct >= 60 ? { bar: "bg-amber-400", text: "text-amber-300", ring: "border-amber-500/30" }
  : { bar: "bg-emerald-500", text: "text-emerald-300", ring: "border-emerald-500/20" };

const fmtTokens = (n: number) => n >= 1e9 ? `${(n / 1e9).toFixed(2)}B` : n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}K` : String(n);
const fmtDuration = (ms: number) => {
  const h = Math.floor(ms / 3_600_000), m = Math.round((ms % 3_600_000) / 60_000);
  return h ? `${h}h ${m}m` : `${m}m`;
};
const fmtCountdown = (ms: number) => {
  if (ms <= 0) return "resetting…";
  const s = Math.floor(ms / 1000), d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  const pad = (x: number) => String(x).padStart(2, "0");
  return d ? `${d}d ${pad(h)}h ${pad(m)}m` : `${pad(h)}:${pad(m)}:${pad(sec)}`;
};
const fmtReset = (iso: string) => new Date(iso).toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", timeZoneName: "short" });

function useNow(ms = 1000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), ms); return () => clearInterval(t); }, [ms]);
  return now;
}

function Meter({ title, icon: Icon, w, emptyText, footer }: {
  title: string; icon: typeof Timer; w: QuotaWindow | null; emptyText: string; footer: (w: QuotaWindow) => React.ReactNode;
}) {
  const pct = Math.min(100, Math.max(0, w?.utilization ?? 0));
  const t = tone(pct);
  return (
    <div className={`rounded-xl border bg-black/20 p-4 ${w ? t.ring : "border-white/5"}`}>
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2 text-xs font-medium uppercase tracking-wide text-slate-400"><Icon size={14} />{title}</div>
        <span className={`text-2xl font-semibold tabular-nums ${w ? t.text : "text-slate-500"}`}>{Math.round(pct)}%</span>
      </div>
      <div className="mt-3 h-2 overflow-hidden rounded-full bg-white/5" role="progressbar" aria-valuenow={Math.round(pct)} aria-valuemin={0} aria-valuemax={100} aria-label={title}>
        <div className={`h-full rounded-full transition-all duration-700 ${t.bar}`} style={{ width: `${pct}%` }} />
      </div>
      <div className="mt-2 text-xs text-slate-400">{w ? footer(w) : emptyText}</div>
    </div>
  );
}

function Stat({ label, value, sub }: { label: string; value: React.ReactNode; sub?: React.ReactNode }) {
  return (
    <div>
      <div className="text-[11px] uppercase tracking-wide text-slate-500">{label}</div>
      <div className="mt-0.5 text-lg font-semibold tabular-nums text-white">{value}</div>
      {sub && <div className="text-[11px] text-slate-500">{sub}</div>}
    </div>
  );
}

const tokenSub = (t: TokenTotals | null) => (t ? `${fmtTokens(t.output)} out · ${fmtTokens(t.cacheRead)} cache reads` : "token logs unavailable");

export function QuotaTracker() {
  const q = useApi<QuotaResponse>("/system/quota", 60_000);
  const now = useNow();
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const autoReloadedFor = useRef<string | null>(null);
  const d = q.data;
  const ext = d?.external;

  async function refresh() {
    setRefreshing(true); setRefreshError(null);
    try { q.setData(await api<QuotaResponse>("/system/quota?refresh=true")); } catch (e) { setRefreshError((e as Error).message); } finally { setRefreshing(false); }
  }

  // When the 5h window's countdown hits zero, pull fresh numbers once instead of showing a stale 100%.
  const sessionReset = ext?.session?.resetsAt ?? null;
  useEffect(() => {
    if (sessionReset && new Date(sessionReset).getTime() <= now && autoReloadedFor.current !== sessionReset) {
      autoReloadedFor.current = sessionReset;
      void refresh();
    }
  }, [now, sessionReset]); // eslint-disable-line react-hooks/exhaustive-deps

  if (q.loading && !d) return <Skeleton className="h-52" />;

  const status = ext?.status;
  const badge = !d ? null
    : status === "ok" ? <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[11px] font-medium text-emerald-300"><span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-400" />Live from Anthropic</span>
    : <span title={ext?.error ?? undefined} className="inline-flex items-center gap-1.5 rounded-full bg-amber-500/15 px-2 py-0.5 text-[11px] font-medium text-amber-300"><AlertTriangle size={11} />{status === "not_configured" ? "Plan not connected" : "Plan quota unavailable"} · internal metrics only</span>;

  const today = d?.internal.today, week = d?.internal.last7d;
  const topAgents = d?.internal.perAgent.slice(0, 4) ?? [];

  return (
    <section className="card p-5" aria-label="Plan quota and reset tracker">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <span className="grid h-9 w-9 place-items-center rounded-xl bg-brand/15 text-brand"><Gauge size={18} /></span>
          <div>
            <h2 className="flex flex-wrap items-center gap-2 font-semibold text-white">
              Plan Quota &amp; Reset Tracker
              {d?.plan && <span className="rounded-md border border-white/10 bg-black/30 px-1.5 py-0.5 text-[11px] font-medium text-slate-300">Claude {d.plan.label}</span>}
            </h2>
            <div className="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-slate-500">
              {badge}
              {d && <span>Updated {new Date(d.generatedAt).toLocaleTimeString()}</span>}
            </div>
          </div>
        </div>
        <button className="btn-ghost" onClick={refresh} disabled={refreshing}>
          {refreshing ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />} Refresh now
        </button>
      </div>

      {(q.error && !d) && <p className="mb-3 rounded-lg border border-rose-500/30 bg-rose-500/10 p-3 text-sm text-rose-200">Couldn’t load usage: {q.error}</p>}
      {refreshError && <p className="mb-3 text-xs text-rose-300">Refresh failed: {refreshError}</p>}
      {status && status !== "ok" && ext?.error && <p className="mb-3 rounded-lg border border-amber-500/20 bg-amber-500/5 px-3 py-2 text-xs text-amber-200/90">{ext.error}. Showing agent usage recorded on this server instead.</p>}

      {d && (
        <div className="grid gap-4 lg:grid-cols-3">
          {status === "ok" && (
            <>
              <Meter title="Session limit · 5h window" icon={Timer} w={ext!.session}
                emptyText="No active session window — a new 5-hour window starts with the next Claude request."
                footer={w => w.resetsAt ? <>Resets in <span className="font-mono text-slate-200">{fmtCountdown(new Date(w.resetsAt).getTime() - now)}</span></> : "Reset time not reported"} />
              <Meter title="Weekly limit · 7d window" icon={CalendarClock} w={ext!.weekly}
                emptyText="No weekly usage reported yet."
                footer={w => w.resetsAt ? <>Resets <span className="text-slate-200">{fmtReset(w.resetsAt)}</span> · in {fmtCountdown(new Date(w.resetsAt).getTime() - now)}</> : "Reset time not reported"} />
            </>
          )}
          <div className={`rounded-xl border border-white/5 bg-black/20 p-4 ${status === "ok" ? "" : "lg:col-span-3"}`}>
            <div className="flex items-center gap-2 text-xs font-medium uppercase tracking-wide text-slate-400"><Activity size={14} />Internal agent usage</div>
            <div className="mt-3 grid grid-cols-2 gap-x-4 gap-y-3">
              <Stat label="Runs today" value={today?.runs ?? 0} sub={`${today?.succeeded ?? 0} ok · ${today?.failed ?? 0} failed${today?.running ? ` · ${today.running} active` : ""}`} />
              <Stat label="Runs · 7 days" value={week?.runs ?? 0} sub={`${fmtDuration(week?.executionMs ?? 0)} of agent time`} />
              <Stat label="Tokens today" value={today?.tokens ? fmtTokens(today.tokens.total) : "—"} sub={tokenSub(today?.tokens ?? null)} />
              <Stat label="Tokens · 7 days" value={week?.tokens ? fmtTokens(week.tokens.total) : "—"} sub={tokenSub(week?.tokens ?? null)} />
            </div>
            {topAgents.length > 0 && (
              <ul className="mt-3 space-y-1 border-t border-white/5 pt-3">
                {topAgents.map(a => (
                  <li key={a.agentId} className="flex items-center justify-between text-xs">
                    <span className="truncate text-slate-300">{a.name}</span>
                    <span className="tabular-nums text-slate-500">{a.runsToday} today · {a.runs7d} this week · {fmtDuration(a.executionMs7d)}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}
      {status === "ok" && ext!.scoped.length > 0 && (
        <div className="mt-3 flex flex-wrap gap-2 text-[11px] text-slate-500">
          {ext!.scoped.map(s => <span key={s.label} className={`rounded-full border border-white/5 px-2 py-0.5 ${tone(s.percent).text}`}>{s.label}: {Math.round(s.percent)}%</span>)}
        </div>
      )}
    </section>
  );
}
