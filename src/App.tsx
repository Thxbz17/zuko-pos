import { useState, useEffect, useMemo, useCallback, useRef } from "react";

// ─── Inject mobile-safe viewport meta & global CSS ────────────────────────────
function injectMobileMeta() {
  let vp = document.querySelector('meta[name="viewport"]') as HTMLMetaElement | null;
  if (!vp) { vp = document.createElement("meta"); vp.name = "viewport"; document.head.appendChild(vp); }
  vp.content = "width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no";
  const id = "zuko-global-style";
  if (!document.getElementById(id)) {
    const s = document.createElement("style");
    s.id = id;
    s.textContent = `
      *, *::before, *::after { box-sizing: border-box; }
      html, body { margin: 0; padding: 0; overscroll-behavior: none; }
      body { -webkit-tap-highlight-color: transparent; -webkit-touch-callout: none; }
      input, select, textarea, button { font-size: 16px !important; }
      ::-webkit-scrollbar { width: 0; height: 0; }
    `;
    document.head.appendChild(s);
  }
}
injectMobileMeta();

// ─── Types ────────────────────────────────────────────────────────────────────

type Role = "admin" | "cashier";
type Theme = "light" | "dark";
type View = "pos" | "dashboard" | "reports" | "settings";

// pin stores a SHA-256 hash — never the raw PIN
type User = { id: number; name: string; pin: string; role: Role };
type Category = { id: number; name: string };
type Product = { id: number; name: string; price: number; stock: number; lowStockThreshold: number; categoryId: number | null };
type CartItem = { product: Product; quantity: number; discountPct: number };

type Transaction = {
  id: string;
  items: CartItem[];
  subtotal: number;
  discountTotal: number;
  total: number;
  date: string;
  time: string;
  cashierId: number;
  cashierName: string;
  voided: boolean;
  refunded?: boolean;
  note?: string;           // sale note
  paymentMethod?: string;  // cash / card / eft
  shiftId?: string;        // links tx to a shift
};

type Shift = {
  id: string;
  cashierId: number;
  cashierName: string;
  startTime: string;
  startDate: string;
  endTime?: string;
  endDate?: string;
  open: boolean;
};

type ParkedCart = {
  id: string;
  label: string;     // e.g. "Table 4", "Customer A"
  items: CartItem[];
  savedAt: string;
};

// ─── Storage ──────────────────────────────────────────────────────────────────

const SK = {
  users: "zuko_users", categories: "zuko_categories", products: "zuko_products",
  transactions: "zuko_transactions", theme: "zuko_theme", bizName: "zuko_bizname",
  cart: "zuko_cart", shifts: "zuko_shifts", parked: "zuko_parked",
};

// Dev PIN is never stored in source. The .env file holds a SHA-256 hash of
// the PIN. Comparison is async — entered PIN is hashed at runtime and compared
// against the hash. Even if someone reads the source or .env, they cannot
// reverse a SHA-256 hash to recover the original PIN.
const DEV_PIN_HASH = (import.meta.env.VITE_DEV_PIN_HASH as string) ?? "";
const DEV_SECRET_TAP_COUNT = Number(import.meta.env.VITE_DEV_TAP_COUNT ?? 7);

async function hashPin(pin: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(pin));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function checkDevPin(pin: string): Promise<boolean> {
  if (!DEV_PIN_HASH) return false;
  return (await hashPin(pin)) === DEV_PIN_HASH;
}

// PINs stored as SHA-256 hashes. Plain values for reference (never in code):
//   Admin   PIN: 0000  →  9af15b336e6a9619928537df30b2e6a2376569fcf9d7e773eccede65606529a0
//   Cashier PIN: 1234  →  03ac674216f3e15c761ee1a5e255f067953623c8b388b4459e13f978d7c846f4
const DEFAULT_USERS: User[] = [
  { id: 1, name: "Admin",   pin: "9af15b336e6a9619928537df30b2e6a2376569fcf9d7e773eccede65606529a0", role: "admin" },
  { id: 2, name: "Cashier", pin: "03ac674216f3e15c761ee1a5e255f067953623c8b388b4459e13f978d7c846f4", role: "cashier" },
];
const DEFAULT_CATEGORIES: Category[] = [{ id: 1, name: "Drinks" }, { id: 2, name: "Food" }, { id: 3, name: "Snacks" }];
const DEFAULT_PRODUCTS: Product[] = [
  { id: 1, name: "Coke", price: 15, stock: 10, lowStockThreshold: 3, categoryId: 1 },
  { id: 2, name: "Water", price: 8, stock: 30, lowStockThreshold: 5, categoryId: 1 },
  { id: 3, name: "Juice", price: 25, stock: 12, lowStockThreshold: 3, categoryId: 1 },
  { id: 4, name: "Coffee", price: 30, stock: 7, lowStockThreshold: 2, categoryId: 1 },
  { id: 5, name: "Bread", price: 12, stock: 5, lowStockThreshold: 2, categoryId: 2 },
  { id: 6, name: "Milk", price: 18, stock: 8, lowStockThreshold: 2, categoryId: 2 },
  { id: 7, name: "Chips", price: 10, stock: 20, lowStockThreshold: 5, categoryId: 3 },
  { id: 8, name: "Chocolate", price: 20, stock: 15, lowStockThreshold: 3, categoryId: 3 },
];

const genId = () => `${Date.now()}-${Math.floor(Math.random() * 9000 + 1000)}`;
const today = () => new Date().toISOString().split("T")[0];
const timeNow = () => new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
const fmtR = (n: number) => `R${n.toFixed(2)}`;

function load<T>(key: string, fallback: T): T {
  try { const v = localStorage.getItem(key); return v ? (JSON.parse(v) as T) : fallback; } catch { return fallback; }
}
const persist = (key: string, value: unknown) => localStorage.setItem(key, JSON.stringify(value));

// ─── Theme ────────────────────────────────────────────────────────────────────

function tok(theme: Theme) {
  const d = theme === "dark";
  return {
    bg: d ? "#0f0f0f" : "#f4f5f7",
    surface: d ? "#1a1a1a" : "#ffffff",
    surfaceAlt: d ? "#242424" : "#f8f9fa",
    border: d ? "#2e2e2e" : "#e5e7eb",
    text: d ? "#f0f0f0" : "#111111",
    textMuted: d ? "#888888" : "#6b7280",
    textFaint: d ? "#555555" : "#9ca3af",
    accent: "#185FA5",
    dangerBg: d ? "#2d1010" : "#FCEBEB",
    dangerText: d ? "#f87171" : "#A32D2D",
    successBg: d ? "#0a2e25" : "#E1F5EE",
    successText: d ? "#34d399" : "#0F6E56",
    warningBg: d ? "#2d1f06" : "#FAEEDA",
    warningText: d ? "#fbbf24" : "#854F0B",
    devBg: d ? "#1a1025" : "#f0ebff",
    devText: d ? "#c084fc" : "#7c3aed",
    devBorder: d ? "#4c1d95" : "#ddd6fe",
    parkBg: d ? "#0a1a2e" : "#e6f1fb",
    parkText: d ? "#60a5fa" : "#0C447C",
    parkBorder: d ? "#1e3a5f" : "#b5d4f4",
  };
}
type T = ReturnType<typeof tok>;

const ss = (t: T) => ({
  input: { width: "100%", border: `1px solid ${t.border}`, borderRadius: 8, padding: "10px 12px", fontSize: 16, fontFamily: "inherit", background: t.surface, color: t.text, boxSizing: "border-box", WebkitAppearance: "none", appearance: "none" } as React.CSSProperties,
  label: { fontSize: 13, color: t.textMuted, display: "block", marginBottom: 4 } as React.CSSProperties,
  btnP: { padding: "11px 18px", borderRadius: 10, border: "none", background: t.accent, color: "#fff", fontSize: 15, fontWeight: 600, cursor: "pointer", fontFamily: "inherit" } as React.CSSProperties,
  btnS: { padding: "11px 18px", borderRadius: 10, border: `1px solid ${t.border}`, background: t.surface, color: t.text, fontSize: 15, cursor: "pointer", fontFamily: "inherit" } as React.CSSProperties,
  btnD: { padding: "8px 14px", borderRadius: 10, border: `1px solid ${t.dangerText}`, background: "transparent", color: t.dangerText, fontSize: 13, cursor: "pointer", fontFamily: "inherit" } as React.CSSProperties,
  card: { background: t.surface, border: `1px solid ${t.border}`, borderRadius: 14, padding: 16 } as React.CSSProperties,
  row: { display: "flex", alignItems: "center", justifyContent: "space-between", padding: "12px 0", borderBottom: `1px solid ${t.border}` } as React.CSSProperties,
});

// ─── Receipt PDF ──────────────────────────────────────────────────────────────

function generateReceiptHtml(tx: Transaction, bizName: string): string {
  const itemRows = tx.items.map((i) => {
    const lineTotal = i.product.price * i.quantity * (1 - i.discountPct / 100);
    const unitPrice = i.product.price * (1 - i.discountPct / 100);
    const discNote = i.discountPct > 0 ? `<span style="color:#777;font-size:10px"> (-${i.discountPct}%)</span>` : "";
    return `<tr>
      <td style="padding:3px 2px;font-size:12px">${i.product.name}${discNote}</td>
      <td style="padding:3px 2px;text-align:center;font-size:12px">${i.quantity}</td>
      <td style="padding:3px 2px;text-align:right;font-size:11px;color:#666">R${unitPrice.toFixed(2)}</td>
      <td style="padding:3px 2px;text-align:right;font-size:12px;font-weight:600">R${lineTotal.toFixed(2)}</td>
    </tr>`;
  }).join("");
  const discountRow = tx.discountTotal > 0
    ? `<tr><td colspan="3" style="padding:2px;font-size:11px">Discount</td><td style="padding:2px;text-align:right;font-size:11px;color:#0F6E56">-R${tx.discountTotal.toFixed(2)}</td></tr>`
    : "";
  const name = bizName && bizName.trim() ? bizName.trim() : "";
  const statusBanner = (tx.refunded ? `<div style="background:#FCEBEB;color:#A32D2D;text-align:center;font-weight:700;font-size:12px;padding:4px;margin-bottom:6px;border-radius:4px">REFUNDED</div>` : tx.voided ? `<div style="background:#FCEBEB;color:#A32D2D;text-align:center;font-weight:700;font-size:12px;padding:4px;margin-bottom:6px;border-radius:4px">VOIDED</div>` : "");
  const noteRow = tx.note ? `<div style="font-size:10px;color:#555;text-align:center;margin-top:3px">Note: ${tx.note}</div>` : "";
  const payRow = tx.paymentMethod ? `<div style="font-size:10px;color:#555;text-align:center;margin-top:2px">Payment: ${tx.paymentMethod}</div>` : "";

  return `<!DOCTYPE html><html><head><meta charset="utf-8"/><meta name="viewport" content="width=272"/>
<title>Receipt - ZukoPOS${name ? ` — ${name}` : ""}</title>
<style>
  @page { size: 72mm auto; margin: 4mm; }
  @media print { body { width: 72mm; } }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { font-family: 'Courier New', Courier, monospace; font-size: 12px; width: 272px; margin: 0 auto; padding: 8px 4px; color: #111; background: #fff; }
  .header { text-align: center; margin-bottom: 8px; }
  .biz-name { font-size: 18px; font-weight: 900; letter-spacing: -0.5px; color: #111; }
  .meta { text-align: center; font-size: 10px; color: #555; margin: 6px 0; line-height: 1.6; }
  .divider { border: none; border-top: 1px dashed #aaa; margin: 6px 0; }
  table { width: 100%; border-collapse: collapse; }
  thead th { font-size: 10px; color: #777; padding: 2px; border-bottom: 1px solid #ddd; }
  thead th:nth-child(1) { text-align: left; }
  thead th:nth-child(2),thead th:nth-child(3) { text-align: center; }
  thead th:nth-child(4) { text-align: right; }
  .totals-table td { padding: 3px 2px; font-size: 12px; }
  .total-row td { font-size: 15px; font-weight: 900; padding-top: 6px; border-top: 1px solid #ccc; }
  .footer { text-align: center; font-size: 10px; color: #777; margin-top: 10px; line-height: 1.7; }
  .receipt-no { font-size: 10px; font-weight: 700; letter-spacing: 1px; color: #999; }
</style></head><body>
${statusBanner}
<div class="header"><div class="biz-name">ZukoPOS${name ? ` — ${name}` : ""}</div></div>
<div class="meta">
  <div class="receipt-no">RECEIPT #${tx.id.split("-")[0].toUpperCase()}</div>
  <div>${tx.date} &nbsp;|&nbsp; ${tx.time}</div>
  <div>Cashier: <strong>${tx.cashierName}</strong></div>
  ${noteRow}${payRow}
</div>
<hr class="divider"/>
<table><thead><tr><th>Item</th><th>Qty</th><th>Unit</th><th style="text-align:right">Total</th></tr></thead>
<tbody>${itemRows}</tbody></table>
<hr class="divider"/>
<table class="totals-table">
  <tr><td colspan="3">Subtotal</td><td style="text-align:right">R${tx.subtotal.toFixed(2)}</td></tr>
  ${discountRow}
  <tr class="total-row"><td colspan="3"><strong>TOTAL</strong></td><td style="text-align:right"><strong>R${tx.total.toFixed(2)}</strong></td></tr>
</table>
<hr class="divider"/>
<div class="footer"><div>Thank you for your purchase!</div><div style="margin-top:2px;font-weight:700">ZukoPOS${name ? ` — ${name}` : ""}</div></div>
</body></html>`;
}

