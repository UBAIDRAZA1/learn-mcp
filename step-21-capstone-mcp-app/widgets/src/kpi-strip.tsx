import React from "react";

export interface KpiCardItem {
  label: string;
  value: string | number;
  hint?: string;
}

export function KpiStrip({ items }: { items: readonly KpiCardItem[] }) {
  return (
    <div className="sr-kpis">
      {items.map((item) => (
        <div key={item.label} className="sr-kpi">
          <div className="sr-kpi-label">{item.label}</div>
          <div className="sr-kpi-val">{item.value}</div>
          {item.hint ? <div className="sr-sub">{item.hint}</div> : null}
        </div>
      ))}
    </div>
  );
}
