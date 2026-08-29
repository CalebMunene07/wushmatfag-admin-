// ============================================================================
// admin/index.html — standalone staff dashboard: analytics, quotes & payments
// (with PDF receipt download/resend), shipments & tracking numbers, contact
// messages, PLUS the Clearing & Forwarding Calculator (transactions, pending
// payments, analytics, CSV export). Deployed independently from the
// marketing site, carries its OWN login form rather than assuming a session
// from the main site — browser storage (where Supabase keeps the session)
// doesn't cross origins.
//
// Access is gated twice: this file checks profiles.role before rendering
// anything, AND the database's RLS policies block non-staff from reading
// other people's quotes/shipments/messages even if they call the Supabase
// API directly — so this client-side check is just for a clean UI, not the
// real security boundary.
//
// -----------------------------------------------------------------------
// CALCULATOR SECTION — reads from the REAL `clearing_payments` table (the
// one clearing-stk-push.ts inserts into and clearing-stk-callback.ts
// updates). Earlier versions of this file assumed a `clearing_calculations`
// table with invented columns (cargo_category, total_amount, mpesa_receipt)
// that never existed — this version uses the actual schema:
//   calc_type ('vehicle' | 'cargo' | 'hs'), consignee_name, email, phone,
//   item_description, cif_value, customs_value, import_duty, excise_duty,
//   vat_amount, idf_amount, rdl_amount, cf_commission, documentation_fee,
//   handling_or_inspection_fee, calculator_fee, total_payable,
//   calc_breakdown (jsonb), account_reference, checkout_request_id,
//   mpesa_receipt_number, status, failure_reason, invoice_id,
//   created_at, paid_at.
//
// IMPORTANT: total_payable is the amount actually charged via M-Pesa
// (the KES 200 calculator fee) — it is NOT the customer's estimated duty
// total. The estimated duty/levy total lives in calc_breakdown.estimated_total
// (and is reconstructable from the itemized columns above it). Every stat
// and table in this file keeps that distinction explicit rather than
// treating total_payable as "revenue from clearing," which it isn't.
// -----------------------------------------------------------------------
// ============================================================================

let allQuotes = [];
let allShipments = [];
let allMessages = [];
let trackingByQuoteId = {};

// Calculator data
let allCalcs = [];

// calc_type labels used across the calculator (must match calculator.html / clearing.js)
const CALC_TYPE_LABELS = {
  vehicle: "Vehicle Import",
  cargo: "General Cargo",
  hs: "HS Code Lookup",
};
const CALC_FEE = 200; // KES — the only amount ever actually charged per calculation

document.addEventListener("DOMContentLoaded", async () => {
  // Header has no hamburger/menu in the standalone admin shell (no page nav
  // to collapse) — just measure its real height so .admin-wrap's top padding
  // clears it exactly, same trick the main site's nav.js does.
  const header = document.querySelector(".site-header");
  if (header) {
    const setHeaderHeightVar = () => document.documentElement.style.setProperty("--header-h", `${header.offsetHeight}px`);
    setHeaderHeightVar();
    window.addEventListener("resize", setHeaderHeightVar);
  }

  wireSidebar();
  wireCalcModal();

  await checkAccess();
});

async function checkAccess() {
  const gate = document.getElementById("admin-gate");
  const heroWrap = document.getElementById("admin-hero");
  const main = document.getElementById("admin-main");
  const userLabel = document.getElementById("admin-user-label");
  const logoutLink = document.getElementById("logout-link");

  const { data: { user } } = await supabaseClient.auth.getUser();

  if (!user) {
    renderLoginForm(gate);
    main.style.display = "none";
    if (userLabel) userLabel.textContent = "";
    return;
  }

  const { data: profile, error: profileError } = await supabaseClient
    .from("profiles").select("role").eq("id", user.id).single();

  if (profileError || !profile || !["staff", "admin"].includes(profile.role)) {
    gate.innerHTML = `
      <h1>Access denied</h1>
      <p>${escapeHtml(user.email)} is signed in but isn't a staff account.
      If you believe this is a mistake, contact an administrator.</p>
      <p style="margin-top:20px;"><button id="denied-logout" class="btn btn-dark">Log out</button></p>`;
    document.getElementById("denied-logout").addEventListener("click", async () => {
      await supabaseClient.auth.signOut();
      checkAccess();
    });
    main.style.display = "none";
    return;
  }

  if (userLabel) userLabel.textContent = user.email;
  gate.style.display = "none";
  if (heroWrap) heroWrap.style.display = "none";
  main.style.display = "block";

  if (logoutLink) {
    logoutLink.addEventListener("click", async (e) => {
      e.preventDefault();
      await supabaseClient.auth.signOut();
      window.location.reload();
    });
  }

  await loadEverything();
  await loadCalculatorData();

  document.getElementById("quote-search").addEventListener("input", renderQuotes);
  document.getElementById("filter-quote-status").addEventListener("change", renderQuotes);
  document.getElementById("filter-payment-status").addEventListener("change", renderQuotes);
  document.getElementById("shipment-search").addEventListener("input", renderShipments);
  document.getElementById("filter-shipment-status").addEventListener("change", renderShipments);

  // Calculator filters + export
  document.getElementById("calc-search").addEventListener("input", renderCalcTransactions);
  document.getElementById("calc-filter-status").addEventListener("change", renderCalcTransactions);
  document.getElementById("calc-filter-type").addEventListener("change", renderCalcTransactions);
  document.getElementById("calc-export-btn").addEventListener("click", exportCalcCSV);
}

