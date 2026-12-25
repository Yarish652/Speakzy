import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ActivityIcon, CoinsIcon, DatabaseZapIcon, ShieldAlertIcon } from "lucide-react";
import { getLlmStats } from "../lib/api";
import PageLoader from "../components/PageLoader";

// Admin-only LLM observability dashboard, fed by the LlmCall collection.
// Access is enforced server-side (ADMIN_EMAILS) — this page just renders
// whatever the API allows, and shows a friendly wall on 403.

const RANGES = [
  { days: 1, label: "24 hours" },
  { days: 7, label: "7 days" },
  { days: 30, label: "30 days" },
  { days: 90, label: "90 days" },
];

const formatCost = (usd) => (usd < 0.01 && usd > 0 ? "<$0.01" : `$${usd.toFixed(2)}`);
const formatPct = (ratio) => (ratio === null ? "-" : `${Math.round(ratio * 100)}%`);

const StatTile = (props) => (
  <div className="rounded-2xl bg-base-200 border border-base-300 p-4">
    <props.icon className="size-5 text-primary" />
    <p className="mt-3 text-2xl font-semibold tracking-tight">{props.value}</p>
    <p className="text-xs text-base-content/50">{props.label}</p>
  </div>
);

const ModelTable = ({ rows, emptyMessage }) => (
  <div className="overflow-x-auto">
    <table className="table table-sm">
      <thead>
        <tr>
          <th>Feature</th>
          <th>Provider</th>
          <th>Model</th>
          <th className="text-right">Calls</th>
          <th className="text-right">Cache hits</th>
          <th className="text-right">Success</th>
          <th className="text-right">Avg ms</th>
          <th className="text-right">p50 ms</th>
          <th className="text-right">p95 ms</th>
          <th className="text-right">Tokens in/out</th>
          <th className="text-right">Cost</th>
          <th>Error types</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr key={`${row.feature}-${row.model}-${row.provider}`}>
            <td>{row.feature}</td>
            <td>{row.provider}</td>
            <td className="font-mono text-xs">{row.model}</td>
            <td className="text-right tabular-nums">{row.calls}</td>
            <td className="text-right tabular-nums">{row.cacheHits}</td>
            <td className="text-right tabular-nums">{formatPct(row.successRate)}</td>
            <td className="text-right tabular-nums">{row.calls ? row.avgLatencyMs : "-"}</td>
            <td className="text-right tabular-nums">{row.calls ? row.p50LatencyMs : "-"}</td>
            <td className="text-right tabular-nums">{row.calls ? row.p95LatencyMs : "-"}</td>
            <td className="text-right tabular-nums">
              {row.promptTokens}/{row.completionTokens}
            </td>
            <td className="text-right tabular-nums">{formatCost(row.costUsd)}</td>
            <td className="text-xs">
              {Object.entries(row.errorTypes || {})
                .map(([type, count]) => `${type} (${count})`)
                .join(", ") || "-"}
            </td>
          </tr>
        ))}
        {rows.length === 0 && (
          <tr>
            <td colSpan={12} className="text-center text-base-content/50 py-6">
              {emptyMessage}
            </td>
          </tr>
        )}
      </tbody>
    </table>
  </div>
);

const CurrentModelCard = ({ model, range }) => {
  const status = model.role === "judge"
    ? "Evals only, not logged here"
    : model.calls === 0
      ? "No calls yet"
      : model.lastCallSuccess
        ? "Working"
        : "Failing";
  const title = model.role[0].toUpperCase() + model.role.slice(1);

  return (
    <div className="rounded-2xl bg-base-200 border border-base-300 p-4">
      <p className="text-xs text-base-content/50">{title}</p>
      <p className="mt-1 font-mono text-xs break-all">{model.provider}/{model.model}</p>
      <p className="mt-3 text-sm font-semibold">{status}</p>
      {model.role !== "judge" && model.calls > 0 && (
        <div className="mt-2 space-y-1 text-xs text-base-content/60">
          <p>{model.calls} calls · {formatPct(model.successRate)} success in {range}</p>
          <p>Last success: {model.lastSuccess ? new Date(model.lastSuccess).toLocaleString() : "Never"}</p>
          <p>
            Last failure: {model.lastFailure ? new Date(model.lastFailure).toLocaleString() : "Never"}
            {model.lastErrorType ? ` · ${model.lastErrorType}` : ""}
          </p>
        </div>
      )}
    </div>
  );
};

