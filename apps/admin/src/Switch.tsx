// Box 0.42.3: one on/off setting as a row: what it is (and a line under it), the switch on the
// right. The admin's lists of switches (caption TVs, app approvals, mics) all use this, so a
// long list reads the same everywhere and every switch is a finger-sized target on the iPad.

import type { ReactNode } from "react";

export function SwitchRow({ label, sub, checked, disabled, onChange, children }: { label: ReactNode; sub?: ReactNode; checked: boolean; disabled?: boolean; onChange: (on: boolean) => void; children?: ReactNode }) {
  return (
    <div className="row switch-row">
      <div className="switch-text">
        <b>{label}</b>
        {sub && <small>{sub}</small>}
      </div>
      {children}
      <Switch checked={checked} disabled={disabled} onChange={onChange} label={typeof label === "string" ? label : undefined} />
    </div>
  );
}

export function Switch({ checked, disabled, onChange, label }: { checked: boolean; disabled?: boolean; onChange: (on: boolean) => void; label?: string }) {
  return (
    <label className="toggle" title={checked ? "On" : "Off"}>
      <input type="checkbox" role="switch" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} aria-label={label ? `${label}: ${checked ? "on" : "off"}` : undefined} />
      <span aria-hidden="true" />
    </label>
  );
}