function renderLoginForm(gate) {
  gate.style.display = "block";
  gate.innerHTML = `
    <h1>Admin sign in</h1>
    <p>Staff and admin accounts only.</p>
    <form id="admin-login-form" style="text-align:left; margin-top:24px;">
      <div class="field">
        <label>Email</label>
        <input type="email" name="email" required autocomplete="username">
      </div>
      <div class="field">
        <label>Password</label>
        <div class="password-field">
          <input type="password" name="password" id="admin-password-input" required autocomplete="current-password">
          <button type="button" id="toggle-password" class="password-toggle" aria-label="Show password">Show</button>
        </div>
      </div>
      <button type="submit" class="btn btn-dark btn-block">Log in</button>
      <p id="admin-login-msg" class="form-msg"></p>
    </form>`;

  document.getElementById("toggle-password").addEventListener("click", (e) => {
    const input = document.getElementById("admin-password-input");
    const btn = e.currentTarget;
    const isHidden = input.type === "password";
    input.type = isHidden ? "text" : "password";
    btn.textContent = isHidden ? "Hide" : "Show";
    btn.setAttribute("aria-label", isHidden ? "Hide password" : "Show password");
  });

  document.getElementById("admin-login-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const form = e.target;
    const msg = document.getElementById("admin-login-msg");
    const submitBtn = form.querySelector("button[type=submit]");
    submitBtn.disabled = true;
    msg.textContent = "";

    const { error } = await supabaseClient.auth.signInWithPassword({
      email: form.email.value.trim(),
      password: form.password.value,
    });

    if (error) {
      submitBtn.disabled = false;
      msg.textContent = error.message || "Couldn't sign in — check your email and password.";
      msg.classList.add("error");
      return;
    }

    checkAccess();
  });
}

async function loadEverything() {
  const [quotesRes, shipmentsRes, messagesRes] = await Promise.all([
    supabaseClient.from("quotes").select("*").order("created_at", { ascending: false }),
    supabaseClient.from("shipments").select("*").order("updated_at", { ascending: false }),
    supabaseClient.from("contact_messages").select("*").order("created_at", { ascending: false }),
  ]);

  allQuotes = quotesRes.data || [];
  allShipments = shipmentsRes.data || [];
  allMessages = messagesRes.data || [];

  trackingByQuoteId = {};
  allShipments.forEach((s) => {
    if (s.quote_id) trackingByQuoteId[s.quote_id] = s.tracking_number;
  });

  renderStats();
  renderCharts();
  renderQuotes();
  renderQuotesPreview();
  renderShipments();
  renderMessages();
}

function renderStats() {
  const paidQuotes = allQuotes.filter((q) => q.payment_status === "paid");
  const revenue = paidQuotes.reduce((sum, q) => sum + (Number(q.payment_amount) || 0), 0);
  const activeShipments = allShipments.filter((s) => !["delivered", "cancelled"].includes(s.status));
  const delivered = allShipments.filter((s) => s.status === "delivered");
  const unread = allMessages.filter((m) => !m.is_read);

  document.getElementById("stat-quotes").textContent = allQuotes.length;
  document.getElementById("stat-pending").textContent = allQuotes.filter((q) => q.status === "pending").length;
  document.getElementById("stat-revenue").textContent = revenue > 0 ? `KES ${revenue.toLocaleString()}` : "KES 0";
  document.getElementById("stat-shipments").textContent = activeShipments.length;
  document.getElementById("stat-delivered").textContent = delivered.length;
  document.getElementById("stat-messages").textContent = unread.length;

  const msgBadge = document.getElementById("sidebar-msg-badge");
  if (msgBadge) {
    if (unread.length > 0) { msgBadge.textContent = unread.length; msgBadge.style.display = "inline-block"; }
    else msgBadge.style.display = "none";
  }
}

// ----------------------------------------------------------------- Charts --
let chartInstances = {};

