import { CheckCircle, Clock, XCircle } from "lucide-react";
import type { CIRun, CIStatus } from "../types";

export function CIStatusBadge({
  state,
  loading,
}: {
  state: CIStatus["state"] | undefined;
  loading: boolean;
}) {
  return (
    <div
      className={`flex items-center gap-1 px-2.5 py-0.5 rounded border text-[11px] font-mono font-bold leading-tight ${
        state === "success"
          ? "bg-emerald-950/40 text-emerald-400 border-emerald-900"
          : state === "failure"
            ? "bg-red-950/40 text-red-400 border-red-900"
            : "bg-amber-950/40 text-amber-400 border-amber-900"
      }`}
      title="Continuous Integration status summary"
    >
      {state === "success" ? (
        <CheckCircle size={11} className="text-emerald-400" />
      ) : state === "failure" ? (
        <XCircle size={11} className="text-red-400" />
      ) : (
        <Clock size={11} className="animate-spin text-amber-400" />
      )}
      <span>
        CI Status:{" "}
        {state === undefined ? (loading ? "LOADING" : "UNAVAILABLE") : state.toUpperCase()}
      </span>
    </div>
  );
}

export function CIRunLabel({ run }: { run: CIRun }) {
  return (
    <>
      <span className="break-words text-gray-300 font-medium font-mono text-[11px]">
        {run.name === null ? "Unattributed check suite" : run.name}
      </span>
      <span className="text-[9.5px] font-mono text-gray-400">
        {run.conclusion === undefined ? run.status : run.conclusion}
      </span>
    </>
  );
}