function exportReceiptPDF(tx: Transaction, bizName: string) {
  const blob = new Blob([generateReceiptHtml(tx, bizName)], { type: "text/html;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a"); a.href = url; a.target = "_blank"; a.rel = "noopener";
  document.body.appendChild(a); a.click(); document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

function whatsappReceipt(tx: Transaction, bizName: string) {
  const name = bizName && bizName.trim() ? bizName.trim() : "";
  const header = name ? `ZukoPOS — ${name}` : "ZukoPOS";
  const lines = tx.items.map((i) => {
    const lineTotal = i.product.price * i.quantity * (1 - i.discountPct / 100);
    return `• ${i.product.name}${i.discountPct > 0 ? ` (-${i.discountPct}%)` : ""}\n  Qty: ${i.quantity}  |  R${lineTotal.toFixed(2)}`;
  }).join("\n");
  const extras = [
    tx.discountTotal > 0 ? `Discount: -R${tx.discountTotal.toFixed(2)}` : "",
    tx.note ? `Note: ${tx.note}` : "",
    tx.paymentMethod ? `Payment: ${tx.paymentMethod}` : "",
    tx.refunded ? "⚠️ REFUNDED" : tx.voided ? "⚠️ VOIDED" : "",
  ].filter(Boolean).join("\n");
  const msg = `*${header}*\nReceipt #${tx.id.split("-")[0].toUpperCase()}\n${tx.date} ${tx.time}\nCashier: ${tx.cashierName}\n\n${lines}${extras ? `\n\n${extras}` : ""}\n\n*TOTAL: R${tx.total.toFixed(2)}*\n\nThank you for your purchase!`;
  window.open(`https://wa.me/?text=${encodeURIComponent(msg)}`, "_blank");
}

// ─── CSV Export ───────────────────────────────────────────────────────────────

function exportCSV(transactions: Transaction[]) {
  const headers = ["Receipt #", "Date", "Time", "Cashier", "Items", "Subtotal", "Discount", "Total", "Payment", "Note", "Status"];
  const rows = transactions.map((tx) => [
    tx.id.split("-")[0].toUpperCase(),
    tx.date,
    tx.time,
    tx.cashierName,
    tx.items.map(i => `${i.product.name} x${i.quantity}`).join(" | "),
    tx.subtotal.toFixed(2),
    tx.discountTotal.toFixed(2),
    tx.total.toFixed(2),
    tx.paymentMethod || "cash",
    tx.note || "",
    tx.refunded ? "Refunded" : tx.voided ? "Voided" : "Completed",
  ]);
  const csv = [headers, ...rows].map(r => r.map(v => `"${String(v).replace(/"/g, '""')}"`).join(",")).join("\n");
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url; a.download = `ZukoPOS_sales_${today()}.csv`;
  document.body.appendChild(a); a.click(); document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

// ─── SVG Line Chart ───────────────────────────────────────────────────────────

function LineChart({ data, t }: { data: [string, number][]; t: T }) {
  const W = 600; const H = 110;
  const PAD = { top: 18, bottom: 24, left: 48, right: 12 };
  const iW = W - PAD.left - PAD.right; const iH = H - PAD.top - PAD.bottom;
  const maxVal = Math.max(...data.map(([, v]) => v), 1);
  const pts = data.map(([, v], i) => {
    const x = PAD.left + (data.length === 1 ? iW / 2 : (i / (data.length - 1)) * iW);
    const y = PAD.top + iH - (v / maxVal) * iH;
    return [x, y] as [number, number];
  });
  function smoothPath(points: [number, number][]): string {
    if (points.length === 1) { const [x, y] = points[0]; return `M ${x} ${y}`; }
    let d = `M ${points[0][0]} ${points[0][1]}`;
    for (let i = 0; i < points.length - 1; i++) {
      const [x0, y0] = points[i]; const [x1, y1] = points[i + 1];
      const cpx = (x0 + x1) / 2;
      d += ` C ${cpx} ${y0}, ${cpx} ${y1}, ${x1} ${y1}`;
    }
    return d;
  }
  const linePath = smoothPath(pts);
  const areaPath = `${linePath} L ${pts[pts.length-1][0]} ${PAD.top+iH} L ${pts[0][0]} ${PAD.top+iH} Z`;
  const xStep = Math.max(1, Math.floor(data.length / 6));
  const areaFill = t.bg === "#0f0f0f" ? "rgba(24,95,165,0.18)" : "rgba(24,95,165,0.10)";
  return (
    <svg viewBox={`0 0 ${W} ${H}`} width="100%" height={H} style={{ display: "block", overflow: "visible" }}>
      {[0, 0.5, 1].map((r) => { const y = PAD.top + iH * (1 - r); return <line key={r} x1={PAD.left} y1={y} x2={W - PAD.right} y2={y} stroke={t.border} strokeWidth={0.8} strokeDasharray="3 3" />; })}
      <path d={areaPath} fill={areaFill} />
      <path d={linePath} fill="none" stroke="#185FA5" strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round" />
      {pts.map(([x, y], i) => <circle key={i} cx={x} cy={y} r={3.5} fill="#185FA5" stroke={t.surface} strokeWidth={1.5} />)}
      <text x={PAD.left - 5} y={PAD.top + iH + 4} textAnchor="end" fontSize={9} fill={t.textFaint}>0</text>
      <text x={PAD.left - 5} y={PAD.top + 4} textAnchor="end" fontSize={9} fill={t.textFaint}>{fmtR(maxVal)}</text>
      {data.filter((_, i) => i % xStep === 0 || i === data.length - 1).map(([date]) => {
        const i = data.findIndex(([d]) => d === date);
        const [x] = pts[i] || [PAD.left, 0];
        return <text key={date} x={x} y={H - 4} textAnchor="middle" fontSize={9} fill={t.textFaint}>{date.slice(5)}</text>;
      })}
    </svg>
  );
}

// ─── Low Stock Banner ─────────────────────────────────────────────────────────

function LowStockBanner({ products, t }: { products: Product[]; t: T }) {
  const low = products.filter((p) => p.stock > 0 && p.stock <= p.lowStockThreshold);
  const out = products.filter((p) => p.stock === 0);
  if (!low.length && !out.length) return null;
  return (
    <div style={{ background: t.warningBg, border: `1px solid ${t.warningText}`, borderRadius: 10, padding: "10px 14px", marginBottom: 14, fontSize: 13, color: t.warningText }}>
      <strong>Stock alert — </strong>
      {out.length > 0 && <span>Out of stock: {out.map((p) => p.name).join(", ")}. </span>}
      {low.length > 0 && <span>Low: {low.map((p) => `${p.name} (${p.stock})`).join(", ")}.</span>}
    </div>
  );
}

// ─── PIN Pad ──────────────────────────────────────────────────────────────────

function PinPad({ title, subtitle, onSubmit, onCancel, t }: { title: string; subtitle?: string; onSubmit: (pin: string) => void; onCancel?: () => void; t: T }) {
  const [pin, setPin] = useState("");
  const ap = (d: string) => { if (pin.length < 6) setPin((p) => p + d); };
  const submit = () => { if (pin.length >= 4) { onSubmit(pin); setPin(""); } };
  return (
    <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.6)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 300, padding: 16 }}>
      <div style={{ background: t.surface, border: `1px solid ${t.border}`, borderRadius: 18, padding: 28, width: "100%", maxWidth: 320, textAlign: "center" }}>
        <div style={{ fontSize: 16, fontWeight: 600, color: t.text, marginBottom: 4 }}>{title}</div>
        {subtitle && <div style={{ fontSize: 13, color: t.textMuted, marginBottom: 14 }}>{subtitle}</div>}
        <div style={{ marginBottom: 20 }}>
          {[0,1,2,3].map((i) => <div key={i} style={{ width: 14, height: 14, borderRadius: "50%", background: i < pin.length ? t.accent : t.border, display: "inline-block", margin: "0 6px" }} />)}
        </div>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(3,1fr)", gap: 10, marginBottom: 12 }}>
          {["1","2","3","4","5","6","7","8","9"].map((d) => (
            <button key={d} onClick={() => ap(d)} style={{ height: 58, borderRadius: 12, border: `1px solid ${t.border}`, background: t.surfaceAlt, color: t.text, fontSize: 22, fontWeight: 500, cursor: "pointer", fontFamily: "inherit" }}>{d}</button>
          ))}
          {onCancel ? <button onClick={onCancel} style={{ height: 58, borderRadius: 12, border: `1px solid ${t.border}`, background: t.surfaceAlt, color: t.dangerText, fontSize: 18, cursor: "pointer", fontFamily: "inherit" }}>✕</button> : <div />}
          <button onClick={() => ap("0")} style={{ height: 58, borderRadius: 12, border: `1px solid ${t.border}`, background: t.surfaceAlt, color: t.text, fontSize: 22, fontWeight: 500, cursor: "pointer", fontFamily: "inherit" }}>0</button>
          <button onClick={() => setPin((p) => p.slice(0,-1))} style={{ height: 58, borderRadius: 12, border: `1px solid ${t.border}`, background: t.surfaceAlt, color: t.text, fontSize: 20, cursor: "pointer", fontFamily: "inherit" }}>⌫</button>
        </div>
        <button onClick={submit} style={{ width: "100%", padding: 14, borderRadius: 12, border: "none", background: t.accent, color: "#fff", fontSize: 16, fontWeight: 600, cursor: "pointer", fontFamily: "inherit" }}>Confirm</button>
      </div>
    </div>
  );
}

// ─── Modal ────────────────────────────────────────────────────────────────────

function Modal({ title, onClose, children, t, width = 400 }: { title: string; onClose: () => void; children: React.ReactNode; t: T; width?: number }) {
  return (
    <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.5)", display: "flex", alignItems: "flex-end", justifyContent: "center", zIndex: 200 }}
      onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div style={{ background: t.surface, border: `1px solid ${t.border}`, borderRadius: "18px 18px 0 0", padding: 24, width: "100%", maxWidth: width, maxHeight: "88vh", overflowY: "auto" }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 20 }}>
          <span style={{ fontSize: 16, fontWeight: 600, color: t.text }}>{title}</span>
          <button onClick={onClose} style={{ background: "none", border: "none", cursor: "pointer", fontSize: 20, color: t.textMuted, padding: 4 }}>✕</button>
        </div>
        {children}
      </div>
    </div>
  );
}

// ─── Receipt Modal ────────────────────────────────────────────────────────────