function renderCharts() {
  if (typeof Chart === "undefined") return;

  Object.values(chartInstances).forEach((c) => c.destroy());
  chartInstances = {};

  const gridColor = "rgba(17, 17, 17, 0.06)";
  const tickColor = "rgba(17, 17, 17, 0.55)";
  const baseOptions = {
    responsive: true,
    plugins: { legend: { display: false } },
    scales: {
      x: { grid: { display: false }, ticks: { color: tickColor, font: { size: 11 } } },
      y: { beginAtZero: true, grid: { color: gridColor }, ticks: { color: tickColor, font: { size: 11 }, precision: 0 } },
    },
  };

  const days = [];
  for (let i = 29; i >= 0; i--) {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    d.setDate(d.getDate() - i);
    days.push(d);
  }
  const quoteCounts = days.map((day) => {
    const next = new Date(day); next.setDate(next.getDate() + 1);
    return allQuotes.filter((q) => {
      const t = new Date(q.created_at);
      return t >= day && t < next;
    }).length;
  });
  chartInstances.quotesTimeline = new Chart(document.getElementById("chart-quotes-timeline"), {
    type: "bar",
    data: {
      labels: days.map((d) => d.toLocaleDateString(undefined, { month: "short", day: "numeric" })),
      datasets: [{ data: quoteCounts, backgroundColor: "#1034A6", borderRadius: 3, maxBarThickness: 14 }],
    },
    options: { ...baseOptions, scales: { ...baseOptions.scales, x: { ...baseOptions.scales.x, ticks: { ...baseOptions.scales.x.ticks, maxTicksLimit: 8 } } } },
  });

  const weeks = [];
  for (let i = 11; i >= 0; i--) {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    d.setDate(d.getDate() - d.getDay() - i * 7);
    weeks.push(d);
  }
  const paidQuotes = allQuotes.filter((q) => q.payment_status === "paid");
  const revenueByWeek = weeks.map((weekStart) => {
    const next = new Date(weekStart); next.setDate(next.getDate() + 7);
    return paidQuotes
      .filter((q) => { const t = new Date(q.created_at); return t >= weekStart && t < next; })
      .reduce((sum, q) => sum + (Number(q.payment_amount) || 0), 0);
  });
  chartInstances.revenueTimeline = new Chart(document.getElementById("chart-revenue-timeline"), {
    type: "bar",
    data: {
      labels: weeks.map((d) => d.toLocaleDateString(undefined, { month: "short", day: "numeric" })),
      datasets: [{ data: revenueByWeek, backgroundColor: "#d7263d", borderRadius: 3, maxBarThickness: 20 }],
    },
    options: {
      ...baseOptions,
      plugins: { legend: { display: false }, tooltip: { callbacks: { label: (ctx) => `KES ${ctx.parsed.y.toLocaleString()}` } } },
      scales: { ...baseOptions.scales, y: { ...baseOptions.scales.y, ticks: { ...baseOptions.scales.y.ticks, callback: (v) => `${v / 1000}k` } } },
    },
  });

  const statusColors = {
    quote_requested: "#94a3b8", booked: "#378ADD", picked_up: "#378ADD",
    in_transit: "#EF9F27", customs_clearance: "#EF9F27", out_for_delivery: "#EF9F27",
    delivered: "#22c55e", delayed: "#e24b4a", cancelled: "#94a3b8",
  };
  const shipmentStatusCounts = {};
  allShipments.forEach((s) => { shipmentStatusCounts[s.status] = (shipmentStatusCounts[s.status] || 0) + 1; });
  const shipmentLabels = Object.keys(shipmentStatusCounts);
  chartInstances.shipmentStatus = new Chart(document.getElementById("chart-shipment-status"), {
    type: "doughnut",
    data: {
      labels: shipmentLabels.map((s) => s.replace(/_/g, " ")),
      datasets: [{
        data: shipmentLabels.map((s) => shipmentStatusCounts[s]),
        backgroundColor: shipmentLabels.map((s) => statusColors[s] || "#94a3b8"),
        borderWidth: 2, borderColor: "#ffffff",
      }],
    },
    options: {
      responsive: true,
      cutout: "62%",
      plugins: { legend: { position: "bottom", labels: { color: tickColor, font: { size: 11 }, boxWidth: 10, padding: 12 } } },
    },
  });
  if (!shipmentLabels.length) {
    document.getElementById("chart-shipment-status").closest(".chart-card").querySelector(".chart-card-title").insertAdjacentHTML("afterend", '<p class="empty-note" style="margin:0;">No shipments yet.</p>');
  }

  const modeColors = { sea: "#1034A6", air: "#378ADD", road: "#EF9F27", multimodal: "#d7263d" };
  const modeCounts = {};
  allQuotes.forEach((q) => { modeCounts[q.mode] = (modeCounts[q.mode] || 0) + 1; });
  const modeLabels = Object.keys(modeCounts);
  chartInstances.quoteMode = new Chart(document.getElementById("chart-quote-mode"), {
    type: "bar",
    data: {
      labels: modeLabels,
      datasets: [{
        data: modeLabels.map((m) => modeCounts[m]),
        backgroundColor: modeLabels.map((m) => modeColors[m] || "#94a3b8"),
        borderRadius: 3, maxBarThickness: 40,
      }],
    },
    options: { ...baseOptions, indexAxis: "y" },
  });
}

function renderQuotes() {
  const tbody = document.getElementById("quotes-tbody");
  const search = document.getElementById("quote-search").value.trim().toLowerCase();
  const statusFilter = document.getElementById("filter-quote-status").value;
  const paymentFilter = document.getElementById("filter-payment-status").value;

  let rows = allQuotes.filter((q) => {
    if (statusFilter && q.status !== statusFilter) return false;
    if (paymentFilter && q.payment_status !== paymentFilter) return false;
    if (search) {
      const haystack = `${q.full_name} ${q.email} ${q.origin} ${q.destination}`.toLowerCase();
      if (!haystack.includes(search)) return false;
    }
    return true;
  });

  if (!rows.length) {
    tbody.innerHTML = `<tr><td colspan="7" class="empty-note">No quotes match your filters.</td></tr>`;
    return;
  }

  tbody.innerHTML = rows.map((q) => {
    const tracking = trackingByQuoteId[q.id];
    const payLabel = (q.payment_status || "unpaid");
    const payNote = q.payment_reference
      ? `<div class="cell-secondary">${escapeHtml(q.payment_reference)}${q.payment_amount ? ` · KES ${Number(q.payment_amount).toLocaleString()}` : ""}</div>`
      : "";

    const receiptCell = q.receipt_url
      ? `<div class="row-actions">
           <a class="btn-xs" href="${escapeAttr(q.receipt_url)}" target="_blank" rel="noopener">Download PDF</a>
           <button data-resend="${q.id}">Resend</button>
         </div>`
      : (q.payment_status === "paid"
          ? `<div class="row-actions"><button data-resend="${q.id}">Generate &amp; Send</button></div>`
          : `<span class="cell-secondary">—</span>`);

    return `
      <tr data-quote-row="${q.id}">
        <td>
          <div class="primary">${escapeHtml(q.full_name)}</div>
          <div class="cell-secondary">${escapeHtml(q.email)}</div>
        </td>
        <td>
          <div class="primary">${escapeHtml(q.origin)} → ${escapeHtml(q.destination)}</div>
          <div class="cell-secondary">${escapeHtml(q.mode)}</div>
        </td>
        <td>
          <select class="status-select" data-quote-status="${q.id}">
            ${["pending", "reviewed", "quoted", "accepted", "declined", "expired"]
              .map((s) => `<option value="${s}" ${s === q.status ? "selected" : ""}>${s}</option>`).join("")}
          </select>
        </td>
        <td>
          <span class="pay-badge ${escapeAttr(payLabel)}">${escapeHtml(payLabel)}</span>
          ${payNote}
        </td>
        <td class="mono">${tracking ? escapeHtml(tracking) : "<span class=\"cell-secondary\">—</span>"}</td>
        <td>${receiptCell}</td>
        <td class="cell-secondary">${new Date(q.created_at).toLocaleDateString()}</td>
      </tr>`;
  }).join("");

  tbody.querySelectorAll("[data-quote-status]").forEach((select) => {
    select.addEventListener("change", async (e) => {
      const id = e.target.dataset.quoteStatus;
      const newStatus = e.target.value;
      e.target.disabled = true;
      const { error } = await supabaseClient.from("quotes").update({ status: newStatus }).eq("id", id);
      e.target.disabled = false;
      if (error) {
        alert("Couldn't update status: " + error.message);
        return;
      }
      const q = allQuotes.find((x) => x.id === id);
      if (q) q.status = newStatus;
      renderStats();
    });
  });

  tbody.querySelectorAll("[data-resend]").forEach((btn) => {
    btn.addEventListener("click", () => sendReceipt(btn.dataset.resend, btn));
  });
}

