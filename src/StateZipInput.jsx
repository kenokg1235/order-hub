import React from "react";
import { US_STATES, stateFromZip } from "../server/us-states.js";

const cap = (s) => s.replace(/\b[a-z]/g, (c) => c.toUpperCase()).replace(" Of ", " of ");
const OPTIONS = Object.entries(US_STATES).map(([code, name]) => [code, cap(name)]).sort((a, b) => a[1].localeCompare(b[1]));

// Lỗi của cặp bang + zip ("" = hợp lệ). Zip được để trống, nhưng đã nhập thì phải đủ 5 số.
export function stateZipError({ state, zip }) {
  if (!state) return "Hãy chọn Bang.";
  if (zip && !/^\d{5}$/.test(zip)) return "Zip code phải đủ 5 số.";
  return "";
}

// Ô nhập Bang + Zip code của Mỹ. Nhập đủ 5 số zip mà chưa chọn bang → tự chọn bang theo zip.
export default function StateZipInput({ value, onChange, onEnter }) {
  const { state, zip } = value;
  const zipState = zip.length === 5 ? stateFromZip(zip) : "";
  function setZip(raw) {
    const z = raw.replace(/\D/g, "").slice(0, 5);
    onChange({ state: state || (z.length === 5 ? stateFromZip(z) : ""), zip: z });
  }
  return (
    <div>
      <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
        <select className="input" style={{ width: 220 }} value={state} aria-label="Bang"
          onChange={(e) => onChange({ state: e.target.value, zip })}>
          <option value="">— Chọn bang —</option>
          {OPTIONS.map(([code, name]) => <option key={code} value={code}>{code} - {name}</option>)}
        </select>
        <input className="input" style={{ width: 130 }} value={zip} inputMode="numeric" placeholder="Zip (5 số)" aria-label="Zip code"
          onChange={(e) => setZip(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") onEnter?.(); }} />
      </div>
      {state && zipState && zipState !== state && (
        <div style={{ color: "var(--red)", fontSize: 12, marginTop: 4 }}>⚠ Zip {zip} thuộc bang {zipState}, không phải {state} — kiểm tra lại.</div>
      )}
    </div>
  );
}