function ReceiptModal({ tx, bizName, t, onClose }: { tx: Transaction; bizName: string; t: T; onClose: () => void }) {
  const s = ss(t);
  return (
    <Modal title={`Receipt #${tx.id.split("-")[0].toUpperCase()}`} onClose={onClose} t={t}>
      <div style={{ fontSize: 13, color: t.textMuted, marginBottom: 14, display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
        <span>{tx.date} · {tx.time}</span><span>·</span>
        <span>Cashier: <strong style={{ color: t.text }}>{tx.cashierName}</strong></span>
        {tx.paymentMethod && <span style={{ background: t.surfaceAlt, borderRadius: 6, padding: "1px 7px", fontSize: 12 }}>{tx.paymentMethod}</span>}
        {tx.refunded && <span style={{ background: t.dangerBg, color: t.dangerText, fontWeight: 700, fontSize: 11, borderRadius: 4, padding: "2px 6px" }}>REFUNDED</span>}
        {tx.voided && !tx.refunded && <span style={{ background: t.dangerBg, color: t.dangerText, fontWeight: 700, fontSize: 11, borderRadius: 4, padding: "2px 6px" }}>VOIDED</span>}
      </div>
      {tx.note && <div style={{ background: t.surfaceAlt, borderRadius: 8, padding: "8px 12px", fontSize: 13, color: t.textMuted, marginBottom: 12 }}>📝 {tx.note}</div>}
      <div style={{ borderTop: `1px solid ${t.border}`, paddingTop: 10, marginBottom: 10 }}>
        <div style={{ display: "grid", gridTemplateColumns: "1fr 36px 80px", gap: "4px 8px", marginBottom: 6 }}>
          <span style={{ fontSize: 11, color: t.textFaint, fontWeight: 600 }}>ITEM</span>
          <span style={{ fontSize: 11, color: t.textFaint, fontWeight: 600, textAlign: "center" }}>QTY</span>
          <span style={{ fontSize: 11, color: t.textFaint, fontWeight: 600, textAlign: "right" }}>TOTAL</span>
        </div>
        {tx.items.map((i) => {
          const lineTotal = i.product.price * i.quantity * (1 - i.discountPct / 100);
          return (
            <div key={i.product.id} style={{ display: "grid", gridTemplateColumns: "1fr 36px 80px", gap: "4px 8px", padding: "6px 0", borderBottom: `1px solid ${t.border}` }}>
              <div>
                <div style={{ fontSize: 14, fontWeight: 600, color: t.text }}>{i.product.name}</div>
                {i.discountPct > 0 && <div style={{ fontSize: 11, color: t.successText }}>-{i.discountPct}% off</div>}
              </div>
              <div style={{ fontSize: 14, fontWeight: 700, color: t.text, textAlign: "center", alignSelf: "center" }}>{i.quantity}</div>
              <div style={{ fontSize: 14, fontWeight: 600, color: t.text, textAlign: "right", alignSelf: "center" }}>{fmtR(lineTotal)}</div>
            </div>
          );
        })}
      </div>
      <div style={{ paddingTop: 8, marginBottom: 20 }}>
        {tx.discountTotal > 0 && <div style={{ display: "flex", justifyContent: "space-between", fontSize: 13, color: t.successText, marginBottom: 6 }}><span>Discount saved</span><span>-{fmtR(tx.discountTotal)}</span></div>}
        <div style={{ display: "flex", justifyContent: "space-between", fontWeight: 700, fontSize: 18, color: t.text, borderTop: `1px solid ${t.border}`, paddingTop: 10 }}>
          <span>TOTAL</span><span>{fmtR(tx.total)}</span>
        </div>
      </div>
      <div style={{ display: "flex", gap: 8 }}>
        <button style={{ ...s.btnS, flex: 1, fontSize: 13, padding: "10px 8px" }} onClick={onClose}>Close</button>
        <button style={{ ...s.btnP, flex: 1, fontSize: 13, padding: "10px 8px" }} onClick={() => exportReceiptPDF(tx, bizName)}>Export PDF</button>
        <button style={{ flex: 1, padding: "10px 8px", borderRadius: 10, border: "none", background: "#25D366", color: "#fff", fontSize: 13, fontWeight: 600, cursor: "pointer", fontFamily: "inherit", display: "flex", alignItems: "center", justifyContent: "center" }} onClick={() => whatsappReceipt(tx, bizName)}>WhatsApp</button>
      </div>
    </Modal>
  );
}

// ─── Cashier Name Entry ───────────────────────────────────────────────────────

function CashierNameEntry({ t, onConfirm }: { t: T; onConfirm: (name: string) => void }) {
  const s = ss(t);
  const [name, setName] = useState("");
  const invalid = !name.trim() || name.trim().toLowerCase() === "cashier" || /^\d+$/.test(name.trim());
  const errorMsg = name.trim().toLowerCase() === "cashier" ? "Please enter your actual name, not the default."
    : /^\d+$/.test(name.trim()) ? "Name cannot be numbers only." : "";
  const submit = () => { if (!invalid) onConfirm(name.trim()); };
  return (
    <div style={{ minHeight: "100dvh", background: t.bg, display: "flex", alignItems: "center", justifyContent: "center", fontFamily: "Arial, sans-serif", padding: 20 }}>
      <div style={{ background: t.surface, border: `1px solid ${t.border}`, borderRadius: 18, padding: 32, width: "100%", maxWidth: 360, textAlign: "center" }}>
        <div style={{ width: 56, height: 56, borderRadius: "50%", background: t.accent, display: "flex", alignItems: "center", justifyContent: "center", color: "#fff", fontWeight: 700, fontSize: 24, margin: "0 auto 18px" }}>
          {(name.trim()[0] || "?").toUpperCase()}
        </div>
        <div style={{ fontSize: 18, fontWeight: 700, color: t.text, marginBottom: 6 }}>What's your name?</div>
        <div style={{ fontSize: 14, color: t.textMuted, marginBottom: 24 }}>Enter your real name — it will appear on receipts.</div>
        <input style={{ ...s.input, textAlign: "center", marginBottom: errorMsg ? 6 : 16, borderColor: errorMsg ? t.dangerText : undefined }} value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === "Enter" && submit()} placeholder="Your name" autoFocus />
        {errorMsg && <div style={{ fontSize: 12, color: t.dangerText, marginBottom: 12 }}>{errorMsg}</div>}
        <button onClick={submit} disabled={invalid} style={{ ...s.btnP, width: "100%", padding: 14, fontSize: 16, opacity: invalid ? 0.4 : 1 }}>Continue</button>
      </div>
    </div>
  );
}

// ─── Dev Settings ─────────────────────────────────────────────────────────────

function DevSettingsView({ users, bizName, t, onSaveUsers, onSaveBizName, onExit }: {
  users: User[]; bizName: string; t: T;
  onSaveUsers: (u: User[]) => void; onSaveBizName: (n: string) => void; onExit: () => void;
}) {
  const s = ss(t);
  const [bizInput, setBizInput] = useState(bizName);
  const [saved, setSaved] = useState<string | null>(null);
  const [pins, setPins] = useState<Record<number, string>>(Object.fromEntries(users.map((u) => [u.id, ""])));

  const savePin = (userId: number) => {
    const newPin = pins[userId];
    if (!newPin || newPin.length < 4 || !/^\d+$/.test(newPin)) { setSaved("PIN must be 4+ digits only"); return; }
    hashPin(newPin).then((hashed) => {
      onSaveUsers(users.map((u) => u.id === userId ? { ...u, pin: hashed } : u));
      setPins((prev) => ({ ...prev, [userId]: "" }));
      setSaved(`PIN updated for ${users.find(u => u.id === userId)?.name}`);
      setTimeout(() => setSaved(null), 2500);
    });
  };

  const saveBizName = () => {
    const trimmed = bizInput.trim(); if (!trimmed) return;
    onSaveBizName(trimmed); setSaved("Business name updated");
    setTimeout(() => setSaved(null), 2500);
  };

  return (
    <div style={{ minHeight: "100dvh", background: t.bg, fontFamily: "Arial, sans-serif", padding: 20 }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 24 }}>
        <div>
          <div style={{ fontSize: 11, fontWeight: 700, letterSpacing: 2, textTransform: "uppercase", color: t.devText, marginBottom: 2 }}>Developer Settings</div>
          <div style={{ fontSize: 18, fontWeight: 800, color: t.text }}>ZukoPOS Dev</div>
        </div>
        <button onClick={onExit} style={{ padding: "8px 16px", borderRadius: 10, border: `1px solid ${t.devBorder}`, background: t.devBg, color: t.devText, fontSize: 13, fontWeight: 600, cursor: "pointer", fontFamily: "inherit" }}>Exit Dev</button>
      </div>
      {saved && <div style={{ background: t.successBg, border: `1px solid ${t.successText}`, borderRadius: 10, padding: "10px 14px", marginBottom: 16, fontSize: 13, color: t.successText, fontWeight: 600 }}>✓ {saved}</div>}
      <div style={{ background: t.surface, border: `1px solid ${t.devBorder}`, borderRadius: 14, padding: 18, marginBottom: 16 }}>
        <div style={{ fontSize: 12, fontWeight: 700, letterSpacing: 1, textTransform: "uppercase", color: t.devText, marginBottom: 14 }}>Business Name</div>
        <label style={s.label}>Receipt business name</label>
        <div style={{ display: "flex", gap: 10 }}>
          <input style={{ ...s.input, flex: 1 }} value={bizInput} onChange={(e) => setBizInput(e.target.value)} placeholder="e.g. Corner Shop" />
          <button style={{ ...s.btnP, background: t.devText }} onClick={saveBizName}>Save</button>
        </div>
        <div style={{ fontSize: 12, color: t.textFaint, marginTop: 8 }}>This name prints on receipts only. Does not change the app name.</div>
      </div>
      <div style={{ background: t.surface, border: `1px solid ${t.devBorder}`, borderRadius: 14, padding: 18, marginBottom: 16 }}>
        <div style={{ fontSize: 12, fontWeight: 700, letterSpacing: 1, textTransform: "uppercase", color: t.devText, marginBottom: 14 }}>Change PINs</div>
        {users.map((u) => (
          <div key={u.id} style={{ marginBottom: 18, paddingBottom: 18, borderBottom: `1px solid ${t.border}` }}>
            <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 10 }}>
              <div style={{ width: 36, height: 36, borderRadius: "50%", background: t.accent, display: "flex", alignItems: "center", justifyContent: "center", color: "#fff", fontWeight: 700, fontSize: 14, flexShrink: 0 }}>{u.name[0].toUpperCase()}</div>
              <div>
                <div style={{ fontSize: 14, fontWeight: 600, color: t.text }}>{u.name}</div>
                <div style={{ fontSize: 12, color: t.textMuted, textTransform: "capitalize" }}>{u.role} · PIN: {"•".repeat(u.pin.length)}</div>
              </div>
            </div>
            <div style={{ display: "flex", gap: 10 }}>
              <input style={{ ...s.input, flex: 1, letterSpacing: 4 }} type="password" inputMode="numeric" maxLength={6} placeholder="New PIN" value={pins[u.id] || ""} onChange={(e) => setPins((prev) => ({ ...prev, [u.id]: e.target.value.replace(/\D/g, "") }))} />
              <button style={{ ...s.btnP, background: t.devText }} onClick={() => savePin(u.id)}>Update</button>
            </div>
          </div>
        ))}
      </div>
      <div style={{ background: t.dangerBg, border: `1px solid ${t.dangerText}`, borderRadius: 10, padding: "12px 14px", fontSize: 12, color: t.dangerText }}>
        <strong>Dev access is secret.</strong> Do not share the developer PIN.
      </div>
    </div>
  );
}

// ─── Cash Change Calculator ───────────────────────────────────────────────────

function CashCalculator({ total, t, onClose }: { total: number; t: T; onClose: () => void }) {
  const s = ss(t);
  const [tendered, setTendered] = useState("");
  const change = parseFloat(tendered) - total;
  const presets = [20, 50, 100, 200, 500];
  return (
    <Modal title="Cash calculator" onClose={onClose} t={t} width={340}>
      <div style={{ textAlign: "center", marginBottom: 16 }}>
        <div style={{ fontSize: 12, color: t.textMuted, marginBottom: 4 }}>Sale total</div>
        <div style={{ fontSize: 28, fontWeight: 800, color: t.text }}>{fmtR(total)}</div>
      </div>
      <label style={s.label}>Amount tendered (R)</label>
      <input style={{ ...s.input, fontSize: 22, textAlign: "center", marginBottom: 12 }} type="number" min="0" placeholder="0.00" value={tendered} onChange={(e) => setTendered(e.target.value)} autoFocus />
      <div style={{ display: "flex", gap: 6, marginBottom: 16, flexWrap: "wrap" }}>
        {presets.map((p) => (
          <button key={p} onClick={() => setTendered(String(p))} style={{ flex: 1, minWidth: 48, padding: "8px 4px", borderRadius: 8, border: `1px solid ${t.border}`, background: t.surfaceAlt, color: t.text, fontSize: 13, cursor: "pointer", fontFamily: "inherit" }}>R{p}</button>
        ))}
      </div>
      {tendered && (
        <div style={{ borderRadius: 12, padding: 16, textAlign: "center", background: change >= 0 ? t.successBg : t.dangerBg, border: `1px solid ${change >= 0 ? t.successText : t.dangerText}` }}>
          <div style={{ fontSize: 12, color: change >= 0 ? t.successText : t.dangerText, marginBottom: 4 }}>{change >= 0 ? "Change due" : "Insufficient — short by"}</div>
          <div style={{ fontSize: 32, fontWeight: 800, color: change >= 0 ? t.successText : t.dangerText }}>{fmtR(Math.abs(change))}</div>
        </div>
      )}
      <button style={{ ...s.btnS, width: "100%", marginTop: 16 }} onClick={onClose}>Done</button>
    </Modal>
  );
}

// ─── Biz Name Editor ──────────────────────────────────────────────────────────

function BizNameEditor({ bizName, onSave, s, t }: { bizName: string; onSave: (n: string) => void; s: ReturnType<typeof ss>; t: T }) {
  const [val, setVal] = useState(bizName);
  const [saved, setSaved] = useState(false);
  const save = () => {
    const trimmed = val.trim(); if (!trimmed) return;
    onSave(trimmed); setSaved(true); setTimeout(() => setSaved(false), 2000);
  };
  return (
    <div style={{ marginBottom: 18 }}>
      <label style={s.label}>Business name <span style={{ color: t.textFaint, fontWeight: 400 }}>— receipt only</span></label>
      <div style={{ display: "flex", gap: 10 }}>
        <input style={{ ...s.input, flex: 1 }} value={val} onChange={(e) => setVal(e.target.value)} onKeyDown={(e) => e.key === "Enter" && save()} placeholder="e.g. Corner Shop, Thabo's Store…" />
        <button style={{ ...s.btnP, background: saved ? t.successText : t.accent }} onClick={save}>{saved ? "Saved ✓" : "Save"}</button>
      </div>
      <div style={{ fontSize: 12, color: t.textFaint, marginTop: 6 }}>
        Prints on receipt as: <strong style={{ color: t.textMuted }}>ZukoPOS — {val.trim() || "Business Name"}</strong>
        <span style={{ marginLeft: 6, color: t.textFaint }}>· Does not affect the app name.</span>
      </div>
    </div>
  );
}

// ─── POS View ─────────────────────────────────────────────────────────────────