function renderQuotesPreview() {
  const tbody = document.getElementById("quotes-tbody-preview");
  if (!tbody) return;

  const rows = allQuotes.slice(0, 6);
  if (!rows.length) {
    tbody.innerHTML = `<tr><td colspan="7" class="empty-note">No quotes yet.</td></tr>`;
    return;
  }

  tbody.innerHTML = rows.map((q) => {
    const tracking = trackingByQuoteId[q.id];
    const payLabel = (q.payment_status || "unpaid");
    return `
      <tr>
        <td>
          <div class="primary">${escapeHtml(q.full_name)}</div>
          <div class="cell-secondary">${escapeHtml(q.email)}</div>
        </td>
        <td>
          <div class="primary">${escapeHtml(q.origin)} → ${escapeHtml(q.destination)}</div>
          <div class="cell-secondary">${escapeHtml(q.mode)}</div>
        </td>
        <td><span class="pay-badge unpaid">${escapeHtml(q.status)}</span></td>
        <td><span class="pay-badge ${escapeAttr(payLabel)}">${escapeHtml(payLabel)}</span></td>
        <td class="mono">${tracking ? escapeHtml(tracking) : "<span class=\"cell-secondary\">—</span>"}</td>
        <td>${q.receipt_url ? `<a class="btn-xs" href="${escapeAttr(q.receipt_url)}" target="_blank" rel="noopener">PDF</a>` : `<span class="cell-secondary">—</span>`}</td>
        <td class="cell-secondary">${new Date(q.created_at).toLocaleDateString()}</td>
      </tr>`;
  }).join("");
}

async function sendReceipt(quoteId, btn) {
  const originalLabel = btn.textContent;
  btn.disabled = true;
  btn.textContent = "Sending…";
  try {
    const { data, error } = await supabaseClient.functions.invoke("send-receipt-email", {
      body: { quote_id: quoteId },
    });
    if (error) throw error;
    const { data: fresh } = await supabaseClient.from("quotes").select("*").eq("id", quoteId).single();
    if (fresh) {
      const idx = allQuotes.findIndex((x) => x.id === quoteId);
      if (idx !== -1) allQuotes[idx] = fresh;
    }
    renderQuotes();
  } catch (err) {
    btn.disabled = false;
    btn.textContent = originalLabel;
    alert("Couldn't send the receipt. Make sure the send-receipt-email function is deployed and RESEND_API_KEY is set.\n\n" + (err.message || err));
  }
}

// ------------------------------------------------------------- Shipments --
function renderShipments() {
  const tbody = document.getElementById("shipments-tbody");
  const search = document.getElementById("shipment-search").value.trim().toLowerCase();
  const statusFilter = document.getElementById("filter-shipment-status").value;

  let rows = allShipments.filter((s) => {
    if (statusFilter && s.status !== statusFilter) return false;
    if (search) {
      const haystack = `${s.tracking_number} ${s.origin} ${s.destination}`.toLowerCase();
      if (!haystack.includes(search)) return false;
    }
    return true;
  });

  if (!rows.length) {
    tbody.innerHTML = `<tr><td colspan="6" class="empty-note">No shipments match your filters.</td></tr>`;
    return;
  }

  tbody.innerHTML = rows.map((s) => `
    <tr>
      <td class="mono">${escapeHtml(s.tracking_number)}</td>
      <td>${escapeHtml(s.origin)} → ${escapeHtml(s.destination)}</td>
      <td class="cell-secondary">${escapeHtml(s.mode)}</td>
      <td>
        <select class="status-select" data-shipment-status="${s.id}">
          ${["quote_requested", "booked", "picked_up", "in_transit", "customs_clearance", "out_for_delivery", "delivered", "delayed", "cancelled"]
            .map((st) => `<option value="${st}" ${st === s.status ? "selected" : ""}>${st.replace(/_/g, " ")}</option>`).join("")}
        </select>
      </td>
      <td class="cell-secondary">${s.carrier ? escapeHtml(s.carrier) : "—"}</td>
      <td class="cell-secondary">${new Date(s.updated_at).toLocaleDateString()}</td>
    </tr>`).join("");

  tbody.querySelectorAll("[data-shipment-status]").forEach((select) => {
    select.addEventListener("change", async (e) => {
      const id = e.target.dataset.shipmentStatus;
      const newStatus = e.target.value;
      e.target.disabled = true;
      const { error } = await supabaseClient.from("shipments").update({ status: newStatus }).eq("id", id);
      e.target.disabled = false;
      if (error) {
        alert("Couldn't update status: " + error.message);
        return;
      }
      const s = allShipments.find((x) => x.id === id);
      if (s) s.status = newStatus;
      renderStats();
    });
  });
}

// -------------------------------------------------------------- Messages --
function renderMessages() {
  const tbody = document.getElementById("messages-tbody");

  if (!allMessages.length) {
    tbody.innerHTML = `<tr><td colspan="5" class="empty-note">No messages yet.</td></tr>`;
    return;
  }

  tbody.innerHTML = allMessages.map((m) => `
    <tr>
      <td>
        <div class="primary">${escapeHtml(m.full_name)}</div>
        <div class="cell-secondary">${escapeHtml(m.email)}${m.phone ? " · " + escapeHtml(m.phone) : ""}</div>
      </td>
      <td>
        <div class="primary">${m.subject ? escapeHtml(m.subject) : "(no subject)"}</div>
        <div class="cell-secondary">${escapeHtml((m.message || "").slice(0, 90))}${(m.message || "").length > 90 ? "…" : ""}</div>
      </td>
      <td class="cell-secondary">${new Date(m.created_at).toLocaleDateString()}</td>
      <td>${m.is_read ? `<span class="pay-badge unpaid">Read</span>` : `<span class="pay-badge pending">Unread</span>`}</td>
      <td>
        <div class="row-actions">
          <button data-toggle-read="${m.id}" data-current="${m.is_read}">${m.is_read ? "Mark unread" : "Mark read"}</button>
        </div>
      </td>
    </tr>`).join("");

  tbody.querySelectorAll("[data-toggle-read]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = btn.dataset.toggleRead;
      const newVal = btn.dataset.current !== "true";
      btn.disabled = true;
      const { error } = await supabaseClient.from("contact_messages").update({ is_read: newVal }).eq("id", id);
      btn.disabled = false;
      if (error) {
        alert("Couldn't update message: " + error.message);
        return;
      }
      const m = allMessages.find((x) => x.id === id);
      if (m) m.is_read = newVal;
      renderMessages();
      renderStats();
    });
  });
}

