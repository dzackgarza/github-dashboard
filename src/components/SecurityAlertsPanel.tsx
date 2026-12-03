import { AlertTriangle, CheckCircle2, ShieldAlert } from "lucide-react";
import type { SecurityAlerts } from "../types";

export default function SecurityAlertsPanel({ alerts }: { alerts: SecurityAlerts }) {
  const scanners = [
    { label: "Dependabot alerts", state: alerts.dependabot },
    { label: "Code scanning alerts", state: alerts.codeScanning },
    { label: "Secret scanning alerts", state: alerts.secretScanning },
  ];
  const allEnabled = scanners.every(({ state }) => state.configured);
  return (
    <div className="space-y-2 pb-3.5 border-b border-[#3e3e3e]">
      <span className="text-[10px] font-mono font-bold tracking-wider text-gray-500 uppercase flex items-center gap-1.5">
        <ShieldAlert size={12} className="text-red-500" />
        <span>Security Alerts</span>
      </span>
      {alerts.totalOpen > 0 ? (
        <div className="p-2.5 bg-red-950/20 border border-red-900/60 rounded text-[11px] leading-snug text-red-300">
          <AlertTriangle size={11} className="inline text-red-400" />
          <span> {alerts.totalOpen} security alerts</span>
        </div>
      ) : allEnabled ? (
        <div className="bg-[#1b1b1c] p-2.5 rounded border border-[#3e3e3e]/40 text-center text-[10px] text-gray-500 font-mono">
          <CheckCircle2 size={16} className="mx-auto text-emerald-500 mb-1" />
          No GitHub security alerts reported.
        </div>
      ) : (
        <div className="p-2.5 bg-amber-950/20 border border-amber-900/60 rounded text-[11px] text-amber-300">
          Security scanning is not fully enabled. No open alerts reported by enabled scanners.
        </div>
      )}
      <ul className="space-y-1 text-[10px] text-gray-300">
        {scanners.map(({ label, state }) => (
          <li key={label} className="flex items-center justify-between gap-2">
            <span className="text-gray-400">{label}</span>
            {state.configured ? (
              <span className="font-mono text-gray-200">{state.open}</span>
            ) : (
              <span
                className="font-mono text-amber-400"
                title="Enable this scanner in the repository settings."
              >
                Not enabled
              </span>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
