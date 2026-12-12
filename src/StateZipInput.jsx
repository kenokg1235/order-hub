import React from "react";
import { stateFromZip, readStateZip, stateName, stateZipText } from "../server/us-states.js";

// 1 ô gõ / dán Bang + Zip code của Mỹ: "TX 78253", "Texas 78253", "TX, 78253-1234"… Rời ô → tự đưa về dạng chuẩn "Texas 78253".
// savedValue = giá trị đang lưu: chưa sửa gì thì không báo lỗi (yêu cầu cũ có thể thiếu zip).
// value = chữ trong ô; nơi dùng gọi readStateZip(value) để lấy { state, zip, error }.
export default function StateZipInput({ value, savedValue, onChange, onEnter }) {
  const p = readStateZip(value);
  const zipState = p.zip ? stateFromZip(p.zip) : "";
  const mismatch = !p.error && zipState && zipState !== p.state;
  return (
    <div>
      <input className="input" style={{ width: 260 }} value={value} placeholder="Dán vào đây, vd: Texas 78253" aria-label="Bang + Zip code"
        onChange={(e) => onChange(e.target.value)}
        onBlur={() => { if (!p.error && stateZipText(p) !== value) onChange(stateZipText(p)); }}
        onKeyDown={(e) => { if (e.key === "Enter") onEnter?.(); }} />
      {value.trim() !== "" && value !== savedValue && (
        <div style={{ color: p.error || mismatch ? "var(--red)" : "var(--green)", fontSize: 12, marginTop: 4, maxWidth: 260 }}>
          {p.error ? `✕ ${p.error}`
            : mismatch ? `⚠ Zip ${p.zip} thuộc bang ${stateName(zipState)}, không phải ${stateName(p.state)} — kiểm tra lại.`
            : `✓ ${stateName(p.state)} · ${p.zip}`}
        </div>
      )}
    </div>
  );
}