// ============================================================================
// SIDEBAR NAVIGATION
// ============================================================================
function wireSidebar() {
  const items = document.querySelectorAll(".admin-nav-item[data-page]");
  items.forEach((item) => {
    item.addEventListener("click", () => goPage(item.dataset.page));
  });
}

function goPage(pageName) {
  document.querySelectorAll(".admin-page").forEach((p) => p.classList.remove("is-active"));
  document.querySelectorAll(".admin-nav-item[data-page]").forEach((n) => n.classList.remove("is-active"));

  const page = document.getElementById(`page-${pageName}`);
  const nav = document.querySelector(`.admin-nav-item[data-page="${pageName}"]`);
  if (page) page.classList.add("is-active");
  if (nav) nav.classList.add("is-active");

  if (pageName === "calc-analytics") renderCalcAnalytics();
  if (pageName === "calc-pending") renderCalcPending();
  if (pageName === "calc-transactions") renderCalcTransactions();

  document.getElementById("admin-content")?.scrollTo?.({ top: 0 });
  window.scrollTo({ top: 0, behavior: "smooth" });
}

// ============================================================================
// CLEARING CALCULATOR DATA + RENDERING
// Reads clearing_payments — the table clearing-stk-push.ts inserts a
// 'pending' row into on STK push, and clearing-stk-callback.ts updates to
// 'completed' (with mpesa_receipt_number) or 'failed' once Safaricom
// confirms the KES 200 calculator-fee payment.
// ============================================================================

async function loadCalculatorData() {
  try {
    const { data, error } = await supabaseClient
      .from("clearing_payments")
      .select("*")
      .order("created_at", { ascending: false });
    if (error) throw error;
    allCalcs = data || [];
  } catch (err) {
    console.error("Couldn't load clearing_payments:", err.message || err);
    allCalcs = [];
  }

  renderCalcDashboardStats();
  renderCalcTransactions();
  renderCalcCharts();

  const pendingBadge = document.getElementById("sidebar-pending-badge");
  const pendingCount = allCalcs.filter((c) => c.status === "pending").length;
  if (pendingBadge) {
    if (pendingCount > 0) { pendingBadge.textContent = pendingCount; pendingBadge.style.display = "inline-block"; }
    else pendingBadge.style.display = "none";
  }
}

