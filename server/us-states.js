// Bang + dải zip của Mỹ — dùng chung cho server và giao diện (src/StateZipInput.jsx).
export const US_STATES = { AL:"alabama", AK:"alaska", AZ:"arizona", AR:"arkansas", CA:"california", CO:"colorado", CT:"connecticut",
  DE:"delaware", DC:"district of columbia", FL:"florida", GA:"georgia", HI:"hawaii", ID:"idaho", IL:"illinois", IN:"indiana",
  IA:"iowa", KS:"kansas", KY:"kentucky", LA:"louisiana", ME:"maine", MD:"maryland", MA:"massachusetts", MI:"michigan",
  MN:"minnesota", MS:"mississippi", MO:"missouri", MT:"montana", NE:"nebraska", NV:"nevada", NH:"new hampshire",
  NJ:"new jersey", NM:"new mexico", NY:"new york", NC:"north carolina", ND:"north dakota", OH:"ohio", OK:"oklahoma",
  OR:"oregon", PA:"pennsylvania", RI:"rhode island", SC:"south carolina", SD:"south dakota", TN:"tennessee", TX:"texas",
  UT:"utah", VT:"vermont", VA:"virginia", WA:"washington", WV:"west virginia", WI:"wisconsin", WY:"wyoming" };
// 3 số đầu zip → bang (USPS). Ngoại lệ đặt TRƯỚC dải lớn: 733 TX (trong dải OK), 201 VA (trong DC), 055 MA (trong VT), 005 NY.
const ZIP3_RANGES = [[5,5,"NY"],[733,733,"TX"],[885,885,"TX"],[201,201,"VA"],[55,55,"MA"],[569,569,"DC"],
  [10,27,"MA"],[28,29,"RI"],[30,38,"NH"],[39,49,"ME"],[50,59,"VT"],[60,69,"CT"],[70,89,"NJ"],[100,149,"NY"],[150,196,"PA"],
  [197,199,"DE"],[200,205,"DC"],[206,219,"MD"],[220,246,"VA"],[247,268,"WV"],[270,289,"NC"],[290,299,"SC"],[300,319,"GA"],
  [398,399,"GA"],[320,349,"FL"],[350,369,"AL"],[370,385,"TN"],[386,397,"MS"],[400,427,"KY"],[430,459,"OH"],[460,479,"IN"],
  [480,499,"MI"],[500,528,"IA"],[530,549,"WI"],[550,567,"MN"],[570,577,"SD"],[580,588,"ND"],[590,599,"MT"],[600,629,"IL"],
  [630,658,"MO"],[660,679,"KS"],[680,693,"NE"],[700,714,"LA"],[716,729,"AR"],[730,749,"OK"],[750,799,"TX"],[800,816,"CO"],
  [820,831,"WY"],[832,838,"ID"],[840,847,"UT"],[850,865,"AZ"],[870,884,"NM"],[889,898,"NV"],[900,961,"CA"],[967,968,"HI"],
  [970,979,"OR"],[980,994,"WA"],[995,999,"AK"]];
export function stateFromZip(zip) {
  const p = Number(String(zip).slice(0, 3));
  const hit = ZIP3_RANGES.find(([a, b]) => p >= a && p <= b);
  return hit ? hit[2] : "";
}

// Tên bang đầy đủ: "AL" → "Alabama", "DC" → "District of Columbia".
export const stateName = (code) => (US_STATES[code] || "").replace(/\b[a-z]/g, (c) => c.toUpperCase()).replace(" Of ", " of ");
export const stateZipText = ({ state, zip }) => [stateName(state), zip].filter(Boolean).join(" ");
// Yêu cầu đã lưu dạng tắt "AL 36571" → hiện "Alabama 36571"; nội dung khác giữ nguyên.
export function expandStateZip(text) {
  const m = String(text || "").trim().match(/^([A-Za-z]{2}) (\d{5})$/), code = m && m[1].toUpperCase();
  return m && Object.hasOwn(US_STATES, code) ? stateZipText({ state: code, zip: m[2] }) : text;
}

// Đọc CHẶT ô Bang + Zip: chỉ nhận đúng form (mã 2 chữ hoặc tên bang + zip 5 số), có chữ thừa → báo lỗi.
// BẮT BUỘC đủ cả bang lẫn zip. Zip+4 (78253-1234) → lấy 5 số đầu.
export function readStateZip(text) {
  const bad = (error) => ({ state: "", zip: "", error });
  const t = String(text || "").trim().toLowerCase().replace(/[\s,.;:|/_-]+/g, " ").trim();
  if (!t) return bad("Hãy nhập Bang + Zip code.");
  const m = t.match(/^([a-z ]*?) ?(?:(\d+)(?: (\d{4}))?)?$/);
  if (!m) return bad("Sai form — chỉ nhập Bang + Zip, vd: TX 78253. Yêu cầu khác ghi vào Note.");
  const name = m[1].trim(); const zip = m[2] || "";
  if (zip && zip.length !== 5) return bad("Zip code phải đủ 5 số.");
  if (!name) return bad("Thiếu bang — phải có đủ Bang + Zip, vd: TX 78253.");
  const codeOf = (n) => Object.hasOwn(US_STATES, n.toUpperCase()) ? n.toUpperCase()
    : (Object.entries(US_STATES).find(([, full]) => full === n) || [])[0];
  let state = codeOf(name);
  if (!state) {   // "Mississippi MS" — ghi cả tên lẫn mã của CÙNG một bang
    const w = name.split(" "), a = codeOf(w.slice(0, -1).join(" ")), b = codeOf(w[w.length - 1]);
    if (a && a === b) state = a;
  }
  if (!state) return bad("Sai tên bang — viết tắt (TX) hoặc đầy đủ (Texas), đúng chính tả. Yêu cầu khác ghi vào Note.");
  if (!zip) return bad(`Thiếu zip code — phải có đủ Bang + Zip, vd: ${state} 12345.`);
  return { state, zip, error: "" };
}