function POSView({ cart, setCart, products, setProducts, categories, currentUser, bizName, parkedCarts, setParkedCarts, t, onTransactionComplete }: {
  cart: CartItem[]; setCart: React.Dispatch<React.SetStateAction<CartItem[]>>;
  products: Product[]; setProducts: React.Dispatch<React.SetStateAction<Product[]>>;
  categories: Category[]; currentUser: User; bizName: string; t: T;
  parkedCarts: ParkedCart[]; setParkedCarts: React.Dispatch<React.SetStateAction<ParkedCart[]>>;
  onTransactionComplete: (tx: Transaction) => void;
}) {
  const s = ss(t);
  const [search, setSearch] = useState("");
  const [activeCat, setActiveCat] = useState<number | null>(null);
  const [receipt, setReceipt] = useState<Transaction | null>(null);
  const [discountItem, setDiscountItem] = useState<CartItem | null>(null);
  const [discountInput, setDiscountInput] = useState("");
  const [showCart, setShowCart] = useState(false);
  const [showNoteModal, setShowNoteModal] = useState(false);
  const [noteInput, setNoteInput] = useState("");
  const [saleNote, setSaleNote] = useState("");
  const [paymentMethod, setPaymentMethod] = useState<"Cash" | "Card" | "EFT">("Cash");
  const [showCashCalc, setShowCashCalc] = useState(false);
  const [showParkModal, setShowParkModal] = useState(false);
  const [parkLabel, setParkLabel] = useState("");
  const [showParkedList, setShowParkedList] = useState(false);

  const filtered = useMemo(() =>
    products.filter((p) => (activeCat === null || p.categoryId === activeCat) && p.name.toLowerCase().includes(search.toLowerCase())),
    [products, activeCat, search]
  );

  const addToCart = (p: Product) => {
    if (p.stock <= 0) return;
    setProducts((prev) => prev.map((x) => x.id === p.id ? { ...x, stock: x.stock - 1 } : x));
    setCart((prev) => {
      const ex = prev.find((i) => i.product.id === p.id);
      if (ex) return prev.map((i) => i.product.id === p.id ? { ...i, quantity: i.quantity + 1 } : i);
      return [...prev, { product: p, quantity: 1, discountPct: 0 }];
    });
  };

  const changeQty = (id: number, delta: number) => {
    const item = cart.find((i) => i.product.id === id); if (!item) return;
    if (delta < 0 && item.quantity === 1) { removeFromCart(id); return; }
    if (delta > 0) { const stock = products.find(p => p.id === id)?.stock ?? 0; if (stock <= 0) return; }
    setCart((prev) => prev.map((i) => i.product.id === id ? { ...i, quantity: i.quantity + delta } : i));
    setProducts((prev) => prev.map((p) => p.id === id ? { ...p, stock: Math.max(0, p.stock - delta) } : p));
  };

  const removeFromCart = (id: number) => {
    const item = cart.find((i) => i.product.id === id); if (!item) return;
    setProducts((prev) => prev.map((p) => p.id === id ? { ...p, stock: p.stock + item.quantity } : p));
    setCart((prev) => prev.filter((i) => i.product.id !== id));
  };

  const clearCart = () => {
    cart.forEach(item => setProducts((prev) => prev.map((p) => p.id === item.product.id ? { ...p, stock: p.stock + item.quantity } : p)));
    setCart([]); setSaleNote(""); setNoteInput("");
  };

  const applyDiscount = () => {
    const pct = parseFloat(discountInput);
    if (isNaN(pct) || pct < 0 || pct > 100 || !discountItem) return;
    setCart((prev) => prev.map((i) => i.product.id === discountItem.product.id ? { ...i, discountPct: pct } : i));
    setDiscountItem(null); setDiscountInput("");
  };

  const parkCart = () => {
    if (!cart.length) return;
    const label = parkLabel.trim() || `Hold ${new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
    setParkedCarts((prev) => [...prev, { id: genId(), label, items: [...cart], savedAt: timeNow() }]);
    setCart([]); setSaleNote(""); setNoteInput(""); setParkLabel(""); setShowParkModal(false);
  };

  const recallParked = (parked: ParkedCart) => {
    // Restore current cart stock first
    clearCart();
    // Then load parked items — deduct stock again
    parked.items.forEach(item => {
      setProducts((prev) => prev.map((p) => p.id === item.product.id ? { ...p, stock: Math.max(0, p.stock - item.quantity) } : p));
    });
    setCart(parked.items);
    setParkedCarts((prev) => prev.filter(p => p.id !== parked.id));
    setShowParkedList(false);
  };

  const deleteParked = (id: string) => {
    const parked = parkedCarts.find(p => p.id === id);
    if (parked) {
      // Restore stock for deleted parked cart
      parked.items.forEach(item => {
        setProducts((prev) => prev.map((p) => p.id === item.product.id ? { ...p, stock: p.stock + item.quantity } : p));
      });
    }
    setParkedCarts((prev) => prev.filter(p => p.id !== id));
  };

  const subtotal = cart.reduce((s, i) => s + i.product.price * i.quantity, 0);
  const discountTotal = cart.reduce((s, i) => s + i.product.price * i.quantity * (i.discountPct / 100), 0);
  const total = subtotal - discountTotal;
  const cartQty = cart.reduce((s, i) => s + i.quantity, 0);

  const checkout = () => {
    if (!cart.length) return;
    const tx: Transaction = {
      id: genId(), items: [...cart], subtotal, discountTotal, total,
      date: today(), time: timeNow(),
      cashierId: currentUser.id, cashierName: currentUser.name,
      voided: false, refunded: false,
      note: saleNote || undefined,
      paymentMethod,
    };
    onTransactionComplete(tx);
    setCart([]); setShowCart(false); setSaleNote(""); setNoteInput(""); setReceipt(tx);
  };

  // ── Sale complete ──
  if (receipt) return (
    <div style={{ maxWidth: 440, margin: "0 auto", padding: "16px 16px 80px" }}>
      <div style={{ ...s.card, textAlign: "center", padding: 28 }}>
        <div style={{ fontSize: 44, color: t.successText, marginBottom: 10 }}>✓</div>
        <div style={{ fontSize: 18, fontWeight: 700, color: t.text, marginBottom: 4 }}>Sale complete</div>
        <div style={{ fontSize: 13, color: t.textMuted, marginBottom: 4 }}>#{receipt.id.split("-")[0].toUpperCase()} · {receipt.time} · <strong>{receipt.paymentMethod}</strong></div>
        {receipt.note && <div style={{ fontSize: 12, color: t.textMuted, marginBottom: 16, background: t.surfaceAlt, borderRadius: 8, padding: "6px 10px" }}>📝 {receipt.note}</div>}
        <div style={{ textAlign: "left", borderTop: `1px solid ${t.border}`, paddingTop: 14, marginBottom: 14 }}>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 32px 80px", gap: "2px 8px", marginBottom: 6 }}>
            <span style={{ fontSize: 11, color: t.textFaint, fontWeight: 600 }}>ITEM</span>
            <span style={{ fontSize: 11, color: t.textFaint, fontWeight: 600, textAlign: "center" }}>QTY</span>
            <span style={{ fontSize: 11, color: t.textFaint, fontWeight: 600, textAlign: "right" }}>TOTAL</span>
          </div>
          {receipt.items.map((i) => {
            const lineTotal = i.product.price * i.quantity * (1 - i.discountPct / 100);
            return (
              <div key={i.product.id} style={{ display: "grid", gridTemplateColumns: "1fr 32px 80px", gap: "2px 8px", padding: "5px 0", borderBottom: `1px solid ${t.border}` }}>
                <div>
                  <div style={{ fontSize: 13, fontWeight: 600, color: t.text }}>{i.product.name}</div>
                  {i.discountPct > 0 && <div style={{ fontSize: 11, color: t.successText }}>-{i.discountPct}% off</div>}
                </div>
                <div style={{ fontSize: 14, fontWeight: 700, color: t.text, textAlign: "center", alignSelf: "center" }}>{i.quantity}</div>
                <div style={{ fontSize: 13, fontWeight: 600, color: t.text, textAlign: "right", alignSelf: "center" }}>{fmtR(lineTotal)}</div>
              </div>
            );
          })}
        </div>
        {receipt.discountTotal > 0 && <div style={{ display: "flex", justifyContent: "space-between", fontSize: 13, color: t.successText, marginBottom: 6 }}><span>You saved</span><span>-{fmtR(receipt.discountTotal)}</span></div>}
        <div style={{ display: "flex", justifyContent: "space-between", fontWeight: 700, fontSize: 18, color: t.text, borderTop: `1px solid ${t.border}`, paddingTop: 12, marginBottom: 22 }}>
          <span>TOTAL</span><span>{fmtR(receipt.total)}</span>
        </div>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <button style={{ ...s.btnS, flex: 1, minWidth: 80 }} onClick={() => setReceipt(null)}>New sale</button>
          <button style={{ ...s.btnP, flex: 1, minWidth: 80 }} onClick={() => exportReceiptPDF(receipt, bizName)}>Export PDF</button>
          <button style={{ flex: 1, minWidth: 80, padding: "11px 18px", borderRadius: 10, border: "none", background: "#25D366", color: "#fff", fontSize: 15, fontWeight: 600, cursor: "pointer", fontFamily: "inherit", display: "flex", alignItems: "center", justifyContent: "center" }} onClick={() => whatsappReceipt(receipt, bizName)}>WhatsApp</button>
        </div>
      </div>
    </div>
  );

  // ── Cart bottom strip (payment method, note, charge) ──
  const cartFooter = (
    <div style={{ padding: "10px 14px 14px", borderTop: `1px solid ${t.border}`, flexShrink: 0 }}>
      {/* Payment method selector */}
      <div style={{ display: "flex", gap: 6, marginBottom: 10 }}>
        {(["Cash", "Card", "EFT"] as const).map((m) => (
          <button key={m} onClick={() => setPaymentMethod(m)}
            style={{ flex: 1, padding: "7px 4px", borderRadius: 8, border: `1px solid ${paymentMethod === m ? t.accent : t.border}`, background: paymentMethod === m ? t.accent : t.surfaceAlt, color: paymentMethod === m ? "#fff" : t.textMuted, fontSize: 13, fontWeight: 600, cursor: "pointer", fontFamily: "inherit" }}>
            {m}
          </button>
        ))}
      </div>
      {/* Note badge if set */}
      {saleNote && (
        <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 8, background: t.surfaceAlt, borderRadius: 8, padding: "6px 10px" }}>
          <span style={{ fontSize: 12, color: t.textMuted, flex: 1 }}>📝 {saleNote}</span>
          <button onClick={() => setSaleNote("")} style={{ background: "none", border: "none", color: t.textFaint, cursor: "pointer", fontSize: 14 }}>✕</button>
        </div>
      )}
      {discountTotal > 0 && <div style={{ display: "flex", justifyContent: "space-between", fontSize: 13, color: t.successText, marginBottom: 6 }}><span>Discount</span><span>-{fmtR(discountTotal)}</span></div>}
      <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 10, alignItems: "baseline" }}>
        <span style={{ fontSize: 14, color: t.textMuted }}>Total</span>
        <span style={{ fontSize: 26, fontWeight: 700, color: t.text }}>{fmtR(total)}</span>
      </div>
      <div style={{ display: "flex", gap: 8 }}>
        {paymentMethod === "Cash" && cart.length > 0 && (
          <button onClick={() => setShowCashCalc(true)} style={{ padding: "13px 14px", borderRadius: 10, border: `1px solid ${t.border}`, background: t.surfaceAlt, color: t.text, fontSize: 13, cursor: "pointer", fontFamily: "inherit" }}>R?</button>
        )}
        <button onClick={checkout} disabled={!cart.length} style={{ ...s.btnP, flex: 1, padding: 14, fontSize: 16, opacity: cart.length ? 1 : 0.5 }}>
          Charge {fmtR(total)}
        </button>
      </div>
    </div>
  );

  // ── Cart panel ──
  const cartPanel = (
    <div style={{ display: "flex", flexDirection: "column", overflow: "hidden", flex: 1 }}>
      {/* Cart header with note + park buttons */}
      <div style={{ padding: "8px 14px", borderBottom: `1px solid ${t.border}`, display: "flex", gap: 6, flexShrink: 0 }}>
        <button onClick={() => { setNoteInput(saleNote); setShowNoteModal(true); }}
          style={{ flex: 1, padding: "7px 8px", borderRadius: 8, border: `1px solid ${t.border}`, background: t.surfaceAlt, color: t.textMuted, fontSize: 13, cursor: "pointer", fontFamily: "inherit", textAlign: "left" }}>
          📝 {saleNote || "Add note…"}
        </button>
        <button onClick={() => setShowParkModal(true)} disabled={!cart.length}
          style={{ padding: "7px 12px", borderRadius: 8, border: `1px solid ${t.parkBorder}`, background: t.parkBg, color: t.parkText, fontSize: 13, fontWeight: 600, cursor: cart.length ? "pointer" : "not-allowed", fontFamily: "inherit", opacity: cart.length ? 1 : 0.4 }}>
          Hold
        </button>
        {parkedCarts.length > 0 && (
          <button onClick={() => setShowParkedList(true)}
            style={{ padding: "7px 12px", borderRadius: 8, border: `1px solid ${t.parkBorder}`, background: t.parkBg, color: t.parkText, fontSize: 13, fontWeight: 600, cursor: "pointer", fontFamily: "inherit" }}>
            {parkedCarts.length} held
          </button>
        )}
        {cart.length > 0 && (
          <button onClick={clearCart} style={{ padding: "7px 10px", borderRadius: 8, border: `1px solid ${t.dangerText}`, background: "transparent", color: t.dangerText, fontSize: 12, cursor: "pointer", fontFamily: "inherit" }}>Clear</button>
        )}
      </div>
      <div style={{ flex: 1, overflowY: "auto", padding: "0 14px" }}>
        {cart.length === 0
          ? <div style={{ textAlign: "center", padding: "50px 20px", color: t.textFaint, fontSize: 14 }}>Cart is empty.<br />Tap a product to add it.</div>
          : cart.map((item) => {
            const lineTotal = item.product.price * item.quantity * (1 - item.discountPct / 100);
            const stockNow = products.find(p => p.id === item.product.id)?.stock ?? 0;
            return (
              <div key={item.product.id} style={{ display: "flex", alignItems: "center", gap: 8, padding: "11px 0", borderBottom: `1px solid ${t.border}` }}>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 14, fontWeight: 600, color: t.text }}>{item.product.name}</div>
                  <div style={{ fontSize: 12, color: t.textMuted }}>{fmtR(lineTotal)}{item.discountPct > 0 && <span style={{ color: t.successText }}> (-{item.discountPct}%)</span>}</div>
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: 5, flexShrink: 0 }}>
                  <button onClick={() => { setDiscountItem(item); setDiscountInput(String(item.discountPct)); }}
                    style={{ width: 30, height: 30, borderRadius: 8, border: `1px solid ${t.border}`, background: "transparent", cursor: "pointer", fontSize: 12, color: t.textMuted }}>%</button>
                  <button onClick={() => changeQty(item.product.id, -1)} style={{ width: 30, height: 30, borderRadius: 8, border: `1px solid ${t.border}`, background: "transparent", cursor: "pointer", fontSize: 20, color: t.text }}>−</button>
                  <span style={{ fontSize: 14, fontWeight: 700, minWidth: 24, textAlign: "center", color: t.text }}>{item.quantity}</span>
                  <button onClick={() => changeQty(item.product.id, 1)} disabled={stockNow === 0}
                    style={{ width: 30, height: 30, borderRadius: 8, border: `1px solid ${t.border}`, background: "transparent", cursor: stockNow === 0 ? "not-allowed" : "pointer", fontSize: 20, color: t.text, opacity: stockNow === 0 ? 0.3 : 1 }}>+</button>
                  <button onClick={() => removeFromCart(item.product.id)} style={{ width: 30, height: 30, borderRadius: 8, border: `1px solid ${t.dangerText}`, background: "transparent", cursor: "pointer", fontSize: 14, color: t.dangerText }}>✕</button>
                </div>
              </div>
            );
          })}
      </div>
      {cartFooter}
    </div>
  );

  // ── Products panel ──
  const productsPanel = (isMobile: boolean) => (
    <div style={{ display: "flex", flexDirection: "column", overflow: "hidden", flex: 1 }}>
      <div style={{ padding: "10px 14px", borderBottom: `1px solid ${t.border}`, flexShrink: 0 }}>
        <input style={s.input} placeholder="Search products..." value={search} onChange={(e) => setSearch(e.target.value)} />
      </div>
      <div style={{ display: "flex", gap: 6, padding: "8px 14px", borderBottom: `1px solid ${t.border}`, overflowX: "auto", flexShrink: 0 }}>
        {[{ id: null, name: "All" }, ...categories].map((c) => (
          <button key={c.id ?? "all"} onClick={() => setActiveCat(c.id)}
            style={{ padding: "6px 14px", borderRadius: 20, fontSize: 13, cursor: "pointer", fontFamily: "inherit", whiteSpace: "nowrap", background: activeCat === c.id ? t.accent : t.surfaceAlt, color: activeCat === c.id ? "#fff" : t.textMuted, border: `1px solid ${activeCat === c.id ? t.accent : t.border}` }}>
            {c.name}
          </button>
        ))}
      </div>
      <div style={{ flex: 1, overflowY: "auto", padding: 12, display: "grid", gridTemplateColumns: isMobile ? "repeat(2,1fr)" : "repeat(auto-fill,minmax(130px,1fr))", gap: 10, alignContent: "start" }}>
        {filtered.map((p) => (
          <button key={p.id} onClick={() => addToCart(p)} disabled={p.stock <= 0}
            style={{ padding: 12, borderRadius: 12, border: `1px solid ${t.border}`, background: p.stock <= 0 ? t.surfaceAlt : t.surface, cursor: p.stock <= 0 ? "not-allowed" : "pointer", textAlign: "left", fontFamily: "inherit", opacity: p.stock <= 0 ? 0.5 : 1 }}>
            <div style={{ fontSize: 14, fontWeight: 600, color: t.text, marginBottom: 4 }}>{p.name}</div>
            <div style={{ fontSize: 15, fontWeight: 700, color: t.accent }}>{fmtR(p.price)}</div>
            <div style={{ fontSize: 11, color: p.stock <= p.lowStockThreshold ? t.warningText : t.textFaint, marginTop: 4 }}>{p.stock <= 0 ? "Out" : `${p.stock} left`}</div>
          </button>
        ))}
      </div>
    </div>
  );

  return (
    <>
      {/* Desktop */}
      <div className="pos-desktop" style={{ display: "grid", gridTemplateColumns: "1fr 400px", gap: 16, height: "calc(100dvh - 72px)" }}>
        <div style={{ ...s.card, display: "flex", flexDirection: "column", overflow: "hidden", padding: 0 }}>{productsPanel(false)}</div>
        <div style={{ ...s.card, display: "flex", flexDirection: "column", overflow: "hidden", padding: 0 }}>
          <div style={{ padding: "14px 16px", borderBottom: `1px solid ${t.border}`, display: "flex", alignItems: "center", justifyContent: "space-between", flexShrink: 0 }}>
            <span style={{ fontWeight: 600, fontSize: 15, color: t.text }}>Cart</span>
            {cart.length > 0 && <span style={{ fontSize: 12, background: t.surfaceAlt, borderRadius: 20, padding: "2px 10px", color: t.textMuted }}>{cartQty} items</span>}
          </div>
          {cartPanel}
        </div>
      </div>
      {/* Mobile */}
      <div className="pos-mobile" style={{ display: "flex", flexDirection: "column", height: "calc(100dvh - 72px)" }}>
        <div style={{ display: "flex", background: t.surface, borderBottom: `1px solid ${t.border}`, flexShrink: 0 }}>
          <button onClick={() => setShowCart(false)} style={{ flex: 1, padding: "12px 0", border: "none", background: "none", fontSize: 14, fontWeight: 600, cursor: "pointer", color: !showCart ? t.accent : t.textMuted, borderBottom: !showCart ? `2px solid ${t.accent}` : "2px solid transparent" }}>Products</button>
          <button onClick={() => setShowCart(true)} style={{ flex: 1, padding: "12px 0", border: "none", background: "none", fontSize: 14, fontWeight: 600, cursor: "pointer", color: showCart ? t.accent : t.textMuted, borderBottom: showCart ? `2px solid ${t.accent}` : "2px solid transparent" }}>
            Cart {cartQty > 0 && <span style={{ background: t.accent, color: "#fff", borderRadius: 10, fontSize: 11, fontWeight: 700, padding: "1px 6px", marginLeft: 4 }}>{cartQty}</span>}
          </button>
        </div>
        {!showCart ? productsPanel(true) : cartPanel}
      </div>

      {/* Modals */}
      {showCashCalc && <CashCalculator total={total} t={t} onClose={() => setShowCashCalc(false)} />}

      {showNoteModal && (
        <Modal title="Sale note" onClose={() => setShowNoteModal(false)} t={t} width={340}>
          <label style={s.label}>Note (optional — appears on receipt)</label>
          <textarea style={{ ...s.input, minHeight: 80, resize: "none" }} value={noteInput} onChange={(e) => setNoteInput(e.target.value)} placeholder="e.g. Table 4, credit account, school order…" autoFocus />
          <div style={{ display: "flex", gap: 10, marginTop: 14 }}>
            <button style={{ ...s.btnS, flex: 1 }} onClick={() => { setSaleNote(""); setNoteInput(""); setShowNoteModal(false); }}>Clear</button>
            <button style={{ ...s.btnP, flex: 1 }} onClick={() => { setSaleNote(noteInput.trim()); setShowNoteModal(false); }}>Save note</button>
          </div>
        </Modal>
      )}

      {showParkModal && (
        <Modal title="Hold sale" onClose={() => setShowParkModal(false)} t={t} width={340}>
          <div style={{ fontSize: 14, color: t.textMuted, marginBottom: 14 }}>The current cart will be saved and you can start a new sale. Recall it any time from the Cart tab.</div>
          <label style={s.label}>Label (optional)</label>
          <input style={s.input} value={parkLabel} onChange={(e) => setParkLabel(e.target.value)} onKeyDown={(e) => e.key === "Enter" && parkCart()} placeholder="e.g. Table 4, John, Order 2…" autoFocus />
          <div style={{ display: "flex", gap: 10, marginTop: 14 }}>
            <button style={{ ...s.btnS, flex: 1 }} onClick={() => setShowParkModal(false)}>Cancel</button>
            <button style={{ ...s.btnP, flex: 1, background: t.parkText }} onClick={parkCart}>Hold sale</button>
          </div>
        </Modal>
      )}

      {showParkedList && (
        <Modal title="Held sales" onClose={() => setShowParkedList(false)} t={t}>
          {parkedCarts.length === 0
            ? <div style={{ textAlign: "center", color: t.textFaint, fontSize: 14, padding: "20px 0" }}>No held sales.</div>
            : parkedCarts.map((p) => (
              <div key={p.id} style={{ display: "flex", alignItems: "center", gap: 10, padding: "12px 0", borderBottom: `1px solid ${t.border}` }}>
                <div style={{ flex: 1 }}>
                  <div style={{ fontSize: 14, fontWeight: 600, color: t.text }}>{p.label}</div>
                  <div style={{ fontSize: 12, color: t.textFaint }}>{p.items.length} item{p.items.length !== 1 ? "s" : ""} · {p.savedAt}</div>
                </div>
                <button onClick={() => recallParked(p)} style={{ ...s.btnP, padding: "7px 14px", fontSize: 13 }}>Recall</button>
                <button onClick={() => deleteParked(p.id)} style={{ width: 32, height: 32, borderRadius: 8, border: `1px solid ${t.dangerText}`, background: "transparent", color: t.dangerText, cursor: "pointer", fontSize: 14, fontFamily: "inherit" }}>✕</button>
              </div>
            ))}
        </Modal>
      )}

      {discountItem && (
        <Modal title={`Discount — ${discountItem.product.name}`} onClose={() => setDiscountItem(null)} t={t}>
          <label style={s.label}>Discount %</label>
          <input style={s.input} type="number" min="0" max="100" placeholder="e.g. 10" value={discountInput} onChange={(e) => setDiscountInput(e.target.value)} autoFocus />
          <div style={{ fontSize: 13, color: t.textMuted, marginTop: 8, marginBottom: 16 }}>Original: {fmtR(discountItem.product.price)} · Current: {discountItem.discountPct}%</div>
          <div style={{ display: "flex", gap: 10 }}>
            <button style={{ ...s.btnS, flex: 1 }} onClick={() => { setCart((p) => p.map((i) => i.product.id === discountItem.product.id ? { ...i, discountPct: 0 } : i)); setDiscountItem(null); }}>Remove</button>
            <button style={{ ...s.btnP, flex: 1 }} onClick={applyDiscount}>Apply</button>
          </div>
        </Modal>
      )}

      <style>{`
        .pos-desktop { display: grid !important; }
        .pos-mobile { display: none !important; }
        @media (max-width: 700px) {
          .pos-desktop { display: none !important; }
          .pos-mobile { display: flex !important; }
        }
      `}</style>
    </>
  );
}

// ─── Dashboard View ───────────────────────────────────────────────────────────

function DashboardView({ products, transactions, currentUser, users, categories, bizName, shifts, t, onVoid, onRestock, onRefund }: {
  products: Product[]; transactions: Transaction[]; currentUser: User; users: User[]; categories: Category[]; bizName: string;
  shifts: Shift[]; t: T;
  onVoid: (id: string) => void; onRestock: (id: number, qty: number) => void; onRefund: (id: string) => void;
}) {
  const s = ss(t);
  const [selDate, setSelDate] = useState(today());
  const [voidPinFor, setVoidPinFor] = useState<string | null>(null);
  const [refundPinFor, setRefundPinFor] = useState<string | null>(null);
  const [restockProduct, setRestockProduct] = useState<Product | null>(null);
  const [restockQty, setRestockQty] = useState("");
  const [restockPin, setRestockPin] = useState(false);
  const [pendingRestock, setPendingRestock] = useState<{ id: number; qty: number } | null>(null);
  const [viewingReceipt, setViewingReceipt] = useState<Transaction | null>(null);

  const dayTx = useMemo(() => transactions.filter((tx) => tx.date === selDate), [transactions, selDate]);
  const validTx = useMemo(() => dayTx.filter((tx) => !tx.voided && !tx.refunded), [dayTx]);
  const dailySales = useMemo(() => validTx.reduce((sum, tx) => sum + tx.total, 0), [validTx]);
  const bestSeller = useMemo(() => {
    const cnt: Record<string, number> = {};
    validTx.forEach((tx) => tx.items.forEach((i) => { cnt[i.product.name] = (cnt[i.product.name] || 0) + i.quantity; }));
    let best = "—", max = 0;
    for (const n in cnt) if (cnt[n] > max) { max = cnt[n]; best = n; }
    return best;
  }, [validTx]);

  // Today's shift summary
  const todayShifts = useMemo(() => shifts.filter(sh => sh.startDate === selDate), [shifts, selDate]);

  const handleVoidPin = (pin: string) => {
    hashPin(pin).then((h) => {
      if (users.find((u) => u.role === "admin" && u.pin === h) && voidPinFor) onVoid(voidPinFor);
      setVoidPinFor(null);
    });
  };
  const handleRefundPin = (pin: string) => {
    hashPin(pin).then((h) => {
      if (users.find((u) => u.role === "admin" && u.pin === h) && refundPinFor) onRefund(refundPinFor);
      setRefundPinFor(null);
    });
  };
  const handleRestockPin = (pin: string) => {
    hashPin(pin).then((h) => {
      if (users.find((u) => u.role === "admin" && u.pin === h) && pendingRestock) {
        onRestock(pendingRestock.id, pendingRestock.qty); setRestockProduct(null); setRestockQty(""); setPendingRestock(null);
      }
      setRestockPin(false);
    });
  };
  const submitRestock = () => {
    const qty = parseInt(restockQty);
    if (!restockProduct || isNaN(qty) || qty <= 0) return;
    setPendingRestock({ id: restockProduct.id, qty }); setRestockPin(true);
  };

  return (
    <div style={{ maxWidth: 900, margin: "0 auto", paddingBottom: 40 }}>
      <LowStockBanner products={products} t={t} />
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 16 }}>
        <div style={{ fontSize: 18, fontWeight: 700, color: t.text }}>Overview</div>
        <input type="date" value={selDate} onChange={(e) => setSelDate(e.target.value)} style={{ ...s.input, width: "auto", fontSize: 14 }} />
      </div>

      {/* Stat cards */}
      <div style={{ display: "flex", gap: 12, marginBottom: 20, overflowX: "auto", paddingBottom: 4 }}>
        {([["Daily sales", fmtR(dailySales), "#1D9E75"], ["Transactions", String(validTx.length), undefined], ["Best seller", bestSeller, undefined]] as [string,string,string|undefined][]).map(([l, v, c]) => (
          <div key={l} style={{ background: t.surface, border: `1px solid ${t.border}`, borderRadius: 12, padding: "14px 18px", minWidth: 130, flexShrink: 0 }}>
            <div style={{ fontSize: 11, color: t.textFaint, textTransform: "uppercase", letterSpacing: 0.5, marginBottom: 6 }}>{l}</div>
            <div style={{ fontSize: 20, fontWeight: 700, color: c ?? t.text }}>{v}</div>
          </div>
        ))}
      </div>

      {/* Shift summary */}
      {todayShifts.length > 0 && (
        <div style={{ marginBottom: 20 }}>
          <div style={{ fontSize: 12, fontWeight: 600, color: t.textMuted, textTransform: "uppercase", letterSpacing: 0.5, marginBottom: 10 }}>Shifts on {selDate}</div>
          <div style={{ ...s.card, padding: "0 14px" }}>
            {todayShifts.map((sh) => {
              const shiftTx = transactions.filter(tx => tx.shiftId === sh.id && !tx.voided && !tx.refunded);
              const shiftTotal = shiftTx.reduce((sum, tx) => sum + tx.total, 0);
              const shiftDiscount = shiftTx.reduce((sum, tx) => sum + tx.discountTotal, 0);
              return (
                <div key={sh.id} style={s.row}>
                  <div>
                    <div style={{ fontSize: 14, fontWeight: 600, color: t.text }}>{sh.cashierName}</div>
                    <div style={{ fontSize: 12, color: t.textFaint }}>
                      {sh.startTime}{sh.endTime ? ` → ${sh.endTime}` : " · active"}
                      {" · "}{shiftTx.length} sale{shiftTx.length !== 1 ? "s" : ""}
                      {shiftDiscount > 0 ? ` · Discounts: ${fmtR(shiftDiscount)}` : ""}
                    </div>
                  </div>
                  <div style={{ fontSize: 16, fontWeight: 700, color: t.successText }}>{fmtR(shiftTotal)}</div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Products */}
      <div style={{ fontSize: 12, fontWeight: 600, color: t.textMuted, textTransform: "uppercase", letterSpacing: 0.5, marginBottom: 10 }}>Products ({products.length})</div>
      <div style={{ ...s.card, padding: "0 14px", marginBottom: 20 }}>
        {products.map((p) => {
          const cat = categories.find((c) => c.id === p.categoryId);
          return (
            <div key={p.id} style={s.row}>
              <div style={{ flex: 1, minWidth: 0, marginRight: 8 }}>
                <div style={{ fontSize: 14, fontWeight: 600, color: t.text, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{p.name}</div>
                <div style={{ fontSize: 12, color: t.textFaint }}>{fmtR(p.price)} · {cat?.name || "Uncategorised"}</div>
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
                <span style={{ fontSize: 11, padding: "3px 8px", borderRadius: 20, fontWeight: 600, background: p.stock===0?t.dangerBg:p.stock<=p.lowStockThreshold?t.warningBg:t.successBg, color: p.stock===0?t.dangerText:p.stock<=p.lowStockThreshold?t.warningText:t.successText }}>
                  {p.stock===0?"Out":p.stock<=p.lowStockThreshold?`Low: ${p.stock}`:p.stock}
                </span>
                {currentUser.role === "admin" && <button style={{ ...s.btnS, padding: "6px 10px", fontSize: 13 }} onClick={() => setRestockProduct(p)}>+ Stock</button>}
              </div>
            </div>
          );
        })}
      </div>

      {/* Sales */}
      <div style={{ fontSize: 12, fontWeight: 600, color: t.textMuted, textTransform: "uppercase", letterSpacing: 0.5, marginBottom: 10 }}>Sales on {selDate}</div>
      <div style={{ ...s.card, padding: "0 14px" }}>
        {dayTx.length === 0
          ? <div style={{ padding: "30px 0", textAlign: "center", color: t.textFaint, fontSize: 14 }}>No sales recorded</div>
          : dayTx.map((tx) => (
            <div key={tx.id} style={s.row}>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  <span style={{ fontSize: 14, fontWeight: 600, color: (tx.voided||tx.refunded) ? t.textFaint : t.text, textDecoration: (tx.voided||tx.refunded) ? "line-through" : undefined }}>{fmtR(tx.total)}</span>
                  {tx.paymentMethod && <span style={{ fontSize: 10, background: t.surfaceAlt, borderRadius: 4, padding: "1px 5px", color: t.textFaint }}>{tx.paymentMethod}</span>}
                  {tx.refunded && <span style={{ fontSize: 10, background: t.dangerBg, color: t.dangerText, fontWeight: 700, borderRadius: 4, padding: "1px 5px" }}>REFUNDED</span>}
                  {tx.voided && !tx.refunded && <span style={{ fontSize: 10, background: t.dangerBg, color: t.dangerText, fontWeight: 700, borderRadius: 4, padding: "1px 5px" }}>VOIDED</span>}
                </div>
                <div style={{ fontSize: 12, color: t.textFaint }}>#{tx.id.split("-")[0]} · {tx.cashierName} · {tx.time}{tx.note ? ` · 📝 ${tx.note}` : ""}</div>
              </div>
              <div style={{ display: "flex", gap: 6, alignItems: "center", flexShrink: 0 }}>
                {currentUser.role === "admin" && <button style={{ ...s.btnS, padding: "6px 10px", fontSize: 12 }} onClick={() => setViewingReceipt(tx)}>Receipt</button>}
                {!tx.voided && !tx.refunded && currentUser.role === "admin" && (
                  <>
                    <button style={{ ...s.btnD, fontSize: 12, padding: "6px 8px" }} onClick={() => setRefundPinFor(tx.id)}>Refund</button>
                    <button style={{ ...s.btnD, fontSize: 12, padding: "6px 8px" }} onClick={() => setVoidPinFor(tx.id)}>Void</button>
                  </>
                )}
              </div>
            </div>
          ))}
      </div>

      {viewingReceipt && <ReceiptModal tx={viewingReceipt} bizName={bizName} t={t} onClose={() => setViewingReceipt(null)} />}
      {voidPinFor && <PinPad title="Admin PIN to void sale" subtitle="Stock will be restored" onSubmit={handleVoidPin} onCancel={() => setVoidPinFor(null)} t={t} />}
      {refundPinFor && <PinPad title="Admin PIN to refund sale" subtitle="Marks sale as refunded and restores stock" onSubmit={handleRefundPin} onCancel={() => setRefundPinFor(null)} t={t} />}
      {restockProduct && !restockPin && (
        <Modal title={`Restock — ${restockProduct.name}`} onClose={() => setRestockProduct(null)} t={t}>
          <div style={{ fontSize: 14, color: t.textMuted, marginBottom: 14 }}>Current stock: <strong style={{ color: t.text }}>{restockProduct.stock}</strong></div>
          <label style={s.label}>Add quantity</label>
          <input style={s.input} type="number" min="1" placeholder="e.g. 20" value={restockQty} onChange={(e) => setRestockQty(e.target.value)} autoFocus />
          <div style={{ display: "flex", gap: 10, marginTop: 18 }}>
            <button style={{ ...s.btnS, flex: 1 }} onClick={() => setRestockProduct(null)}>Cancel</button>
            <button style={{ ...s.btnP, flex: 1 }} onClick={submitRestock}>Continue</button>
          </div>
        </Modal>
      )}
      {restockPin && <PinPad title="Admin PIN to add stock" onSubmit={handleRestockPin} onCancel={() => { setRestockPin(false); setPendingRestock(null); }} t={t} />}
    </div>
  );
}

// ─── Reports View ─────────────────────────────────────────────────────────────

function ReportsView({ products, transactions, t, onExportCSV }: { products: Product[]; transactions: Transaction[]; t: T; onExportCSV: () => void }) {
  const s = ss(t);
  const [period, setPeriod] = useState<"today" | "7d" | "30d" | "all">("7d");
  const labels: Record<string, string> = { today: "Today", "7d": "Last 7 days", "30d": "Last 30 days", all: "All time" };

  const cutoffDate = useMemo(() => {
    const now = new Date();
    if (period === "today") return now.toISOString().split("T")[0];
    if (period === "7d") { now.setDate(now.getDate() - 7); return now.toISOString().split("T")[0]; }
    if (period === "30d") { now.setDate(now.getDate() - 30); return now.toISOString().split("T")[0]; }
    return null;
  }, [period]);

  const filtered = useMemo(() =>
    transactions.filter((tx) => !tx.voided && !tx.refunded && (cutoffDate === null || tx.date >= cutoffDate)),
    [transactions, cutoffDate]
  );

  const revenue = useMemo(() => filtered.reduce((s, tx) => s + tx.total, 0), [filtered]);
  const discounts = useMemo(() => filtered.reduce((s, tx) => s + tx.discountTotal, 0), [filtered]);
  const avgTx = filtered.length ? revenue / filtered.length : 0;

  const byPayment = useMemo(() => {
    const map: Record<string, number> = {};
    filtered.forEach(tx => { const m = tx.paymentMethod || "Cash"; map[m] = (map[m] || 0) + tx.total; });
    return map;
  }, [filtered]);

  const productSales = useMemo(() => {
    const map: Record<number, { name: string; qty: number; revenue: number }> = {};
    filtered.forEach((tx) => tx.items.forEach((i) => {
      if (!map[i.product.id]) map[i.product.id] = { name: i.product.name, qty: 0, revenue: 0 };
      map[i.product.id].qty += i.quantity;
      map[i.product.id].revenue += i.product.price * i.quantity * (1 - i.discountPct / 100);
    }));
    return Object.values(map).sort((a, b) => b.qty - a.qty);
  }, [filtered]);

  const dailyMap = useMemo(() => {
    const m: Record<string, number> = {};
    filtered.forEach((tx) => { m[tx.date] = (m[tx.date] || 0) + tx.total; });
    return Object.entries(m).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).slice(-14) as [string, number][];
  }, [filtered]);

  return (
    <div style={{ maxWidth: 900, margin: "0 auto", paddingBottom: 40 }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 16, flexWrap: "wrap", gap: 10 }}>
        <div style={{ fontSize: 18, fontWeight: 700, color: t.text }}>Reports</div>
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
          {(["today", "7d", "30d", "all"] as const).map((p) => (
            <button key={p} onClick={() => setPeriod(p)} style={{ padding: "7px 14px", borderRadius: 20, fontSize: 13, cursor: "pointer", fontFamily: "inherit", whiteSpace: "nowrap", background: period === p ? t.accent : t.surfaceAlt, color: period === p ? "#fff" : t.textMuted, border: `1px solid ${period === p ? t.accent : t.border}` }}>{labels[p]}</button>
          ))}
          <button onClick={onExportCSV} style={{ padding: "7px 14px", borderRadius: 20, fontSize: 13, cursor: "pointer", fontFamily: "inherit", whiteSpace: "nowrap", background: t.successBg, color: t.successText, border: `1px solid ${t.successText}`, fontWeight: 600 }}>↓ Export CSV</button>
        </div>
      </div>

      {/* Stat cards */}
      <div style={{ display: "flex", gap: 10, marginBottom: 20, overflowX: "auto", paddingBottom: 4 }}>
        {([["Revenue", fmtR(revenue), "#1D9E75"], ["Transactions", String(filtered.length), undefined], ["Avg sale", fmtR(avgTx), undefined], ["Discounts", fmtR(discounts), t.warningText]] as [string,string,string|undefined][]).map(([l, v, c]) => (
          <div key={l} style={{ background: t.surface, border: `1px solid ${t.border}`, borderRadius: 12, padding: "12px 16px", minWidth: 110, flexShrink: 0 }}>
            <div style={{ fontSize: 10, color: t.textFaint, textTransform: "uppercase", letterSpacing: 0.5, marginBottom: 5 }}>{l}</div>
            <div style={{ fontSize: 18, fontWeight: 700, color: c ?? t.text }}>{v}</div>
          </div>
        ))}
        {/* Payment method breakdown */}
        {Object.entries(byPayment).map(([method, total]) => (
          <div key={method} style={{ background: t.surface, border: `1px solid ${t.border}`, borderRadius: 12, padding: "12px 16px", minWidth: 110, flexShrink: 0 }}>
            <div style={{ fontSize: 10, color: t.textFaint, textTransform: "uppercase", letterSpacing: 0.5, marginBottom: 5 }}>{method}</div>
            <div style={{ fontSize: 18, fontWeight: 700, color: t.text }}>{fmtR(total)}</div>
          </div>
        ))}
      </div>

      {/* Line chart */}
      {dailyMap.length > 0
        ? <div style={{ ...s.card, marginBottom: 20, padding: "16px 14px 10px" }}>
            <div style={{ fontSize: 14, fontWeight: 600, color: t.text, marginBottom: 12 }}>Daily revenue — {labels[period]}</div>
            <LineChart data={dailyMap} t={t} />
          </div>
        : <div style={{ ...s.card, marginBottom: 20, padding: 24, textAlign: "center" }}>
            <div style={{ fontSize: 14, color: t.textFaint }}>No sales data for this period</div>
          </div>}

      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(260px,1fr))", gap: 14 }}>
        <div style={s.card}>
          <div style={{ fontSize: 14, fontWeight: 600, color: t.text, marginBottom: 14 }}>Top products <span style={{ fontSize: 11, color: t.textFaint, fontWeight: 400 }}>by units sold</span></div>
          {productSales.length === 0 ? <div style={{ color: t.textFaint, fontSize: 14 }}>No sales yet.</div> :
            productSales.map((p, i) => (
              <div key={p.name} style={{ display: "flex", alignItems: "center", gap: 12, padding: "9px 0", borderBottom: `1px solid ${t.border}` }}>
                <div style={{ width: 26, height: 26, borderRadius: "50%", background: t.surfaceAlt, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 12, fontWeight: 700, color: t.textMuted, flexShrink: 0 }}>{i + 1}</div>
                <div style={{ flex: 1 }}>
                  <div style={{ fontSize: 14, fontWeight: 600, color: t.text }}>{p.name}</div>
                  <div style={{ fontSize: 12, color: t.textFaint }}>{p.qty} sold</div>
                </div>
                <div style={{ fontSize: 14, fontWeight: 700, color: t.accent }}>{fmtR(p.revenue)}</div>
              </div>
            ))}
        </div>
        <div style={s.card}>
          <div style={{ fontSize: 14, fontWeight: 600, color: t.text, marginBottom: 14 }}>Inventory</div>
          {products.map((p) => {
            const pct = Math.min(100, Math.round((p.stock / Math.max(p.stock + 10, 20)) * 100));
            return (
              <div key={p.id} style={{ padding: "9px 0", borderBottom: `1px solid ${t.border}` }}>
                <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 5 }}>
                  <span style={{ fontSize: 14, color: t.text }}>{p.name}</span>
                  <span style={{ fontSize: 14, fontWeight: 600, color: p.stock===0?t.dangerText:p.stock<=p.lowStockThreshold?t.warningText:t.text }}>{p.stock}</span>
                </div>
                <div style={{ height: 5, background: t.border, borderRadius: 4 }}>
                  <div style={{ height: "100%", width: `${pct}%`, borderRadius: 4, background: p.stock===0?t.dangerText:p.stock<=p.lowStockThreshold?t.warningText:t.accent }} />
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

// ─── Settings View ────────────────────────────────────────────────────────────

function SettingsView({ users, categories, products, bizName, theme, currentUser, t, onSaveUsers, onSaveCategories, onSaveProducts, onSaveBizName, onToggleTheme }: {
  users: User[]; categories: Category[]; products: Product[]; bizName: string; theme: Theme; currentUser: User; t: T;
  onSaveUsers: (u: User[]) => void; onSaveCategories: (c: Category[]) => void; onSaveProducts: (p: Product[]) => void;
  onSaveBizName: (n: string) => void; onToggleTheme: () => void;
}) {
  const s = ss(t);
  type Tab = "general" | "products" | "categories" | "users";
  const [tab, setTab] = useState<Tab>("general");
  const [editP, setEditP] = useState<Product | null>(null);
  const [addingP, setAddingP] = useState(false);
  const [pf, setPf] = useState({ name: "", price: "", stock: "", threshold: "3", catId: "" });
  const openEditP = (p: Product) => { setEditP(p); setAddingP(false); setPf({ name: p.name, price: String(p.price), stock: String(p.stock), threshold: String(p.lowStockThreshold), catId: p.categoryId ? String(p.categoryId) : "" }); };
  const openAddP = () => { setEditP(null); setAddingP(true); setPf({ name: "", price: "", stock: "", threshold: "3", catId: "" }); };
  const saveP = () => {
    const base = { name: pf.name, price: Number(pf.price), stock: Number(pf.stock), lowStockThreshold: Number(pf.threshold), categoryId: pf.catId ? Number(pf.catId) : null };
    if (addingP) onSaveProducts([...products, { id: Date.now(), ...base }]);
    else if (editP) onSaveProducts(products.map((p) => p.id === editP.id ? { ...p, ...base } : p));
    setEditP(null); setAddingP(false);
  };
  const [addingU, setAddingU] = useState(false);
  const [uf, setUf] = useState({ name: "", pin: "", role: "cashier" as Role });
  const saveU = () => {
    if (!uf.name || uf.pin.length < 4) return;
    hashPin(uf.pin).then((hashed) => {
      onSaveUsers([...users, { id: Date.now(), name: uf.name, pin: hashed, role: uf.role }]);
      setAddingU(false); setUf({ name: "", pin: "", role: "cashier" });
    });
  };
  const [catInput, setCatInput] = useState("");
  const addCat = () => { if (!catInput.trim()) return; onSaveCategories([...categories, { id: Date.now(), name: catInput.trim() }]); setCatInput(""); };

  const tabs: { id: Tab; label: string }[] = [
    { id: "general", label: "General" }, { id: "products", label: "Products" },
    { id: "categories", label: "Categories" }, { id: "users", label: "Users" },
  ];

  return (
    <div style={{ maxWidth: 700, margin: "0 auto", paddingBottom: 40 }}>
      <div style={{ fontSize: 18, fontWeight: 700, color: t.text, marginBottom: 16 }}>Settings</div>
      <div style={{ display: "flex", gap: 6, marginBottom: 20, borderBottom: `1px solid ${t.border}`, paddingBottom: 12, overflowX: "auto" }}>
        {tabs.map((tb) => (
          <button key={tb.id} onClick={() => setTab(tb.id)} style={{ padding: "8px 16px", borderRadius: 10, fontSize: 14, cursor: "pointer", fontFamily: "inherit", whiteSpace: "nowrap", background: tab === tb.id ? t.accent : "transparent", color: tab === tb.id ? "#fff" : t.textMuted, border: `1px solid ${tab === tb.id ? t.accent : "transparent"}` }}>{tb.label}</button>
        ))}
      </div>

      {tab === "general" && (
        <div style={s.card}>
          <BizNameEditor bizName={bizName} onSave={onSaveBizName} s={s} t={t} />
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", paddingTop: 16, borderTop: `1px solid ${t.border}` }}>
            <div>
              <div style={{ fontSize: 15, fontWeight: 600, color: t.text }}>Dark mode</div>
              <div style={{ fontSize: 13, color: t.textMuted }}>Currently: {theme === "dark" ? "Dark" : "Light"}</div>
            </div>
            <button onClick={onToggleTheme} style={{ width: 52, height: 28, borderRadius: 14, border: "none", cursor: "pointer", background: theme === "dark" ? t.accent : t.border, position: "relative", flexShrink: 0 }}>
              <div style={{ width: 22, height: 22, borderRadius: "50%", background: "#fff", position: "absolute", top: 3, left: theme === "dark" ? 27 : 3, transition: "left 0.2s" }} />
            </button>
          </div>
        </div>
      )}

      {tab === "products" && (
        <div>
          <div style={{ display: "flex", justifyContent: "flex-end", marginBottom: 12 }}>
            <button style={s.btnP} onClick={openAddP}>+ Add product</button>
          </div>
          <div style={{ ...s.card, padding: "0 14px" }}>
            {products.map((p) => (
              <div key={p.id} style={s.row}>
                <div style={{ flex: 1, minWidth: 0, marginRight: 8 }}>
                  <div style={{ fontSize: 14, fontWeight: 600, color: t.text }}>{p.name}</div>
                  <div style={{ fontSize: 12, color: t.textFaint }}>{fmtR(p.price)} · Stock: {p.stock}</div>
                </div>
                <div style={{ display: "flex", gap: 8, flexShrink: 0 }}>
                  <button style={{ ...s.btnS, padding: "7px 12px", fontSize: 13 }} onClick={() => openEditP(p)}>Edit</button>
                  <button style={s.btnD} onClick={() => onSaveProducts(products.filter((x) => x.id !== p.id))}>Delete</button>
                </div>
              </div>
            ))}
          </div>
          {(addingP || editP) && (
            <Modal title={addingP ? "Add product" : `Edit — ${editP?.name}`} onClose={() => { setAddingP(false); setEditP(null); }} t={t}>
              {(["name", "price", "stock", "threshold"] as const).map((k) => (
                <div key={k} style={{ marginBottom: 14 }}>
                  <label style={s.label}>{{ name: "Name", price: "Price (R)", stock: "Stock", threshold: "Low stock alert at" }[k]}</label>
                  <input style={s.input} type={k === "name" ? "text" : "number"} value={pf[k]} onChange={(e) => setPf((prev) => ({ ...prev, [k]: e.target.value }))} />
                </div>
              ))}
              <div style={{ marginBottom: 18 }}>
                <label style={s.label}>Category</label>
                <select style={{ ...s.input }} value={pf.catId} onChange={(e) => setPf((prev) => ({ ...prev, catId: e.target.value }))}>
                  <option value="">No category</option>
                  {categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                </select>
              </div>
              <div style={{ display: "flex", gap: 10 }}>
                <button style={{ ...s.btnS, flex: 1 }} onClick={() => { setAddingP(false); setEditP(null); }}>Cancel</button>
                <button style={{ ...s.btnP, flex: 1 }} onClick={saveP}>Save</button>
              </div>
            </Modal>
          )}
        </div>
      )}

      {tab === "categories" && (
        <div style={{ ...s.card, padding: "0 14px" }}>
          <div style={{ display: "flex", gap: 10, padding: "14px 0", borderBottom: `1px solid ${t.border}` }}>
            <input style={{ ...s.input, flex: 1 }} placeholder="New category name" value={catInput} onChange={(e) => setCatInput(e.target.value)} onKeyDown={(e) => e.key === "Enter" && addCat()} />
            <button style={s.btnP} onClick={addCat}>Add</button>
          </div>
          {categories.map((c) => (
            <div key={c.id} style={s.row}>
              <span style={{ fontSize: 15, color: t.text }}>{c.name}</span>
              <button style={s.btnD} onClick={() => onSaveCategories(categories.filter((x) => x.id !== c.id))}>Delete</button>
            </div>
          ))}
        </div>
      )}

      {tab === "users" && (
        <div>
          <div style={{ display: "flex", justifyContent: "flex-end", marginBottom: 12 }}>
            <button style={s.btnP} onClick={() => setAddingU(true)}>+ Add user</button>
          </div>
          <div style={{ ...s.card, padding: "0 14px" }}>
            {users.map((u) => (
              <div key={u.id} style={s.row}>
                <div>
                  <div style={{ fontSize: 14, fontWeight: 600, color: t.text }}>{u.name}</div>
                  <div style={{ fontSize: 12, color: t.textFaint, textTransform: "capitalize" }}>{u.role} · PIN: {"•".repeat(u.pin.length)}</div>
                </div>
                {u.id !== currentUser.id && <button style={s.btnD} onClick={() => onSaveUsers(users.filter((x) => x.id !== u.id))}>Remove</button>}
              </div>
            ))}
          </div>
          {addingU && (
            <Modal title="Add user" onClose={() => setAddingU(false)} t={t}>
              <div style={{ marginBottom: 14 }}><label style={s.label}>Name</label><input style={s.input} value={uf.name} onChange={(e) => setUf((p) => ({ ...p, name: e.target.value }))} /></div>
              <div style={{ marginBottom: 14 }}><label style={s.label}>PIN (4–6 digits)</label><input style={s.input} type="password" maxLength={6} value={uf.pin} onChange={(e) => setUf((p) => ({ ...p, pin: e.target.value }))} /></div>
              <div style={{ marginBottom: 20 }}>
                <label style={s.label}>Role</label>
                <select style={{ ...s.input }} value={uf.role} onChange={(e) => setUf((p) => ({ ...p, role: e.target.value as Role }))}>
                  <option value="cashier">Cashier</option><option value="admin">Admin</option>
                </select>
              </div>
              <div style={{ display: "flex", gap: 10 }}>
                <button style={{ ...s.btnS, flex: 1 }} onClick={() => setAddingU(false)}>Cancel</button>
                <button style={{ ...s.btnP, flex: 1 }} onClick={saveU}>Add user</button>
              </div>
            </Modal>
          )}
        </div>
      )}
    </div>
  );
}

// ─── Root App ─────────────────────────────────────────────────────────────────

export default function App() {
  const [theme, setTheme] = useState<Theme>(() => load(SK.theme, "light"));
  const [bizName, setBizName] = useState<string>(() => load(SK.bizName, ""));
  const [users, setUsers] = useState<User[]>(() => load(SK.users, DEFAULT_USERS));
  const [categories, setCategories] = useState<Category[]>(() => load(SK.categories, DEFAULT_CATEGORIES));
  const [products, setProducts] = useState<Product[]>(() => load(SK.products, DEFAULT_PRODUCTS));
  const [transactions, setTransactions] = useState<Transaction[]>(() => load(SK.transactions, []));
  const [shifts, setShifts] = useState<Shift[]>(() => load(SK.shifts, []));
  const [parkedCarts, setParkedCarts] = useState<ParkedCart[]>(() => load(SK.parked, []));
  const [cart, setCart] = useState<CartItem[]>(() => load(SK.cart, []));

  const [currentUser, setCurrentUser] = useState<User | null>(null);
  const [cashierDisplayName, setCashierDisplayName] = useState<string | null>(null);
  const [needsNameEntry, setNeedsNameEntry] = useState(false);
  const [selectingUser, setSelectingUser] = useState<User | null>(null);
  const [view, setView] = useState<View>("pos");
  const [activeShift, setActiveShift] = useState<Shift | null>(null);

  const [logoTaps, setLogoTaps] = useState(0);
  const [showDevPin, setShowDevPin] = useState(false);
  const [devMode, setDevMode] = useState(false);
  const logoTapTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const t = tok(theme);

  // Persist everything
  useEffect(() => { persist(SK.theme, theme); }, [theme]);
  useEffect(() => { persist(SK.bizName, bizName); }, [bizName]);
  useEffect(() => { persist(SK.users, users); }, [users]);
  useEffect(() => { persist(SK.categories, categories); }, [categories]);
  useEffect(() => { persist(SK.products, products); }, [products]);
  useEffect(() => { persist(SK.transactions, transactions); }, [transactions]);
  useEffect(() => { persist(SK.shifts, shifts); }, [shifts]);
  useEffect(() => { persist(SK.parked, parkedCarts); }, [parkedCarts]);
  useEffect(() => { persist(SK.cart, cart); }, [cart]);

  const effectiveUser: User | null = useMemo(() => {
    if (!currentUser) return null;
    if (cashierDisplayName) return { ...currentUser, name: cashierDisplayName };
    return currentUser;
  }, [currentUser, cashierDisplayName]);

  const handleLogoTap = () => {
    const next = logoTaps + 1; setLogoTaps(next);
    if (logoTapTimer.current) clearTimeout(logoTapTimer.current);
    if (next >= DEV_SECRET_TAP_COUNT) { setLogoTaps(0); setShowDevPin(true); }
    else { logoTapTimer.current = setTimeout(() => setLogoTaps(0), 2000); }
  };

  const handleDevPin = (pin: string) => {
    setShowDevPin(false);
    checkDevPin(pin).then((ok) => { if (ok) setDevMode(true); });
  };

  const handleLogin = (pin: string) => {
    if (!selectingUser) return;
    hashPin(pin).then((hashed) => {
      if (selectingUser.pin === hashed) {
        setCurrentUser(selectingUser); setSelectingUser(null);
        if (selectingUser.role === "cashier") { setCashierDisplayName(null); setNeedsNameEntry(true); }
      } else { setSelectingUser(null); }
    });
  };

  // Start shift when cashier logs in (after name entry)
  const startShift = useCallback((user: User) => {
    const shift: Shift = {
      id: genId(), cashierId: user.id, cashierName: user.name,
      startTime: timeNow(), startDate: today(), open: true,
    };
    setShifts((prev) => [...prev, shift]);
    setActiveShift(shift);
  }, []);

  // End shift on switch
  const endShift = useCallback(() => {
    if (!activeShift) return;
    const closed = { ...activeShift, endTime: timeNow(), endDate: today(), open: false };
    setShifts((prev) => prev.map(s => s.id === activeShift.id ? closed : s));
    setActiveShift(null);
  }, [activeShift]);

  const handleVoid = useCallback((txId: string) => {
    setTransactions((prev) => prev.map((tx) => tx.id === txId ? { ...tx, voided: true } : tx));
    setProducts((ps) => {
      const tx = transactions.find((tx) => tx.id === txId);
      if (!tx) return ps;
      return ps.map((p) => { const item = tx.items.find((i) => i.product.id === p.id); return item ? { ...p, stock: p.stock + item.quantity } : p; });
    });
  }, [transactions]);

  const handleRefund = useCallback((txId: string) => {
    setTransactions((prev) => prev.map((tx) => tx.id === txId ? { ...tx, refunded: true } : tx));
    setProducts((ps) => {
      const tx = transactions.find((tx) => tx.id === txId);
      if (!tx) return ps;
      return ps.map((p) => { const item = tx.items.find((i) => i.product.id === p.id); return item ? { ...p, stock: p.stock + item.quantity } : p; });
    });
  }, [transactions]);

  const handleRestock = useCallback((productId: number, qty: number) => {
    setProducts((prev) => prev.map((p) => p.id === productId ? { ...p, stock: p.stock + qty } : p));
  }, []);

  const handleTransactionComplete = useCallback((tx: Transaction) => {
    const txWithShift = { ...tx, shiftId: activeShift?.id };
    setTransactions((prev) => [txWithShift, ...prev]);
  }, [activeShift]);

  const handleSwitch = () => {
    endShift();
    setCurrentUser(null); setCashierDisplayName(null);
    setNeedsNameEntry(false); setView("pos"); setCart([]);
  };

  // Dev mode
  if (devMode) {
    return <DevSettingsView users={users} bizName={bizName} t={t} onSaveUsers={setUsers} onSaveBizName={setBizName} onExit={() => setDevMode(false)} />;
  }

  // Login
  if (!currentUser) {
    return (
      <div style={{ minHeight: "100dvh", background: t.bg, display: "flex", alignItems: "center", justifyContent: "center", fontFamily: "Arial, sans-serif", padding: 20 }}>
        {showDevPin && <PinPad title="Developer Access" subtitle="Enter developer PIN" onSubmit={handleDevPin} onCancel={() => setShowDevPin(false)} t={t} />}
        {selectingUser && !showDevPin
          ? <PinPad title={`Welcome, ${selectingUser.name}`} subtitle="Enter your PIN to continue" onSubmit={handleLogin} onCancel={() => setSelectingUser(null)} t={t} />
          : !showDevPin && (
            <div style={{ background: t.surface, border: `1px solid ${t.border}`, borderRadius: 18, padding: 32, width: "100%", maxWidth: 360, textAlign: "center" }}>
              <div onClick={handleLogoTap} style={{ fontSize: 28, fontWeight: 800, color: t.text, marginBottom: 4, cursor: "default", userSelect: "none" }}>
                Zuko<span style={{ color: t.accent }}>POS</span>
              </div>
              <div style={{ fontSize: 14, color: t.textMuted, marginBottom: 28 }}>Select your account to sign in</div>
              <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                {users.map((u) => (
                  <button key={u.id} onClick={() => setSelectingUser(u)} style={{ padding: "14px 18px", borderRadius: 12, border: `1px solid ${t.border}`, background: t.surfaceAlt, cursor: "pointer", display: "flex", alignItems: "center", gap: 14, fontFamily: "inherit" }}>
                    <div style={{ width: 42, height: 42, borderRadius: "50%", background: t.accent, display: "flex", alignItems: "center", justifyContent: "center", color: "#fff", fontWeight: 700, fontSize: 17, flexShrink: 0 }}>{u.name[0].toUpperCase()}</div>
                    <div style={{ textAlign: "left" }}>
                      <div style={{ fontSize: 15, fontWeight: 600, color: t.text }}>{u.name}</div>
                      <div style={{ fontSize: 13, color: t.textMuted, textTransform: "capitalize" }}>{u.role}</div>
                    </div>
                  </button>
                ))}
              </div>
            </div>
          )}
      </div>
    );
  }

  // Cashier name entry + shift start
  if (needsNameEntry && currentUser) {
    return <CashierNameEntry t={t} onConfirm={(name) => {
      setCashierDisplayName(name);
      setNeedsNameEntry(false);
      startShift({ ...currentUser, name });
    }} />;
  }

  if (!effectiveUser) return null;

  // Admin also gets a shift when they log in (silent, no name entry)
  const navItems: { id: View; label: string }[] = [
    { id: "pos", label: "POS" },
    { id: "dashboard", label: "Dashboard" },
    { id: "reports", label: "Reports" },
    ...(effectiveUser.role === "admin" ? [{ id: "settings" as View, label: "Settings" }] : []),
  ];

  return (
    <div style={{ height: "100dvh", overflow: "hidden", background: t.bg, fontFamily: "Arial, sans-serif", display: "flex", flexDirection: "column" }}>
      <div style={{ background: t.surface, borderBottom: `1px solid ${t.border}`, padding: "0 16px", height: 52, display: "flex", alignItems: "center", justifyContent: "space-between", flexShrink: 0, zIndex: 10 }}>
        <div style={{ fontSize: 17, fontWeight: 800, color: t.text, letterSpacing: -0.3, whiteSpace: "nowrap" }}>Zuko<span style={{ color: t.accent }}>POS</span></div>
        <nav style={{ display: "flex", gap: 2, overflowX: "auto" }}>
          {navItems.map((item) => (
            <button key={item.id} onClick={() => setView(item.id)} style={{ padding: "6px 12px", borderRadius: 8, border: "none", background: view === item.id ? t.accent : "transparent", color: view === item.id ? "#fff" : t.textMuted, fontWeight: view === item.id ? 600 : 400, cursor: "pointer", fontSize: 13, fontFamily: "inherit", whiteSpace: "nowrap" }}>
              {item.label}
            </button>
          ))}
        </nav>
        <div style={{ display: "flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
          <span style={{ fontSize: 13, color: t.textMuted, maxWidth: 80, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{effectiveUser.name}</span>
          <button onClick={handleSwitch} style={{ padding: "5px 10px", borderRadius: 8, border: `1px solid ${t.border}`, background: t.surface, color: t.text, fontSize: 12, cursor: "pointer", fontFamily: "inherit", whiteSpace: "nowrap" }}>Switch</button>
        </div>
      </div>
      <div style={{ flex: 1, overflowY: "auto", overflowX: "hidden", WebkitOverflowScrolling: "touch" } as React.CSSProperties}>
        <div style={{ padding: view === "pos" ? 0 : 16 }}>
          {view === "pos" && (
            <POSView cart={cart} setCart={setCart} products={products} setProducts={setProducts}
              categories={categories} currentUser={effectiveUser} bizName={bizName} t={t}
              parkedCarts={parkedCarts} setParkedCarts={setParkedCarts}
              onTransactionComplete={handleTransactionComplete} />
          )}
          {view === "dashboard" && (
            <DashboardView products={products} transactions={transactions} currentUser={effectiveUser}
              users={users} categories={categories} bizName={bizName} shifts={shifts} t={t}
              onVoid={handleVoid} onRestock={handleRestock} onRefund={handleRefund} />
          )}
          {view === "reports" && (
            <ReportsView products={products} transactions={transactions} t={t} onExportCSV={() => exportCSV(transactions)} />
          )}
          {view === "settings" && effectiveUser.role === "admin" && (
            <SettingsView users={users} categories={categories} products={products} bizName={bizName}
              theme={theme} currentUser={effectiveUser} t={t}
              onSaveUsers={setUsers} onSaveCategories={setCategories} onSaveProducts={setProducts}
              onSaveBizName={setBizName} onToggleTheme={() => setTheme((th) => th === "light" ? "dark" : "light")} />
          )}
        </div>
      </div>
    </div>
  );
}