function calcFmtKES(n) {
  return "KES " + Number(n || 0).toLocaleString("en-KE", { maximumFractionDigits: 0 });
}
function calcFmtKESFull(n) {
  return "KES " + Number(n || 0).toLocaleString("en-KE", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
function calcStatusBadge(status) {
  const s = status || "pending";
  return `<span class="pay-badge ${escapeAttr(s)}">${escapeHtml(s)}</span>`;
}
// The customer's estimated duty/levy total — informational only, never
// what was actually charged. Falls back through calc_breakdown in case a
// row predates the itemized columns being populated directly.
function calcEstimatedTotal(c) {
  if (c.calc_breakdown && c.calc_breakdown.estimated_total != null) return Number(c.calc_breakdown.estimated_total);
  const parts = [c.cif_value, c.import_duty, c.excise_duty, c.vat_amount, c.idf_amount, c.rdl_amount, c.cf_commission, c.documentation_fee, c.handling_or_inspection_fee, c.calculator_fee];
  if (parts.every((p) => p == null)) return null;
  return parts.reduce((sum, p) => sum + (parseFloat(p) || 0), 0);
}

// ---- Dashboard snapshot stat cards ----
function renderCalcDashboardStats() {
  const completed = allCalcs.filter((c) => c.status === "completed");
  const pending = allCalcs.filter((c) => c.status === "pending");
  const today = allCalcs.filter((c) => new Date(c.created_at).toDateString() === new Date().toDateString());

  // Real revenue: sum of what was actually charged (should equal
  // completed.length * CALC_FEE, but summing total_payable directly is
  // the source of truth in case the fee amount ever changes).
  const feeRevenue = completed.reduce((sum, c) => sum + (parseFloat(c.total_payable) || 0), 0);
  const totalCIF = completed.reduce((sum, c) => sum + (parseFloat(c.cif_value) || 0), 0);
  const estimatedTotals = completed.map(calcEstimatedTotal).filter((v) => v != null);
  const avgEstimated = estimatedTotals.length ? estimatedTotals.reduce((a, b) => a + b, 0) / estimatedTotals.length : 0;

  const set = (id, val) => { const el = document.getElementById(id); if (el) el.textContent = val; };
  set("calc-stat-total", allCalcs.length);
  set("calc-stat-fee-revenue", calcFmtKES(feeRevenue));
  set("calc-stat-pending", pending.length);
  set("calc-stat-cif", calcFmtKES(totalCIF));
  set("calc-stat-avg", calcFmtKES(avgEstimated)); // label in HTML: "Avg. Estimated Duty Total / Calc"
  set("calc-stat-today", today.length);
}

// ---- Transactions table (with search + filters) ----
function renderCalcTransactions() {
  const tbody = document.getElementById("calc-tbody");
  if (!tbody) return;

  const search = (document.getElementById("calc-search")?.value || "").trim().toLowerCase();
  const statusFilter = document.getElementById("calc-filter-status")?.value || "";
  const typeFilter = document.getElementById("calc-filter-type")?.value || "";

  let rows = allCalcs.filter((c) => {
    if (statusFilter && c.status !== statusFilter) return false;
    if (typeFilter && c.calc_type !== typeFilter) return false;
    if (search) {
      const haystack = `${c.consignee_name || ""} ${c.email || ""} ${c.mpesa_receipt_number || ""} ${c.account_reference || ""}`.toLowerCase();
      if (!haystack.includes(search)) return false;
    }
    return true;
  });

  if (!rows.length) {
    tbody.innerHTML = `<tr><td colspan="8" class="empty-note">No calculator submissions match your filters.</td></tr>`;
    return;
  }

  tbody.innerHTML = rows.map((c) => {
    const estTotal = calcEstimatedTotal(c);
    return `
    <tr>
      <td>
        <div class="primary">${escapeHtml(c.consignee_name || "—")}</div>
        <div class="cell-secondary">${escapeHtml(c.email || "")}</div>
      </td>
      <td>${escapeHtml(CALC_TYPE_LABELS[c.calc_type] || c.calc_type || "—")}</td>
      <td class="mono">${c.cif_value != null ? calcFmtKESFull(c.cif_value) : "—"}</td>
      <td class="mono">${estTotal != null ? calcFmtKESFull(estTotal) : "—"}</td>
      <td class="mono">${calcFmtKESFull(c.total_payable)}</td>
      <td class="mono">${escapeHtml(c.mpesa_receipt_number || "—")}</td>
      <td>${calcStatusBadge(c.status)}</td>
      <td class="cell-secondary">${new Date(c.created_at).toLocaleString()}</td>
      <td><div class="row-actions"><button class="calc-view-btn" data-calc-view="${c.id}">View</button></div></td>
    </tr>`;
  }).join("");

  tbody.querySelectorAll("[data-calc-view]").forEach((btn) => {
    btn.addEventListener("click", () => openCalcDetail(btn.dataset.calcView));
  });
}

// ---- Pending payments table ----
function renderCalcPending() {
  const tbody = document.getElementById("calc-pending-tbody");
  if (!tbody) return;

  const rows = allCalcs.filter((c) => c.status === "pending");
  if (!rows.length) {
    tbody.innerHTML = `<tr><td colspan="8" class="empty-note">No pending calculator payments. All clear.</td></tr>`;
    return;
  }

  tbody.innerHTML = rows.map((c) => {
    const estTotal = calcEstimatedTotal(c);
    return `
    <tr>
      <td class="primary">${escapeHtml(c.consignee_name || "—")}</td>
      <td>${escapeHtml(c.email || "—")}</td>
      <td>${escapeHtml(c.phone || "—")}</td>
      <td>${escapeHtml(CALC_TYPE_LABELS[c.calc_type] || c.calc_type || "—")}</td>
      <td class="mono">${c.cif_value != null ? calcFmtKESFull(c.cif_value) : "—"}</td>
      <td class="mono">${estTotal != null ? calcFmtKESFull(estTotal) : "—"}</td>
      <td class="mono" style="font-size:11.5px;">${escapeHtml((c.checkout_request_id || "").slice(0, 26))}${(c.checkout_request_id || "").length > 26 ? "…" : ""}</td>
      <td class="cell-secondary">${new Date(c.created_at).toLocaleString()}</td>
    </tr>`;
  }).join("");
}

// ---- Charts: dashboard mini charts (30-day timeline + type donut) ----
let calcChartInstances = {};

function renderCalcCharts() {
  if (typeof Chart === "undefined") return;

  ["calcTimeline", "calcType"].forEach((k) => { if (calcChartInstances[k]) calcChartInstances[k].destroy(); });

  const timelineEl = document.getElementById("chart-calc-timeline");
  const typeEl = document.getElementById("chart-calc-category"); // canvas id kept as-is in HTML; now renders calc_type
  if (!timelineEl || !typeEl) return;

  const completed = allCalcs.filter((c) => c.status === "completed");

  const days = [];
  for (let i = 29; i >= 0; i--) {
    const d = new Date(); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() - i);
    days.push(d);
  }
  const counts = days.map((day) => {
    const next = new Date(day); next.setDate(next.getDate() + 1);
    return completed.filter((c) => { const t = new Date(c.created_at); return t >= day && t < next; }).length;
  });
  calcChartInstances.calcTimeline = new Chart(timelineEl, {
    type: "line",
    data: {
      labels: days.map((d) => d.toLocaleDateString(undefined, { month: "short", day: "numeric" })),
      datasets: [{
        data: counts, borderColor: "#1034A6", backgroundColor: "rgba(16,52,166,0.08)",
        fill: true, tension: 0.35, pointRadius: 2,
      }],
    },
    options: {
      responsive: true,
      plugins: { legend: { display: false } },
      scales: {
        x: { grid: { display: false }, ticks: { color: "rgba(17,17,17,0.55)", font: { size: 10 }, maxTicksLimit: 8 } },
        y: { beginAtZero: true, ticks: { precision: 0, color: "rgba(17,17,17,0.55)", font: { size: 11 } }, grid: { color: "rgba(17,17,17,0.06)" } },
      },
    },
  });

  const typeCount = {};
  allCalcs.forEach((c) => { const k = c.calc_type || "other"; typeCount[k] = (typeCount[k] || 0) + 1; });
  const typeKeys = Object.keys(typeCount);
  const colors = ["#1034A6", "#d7263d", "#22c55e", "#EF9F27"];
  calcChartInstances.calcType = new Chart(typeEl, {
    type: "doughnut",
    data: {
      labels: typeKeys.map((k) => CALC_TYPE_LABELS[k] || k),
      datasets: [{ data: typeKeys.map((k) => typeCount[k]), backgroundColor: colors, borderWidth: 2, borderColor: "#fff" }],
    },
    options: {
      responsive: true, cutout: "62%",
      plugins: { legend: { position: "bottom", labels: { font: { size: 10 }, boxWidth: 10, padding: 10 } } },
    },
  });
}

// ---- Analytics page: stat cards + charts + type performance table ----
let calcAnalyticsCharts = {};

function renderCalcAnalytics() {
  const rows = allCalcs;
  const completed = rows.filter((c) => c.status === "completed");
  const now = new Date();
  const thisMonth = completed.filter((c) => {
    const d = new Date(c.created_at);
    return d.getMonth() === now.getMonth() && d.getFullYear() === now.getFullYear();
  });
  const conv = rows.length ? ((completed.length / rows.length) * 100).toFixed(1) + "%" : "0%";
  const feeRevenue = completed.reduce((sum, c) => sum + (parseFloat(c.total_payable) || 0), 0);

  const typeCount = {};
  rows.forEach((c) => { const k = c.calc_type || "other"; typeCount[k] = (typeCount[k] || 0) + 1; });
  const topType = Object.entries(typeCount).sort((a, b) => b[1] - a[1])[0];

  const set = (id, val) => { const el = document.getElementById(id); if (el) el.textContent = val; };
  set("calc-a-conv", conv);
  set("calc-a-fee", calcFmtKES(feeRevenue));
  set("calc-a-topcat", topType ? (CALC_TYPE_LABELS[topType[0]] || topType[0]) : "—");
  set("calc-a-month", thisMonth.length);

  if (typeof Chart === "undefined") return;
  ["revType", "status"].forEach((k) => { if (calcAnalyticsCharts[k]) calcAnalyticsCharts[k].destroy(); });

  const revTypeEl = document.getElementById("chart-calc-rev-cat"); // canvas id kept as-is; renders by calc_type now
  const statusEl = document.getElementById("chart-calc-status");

  if (revTypeEl) {
    // "Revenue" here is the estimated duty/levy total the customer saw —
    // useful for gauging shipment value by type, kept clearly separate
    // from the KES 200 fee actually collected (shown in the stat card
    // above and in the fee column of the category table below).
    const typeEst = {};
    completed.forEach((c) => {
      const k = c.calc_type || "other";
      const est = calcEstimatedTotal(c) || 0;
      typeEst[k] = (typeEst[k] || 0) + est;
    });
    const tk = Object.keys(typeEst);
    const colors = ["#1034A6", "#d7263d", "#22c55e", "#EF9F27"];
    calcAnalyticsCharts.revType = new Chart(revTypeEl, {
      type: "bar",
      data: { labels: tk.map((k) => CALC_TYPE_LABELS[k] || k), datasets: [{ data: tk.map((k) => typeEst[k]), backgroundColor: colors, borderRadius: 5 }] },
      options: {
        responsive: true,
        plugins: { legend: { display: false }, tooltip: { callbacks: { label: (ctx) => calcFmtKES(ctx.parsed.y) } } },
        scales: { x: { grid: { display: false } }, y: { beginAtZero: true, ticks: { callback: (v) => `${v / 1000}k` } } },
      },
    });
  }

  if (statusEl) {
    const statCount = { completed: 0, pending: 0, failed: 0, cancelled: 0 };
    rows.forEach((c) => { if (statCount[c.status] !== undefined) statCount[c.status]++; });
    calcAnalyticsCharts.status = new Chart(statusEl, {
      type: "pie",
      data: {
        labels: ["Completed", "Pending", "Failed", "Cancelled"],
        datasets: [{ data: [statCount.completed, statCount.pending, statCount.failed, statCount.cancelled], backgroundColor: ["#22c55e", "#EF9F27", "#d7263d", "#94a3b8"], borderWidth: 2, borderColor: "#fff" }],
      },
      options: { responsive: true, plugins: { legend: { position: "bottom", labels: { font: { size: 10 }, boxWidth: 10 } } } },
    });
  }

  // Type performance table (canvas/table ids kept from the original
  // "category" naming in the HTML — content is now calc_type-based)
  const tbody = document.getElementById("calc-category-tbody");
  if (tbody) {
    const types = Object.keys(CALC_TYPE_LABELS);
    const html = types.map((t) => {
      const typeRows = rows.filter((r) => r.calc_type === t);
      if (!typeRows.length) return "";
      const typeCompleted = typeRows.filter((r) => r.status === "completed");
      const avgCIF = typeCompleted.length
        ? typeCompleted.reduce((s, r) => s + (parseFloat(r.cif_value) || 0), 0) / typeCompleted.length
        : 0;
      const totalEstimated = typeCompleted.reduce((s, r) => s + (calcEstimatedTotal(r) || 0), 0);
      const calcFees = typeCompleted.reduce((s, r) => s + (parseFloat(r.total_payable) || 0), 0);
      return `<tr>
        <td class="primary">${escapeHtml(CALC_TYPE_LABELS[t])}</td>
        <td>${typeRows.length}</td>
        <td>${typeCompleted.length}</td>
        <td class="mono">${calcFmtKES(avgCIF)}</td>
        <td class="mono">${calcFmtKES(totalEstimated)}</td>
        <td class="mono">${calcFmtKES(calcFees)}</td>
      </tr>`;
    }).join("");
    tbody.innerHTML = html || `<tr><td colspan="6" class="empty-note">No calculator data yet.</td></tr>`;
  }
}

// ---- Detail modal (used by Transactions + Pending pages) ----
function wireCalcModal() {
  const overlay = document.getElementById("calc-modal-overlay");
  const closeBtn = document.getElementById("calc-modal-close");
  if (!overlay || !closeBtn) return;
  closeBtn.addEventListener("click", () => overlay.classList.remove("is-open"));
  overlay.addEventListener("click", (e) => { if (e.target === overlay) overlay.classList.remove("is-open"); });
}

// Renders the breakdown directly from the stored itemized columns — no
// recomputation of duty/excise/VAT here. If a column is null (e.g. an
// older row, or a type that doesn't use it — customs_value only applies
// to vehicle calcs), its line is simply omitted rather than guessed at.
function openCalcDetail(id) {
  const c = allCalcs.find((x) => String(x.id) === String(id));
  if (!c) return;

  const estTotal = calcEstimatedTotal(c);

  const breakdownRows = [
    ["CIF Value", c.cif_value],
    ["Customs Value (after depreciation)", c.customs_value],
    ["Import Duty", c.import_duty],
    ["Excise Duty", c.excise_duty],
    ["VAT", c.vat_amount],
    ["IDF", c.idf_amount],
    ["Railways Levy (RDL)", c.rdl_amount],
    ["C&F Commission", c.cf_commission],
    ["Documentation Fee", c.documentation_fee],
    ["Handling / Inspection Fee", c.handling_or_inspection_fee],
  ].filter(([, v]) => v != null);

  const breakdownHtml = breakdownRows.length
    ? `<table class="calc-mini-table">
         <thead><tr><th>Item</th><th>Amount</th></tr></thead>
         <tbody>
           ${breakdownRows.map(([label, v]) => `<tr><td>${escapeHtml(label)}</td><td>${calcFmtKESFull(v)}</td></tr>`).join("")}
           ${estTotal != null ? `<tr class="calc-total-row"><td>ESTIMATED TOTAL (not charged)</td><td>${calcFmtKESFull(estTotal)}</td></tr>` : ""}
         </tbody>
       </table>`
    : `<p class="empty-note">No itemized breakdown stored for this submission.</p>`;

  document.getElementById("calc-modal-body").innerHTML = `
    <div class="calc-detail-grid">
      <div class="calc-detail-item"><div class="calc-detail-label">Consignee</div><div class="calc-detail-val">${escapeHtml(c.consignee_name || "—")}</div></div>
      <div class="calc-detail-item"><div class="calc-detail-label">Status</div><div class="calc-detail-val">${calcStatusBadge(c.status)}</div></div>
      <div class="calc-detail-item"><div class="calc-detail-label">Email</div><div class="calc-detail-val">${escapeHtml(c.email || "—")}</div></div>
      <div class="calc-detail-item"><div class="calc-detail-label">Phone</div><div class="calc-detail-val">${escapeHtml(c.phone || "—")}</div></div>
      <div class="calc-detail-item"><div class="calc-detail-label">Type</div><div class="calc-detail-val">${escapeHtml(CALC_TYPE_LABELS[c.calc_type] || c.calc_type || "—")}</div></div>
      <div class="calc-detail-item"><div class="calc-detail-label">Submitted</div><div class="calc-detail-val">${new Date(c.created_at).toLocaleString()}</div></div>
      <div class="calc-detail-item"><div class="calc-detail-label">Account Reference</div><div class="calc-detail-val">${escapeHtml(c.account_reference || "—")}</div></div>
      <div class="calc-detail-item"><div class="calc-detail-label">M-Pesa Receipt</div><div class="calc-detail-val">${escapeHtml(c.mpesa_receipt_number || "Not yet paid")}</div></div>
      <div class="calc-detail-item"><div class="calc-detail-label">Calculator Fee Charged</div><div class="calc-detail-val">${calcFmtKESFull(c.total_payable)}${c.paid_at ? ` · paid ${new Date(c.paid_at).toLocaleString()}` : ""}</div></div>
      ${c.failure_reason ? `<div class="calc-detail-item"><div class="calc-detail-label">Failure Reason</div><div class="calc-detail-val">${escapeHtml(c.failure_reason)}</div></div>` : ""}
      ${c.item_description ? `<div class="calc-detail-item full"><div class="calc-detail-label">Item</div><div class="calc-detail-val">${escapeHtml(c.item_description)}</div></div>` : ""}
      <div class="calc-detail-item full">
        <div class="calc-detail-label" style="margin-bottom:8px;">Estimated Duty &amp; Levy Breakdown <span class="cell-secondary">(informational — only ${calcFmtKESFull(c.total_payable)} was actually charged)</span></div>
        ${breakdownHtml}
      </div>
    </div>`;

  document.getElementById("calc-modal-overlay").classList.add("is-open");
}

// ---- CSV export ----
async function exportCalcCSV() {
  const from = document.getElementById("calc-export-from").value;
  const to = document.getElementById("calc-export-to").value;
  const status = document.getElementById("calc-export-status").value;
  const msgEl = document.getElementById("calc-export-msg");

  let query = supabaseClient.from("clearing_payments").select("*").order("created_at", { ascending: false });
  if (status) query = query.eq("status", status);
  if (from) query = query.gte("created_at", `${from}T00:00:00`);
  if (to) query = query.lte("created_at", `${to}T23:59:59`);

  const { data, error } = await query;
  if (error) { msgEl.textContent = "Export failed: " + error.message; return; }
  if (!data || !data.length) { msgEl.textContent = "No records found for the selected filters."; return; }

  const cols = [
    "id", "created_at", "consignee_name", "email", "phone", "calc_type",
    "cif_value", "import_duty", "excise_duty", "vat_amount", "idf_amount",
    "rdl_amount", "cf_commission", "documentation_fee", "handling_or_inspection_fee",
    "total_payable", "mpesa_receipt_number", "status", "account_reference",
    "checkout_request_id", "paid_at",
  ];
  const csv = [
    cols.join(","),
    ...data.map((r) => cols.map((c) => `"${String(r[c] ?? "").replace(/"/g, '""')}"`).join(",")),
  ].join("\n");

  const blob = new Blob([csv], { type: "text/csv" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `wushmat-clearing-calculator-${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  URL.revokeObjectURL(url);
  msgEl.textContent = `Exported ${data.length} record${data.length !== 1 ? "s" : ""}.`;
}

// ---------------------------------------------------------------- Utils --
function escapeHtml(str) {
  const div = document.createElement("div");
  div.textContent = str == null ? "" : String(str);
  return div.innerHTML;
}
function escapeAttr(str) {
  return escapeHtml(str).replace(/"/g, "&quot;");
}