const AdminStatsPage = () => {
  const [days, setDays] = useState(7);
  const { data, isLoading, error } = useQuery({
    queryKey: ["llmStats", days],
    queryFn: () => getLlmStats(days),
    retry: false,
  });

  if (isLoading) return <PageLoader />;

  if (error?.response?.status === 403) {
    return (
      <div className="flex flex-col items-center justify-center py-24 gap-3 text-center">
        <ShieldAlertIcon className="size-10 text-base-content/30" />
        <h2 className="text-lg font-semibold">Admins only</h2>
        <p className="text-sm text-base-content/50 max-w-sm">
          Your account isn't on the admin list. Set <code>ADMIN_EMAILS</code> on the backend to
          include your email to access LLM stats.
        </p>
      </div>
    );
  }

  if (error || !data) {
    return (
      <div className="flex items-center justify-center py-24">
        <p className="text-sm text-error">Failed to load LLM stats. Please try again.</p>
      </div>
    );
  }

  const { totals, currentModels, byFeatureModel, daily, recentFailures } = data;
  const currentRows = byFeatureModel.filter((row) => row.status !== "retired");
  const retiredRows = byFeatureModel.filter((row) => row.status === "retired");
  const rangeLabel = RANGES.find((range) => range.days === days)?.label || `${days} days`;
  const dailyTitle = days === 1 ? "Daily volume (24 hours)" : `Daily volume (${days} days)`;

  return (
    <div className="p-4 sm:p-6 lg:p-8 flex flex-col gap-6 max-w-5xl">
      <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">LLM observability</h1>
          <p className="text-sm text-base-content/50 mt-0.5">
            Model calls and cache hits in the selected range.
          </p>
        </div>
        <label className="flex items-center gap-2 text-sm">
          <span>Range</span>
          <select
            className="select select-bordered select-sm"
            value={days}
            onChange={(event) => setDays(Number(event.target.value))}
          >
            {RANGES.map((range) => (
              <option key={range.days} value={range.days}>{range.label}</option>
            ))}
          </select>
        </label>
      </div>

      <section aria-labelledby="current-setup-title">
        <h2 id="current-setup-title" className="text-sm font-semibold mb-3">Current setup</h2>
        <div className="grid gap-3 md:grid-cols-3">
          {currentModels.map((model) => (
            <CurrentModelCard key={model.role} model={model} range={rangeLabel} />
          ))}
        </div>
      </section>

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <StatTile icon={ActivityIcon} label="Model calls" value={totals.calls} />
        <StatTile icon={CoinsIcon} label="Estimated cost" value={formatCost(totals.costUsd)} />
        <StatTile icon={DatabaseZapIcon} label="Cache-hit rate" value={formatPct(totals.cacheHitRate)} />
        <StatTile icon={ShieldAlertIcon} label="Fallbacks / failures" value={`${totals.fallbacks} / ${totals.failures}`} />
      </div>

      <p className="text-xs text-base-content/60">
        Eval and health-check calls are not included in dashboard stats.
      </p>

      <div className="rounded-2xl bg-base-200 border border-base-300 p-5">
        <h2 className="text-sm font-semibold mb-3">Recent failures ({rangeLabel})</h2>
        <div className="overflow-x-auto">
          <table className="table table-sm">
            <thead>
              <tr>
                <th>Provider</th>
                <th>Model</th>
                <th>Error type</th>
                <th className="text-right">Count</th>
                <th className="text-right">Latest time</th>
              </tr>
            </thead>
            <tbody>
              {recentFailures.map((row) => (
                <tr key={`${row.provider}-${row.model}-${row.errorType}`}>
                  <td>{row.provider}</td>
                  <td className="font-mono text-xs">{row.model}</td>
                  <td>{row.errorType}</td>
                  <td className="text-right tabular-nums">{row.count}</td>
                  <td className="text-right tabular-nums">
                    {new Date(row.latestAt).toLocaleString()}
                  </td>
                </tr>
              ))}
              {recentFailures.length === 0 && (
                <tr>
                  <td colSpan={5} className="text-center text-base-content/50 py-6">
                    No failures in this range.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      <div className="rounded-2xl bg-base-200 border border-base-300 p-5">
        <h2 className="text-sm font-semibold mb-3">Current models by feature ({rangeLabel})</h2>
        <ModelTable rows={currentRows} emptyMessage={`No current model calls in the last ${rangeLabel}.`} />
      </div>

      <details className="rounded-2xl bg-base-200 border border-base-300 p-5">
        <summary className="cursor-pointer text-sm font-semibold">
          Retired models ({retiredRows.length})
        </summary>
        <div className="mt-3">
          <ModelTable rows={retiredRows} emptyMessage={`No retired model calls in the last ${rangeLabel}.`} />
        </div>
      </details>

      <div className="rounded-2xl bg-base-200 border border-base-300 p-5">
        <h2 className="text-sm font-semibold mb-3">{dailyTitle}</h2>
        <div className="overflow-x-auto">
          <table className="table table-sm">
            <thead>
              <tr>
                <th>Date</th>
                <th className="text-right">Calls</th>
                <th className="text-right">Failures</th>
                <th className="text-right">Cost</th>
              </tr>
            </thead>
            <tbody>
              {daily.map((day) => (
                <tr key={day.date}>
                  <td className="tabular-nums">{day.date}</td>
                  <td className="text-right tabular-nums">{day.calls}</td>
                  <td className="text-right tabular-nums">{day.failures}</td>
                  <td className="text-right tabular-nums">{formatCost(day.costUsd)}</td>
                </tr>
              ))}
              {daily.length === 0 && (
                <tr>
                  <td colSpan={4} className="text-center text-base-content/50 py-6">
                    Nothing in the last {rangeLabel}.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};

export default AdminStatsPage;
