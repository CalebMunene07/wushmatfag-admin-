// ============================================================================
// admin.html — staff/admin dashboard: analytics, quotes & payments (with PDF
// receipt download/resend), shipments & tracking numbers, contact messages.
//
// Access is gated twice: this file checks profiles.role before rendering
// anything, AND the database's RLS policies (is_staff() in schema.sql) block
// non-staff from reading other people's quotes/shipments/messages even if
// they call the Supabase API directly — so this client-side check is just
// for a clean UI, not the real security boundary.
// ============================================================================

// ============================================================================
// admin/index.html — standalone staff dashboard: analytics, quotes & payments
// (with PDF receipt download/resend), shipments & tracking numbers, contact
// messages. Deployed independently from the marketing site (its own folder,
// can be hosted on its own subdomain/host), so it carries its OWN login form
// rather than assuming a session from the main site — browser storage
// (where Supabase keeps the session) doesn't cross origins.
//
// Access is gated twice: this file checks profiles.role before rendering
// anything, AND the database's RLS policies (is_staff() in schema.sql) block
// non-staff from reading other people's quotes/shipments/messages even if
// they call the Supabase API directly — so this client-side check is just
// for a clean UI, not the real security boundary.
// ============================================================================

let allQuotes = [];
let allShipments = [];
let allMessages = [];
let trackingByQuoteId = {};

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

  document.getElementById("quote-search").addEventListener("input", renderQuotes);
  document.getElementById("filter-quote-status").addEventListener("change", renderQuotes);
  document.getElementById("filter-payment-status").addEventListener("change", renderQuotes);
  document.getElementById("shipment-search").addEventListener("input", renderShipments);
  document.getElementById("filter-shipment-status").addEventListener("change", renderShipments);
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
}

// ----------------------------------------------------------------- Charts --
let chartInstances = {};

function renderCharts() {
  if (typeof Chart === "undefined") return; // Chart.js failed to load — skip silently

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

  // --- Quotes received, last 30 days -------------------------------------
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

  // --- Revenue collected, last 12 weeks -----------------------------------
  // Bucketed by the quote's created_at week (a reasonable proxy — this demo
  // flow doesn't store a separate "paid_at" timestamp).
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

  // --- Shipments by status --------------------------------------------------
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

  // --- Quotes by freight mode ------------------------------------------------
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
    });
  });

  tbody.querySelectorAll("[data-resend]").forEach((btn) => {
    btn.addEventListener("click", () => sendReceipt(btn.dataset.resend, btn));
  });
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
    // Refresh just this quote so the "Download PDF" link appears once the
    // receipt has been (re)generated.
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

// ---------------------------------------------------------------- Utils --
function escapeHtml(str) {
  const div = document.createElement("div");
  div.textContent = str == null ? "" : String(str);
  return div.innerHTML;
}
function escapeAttr(str) {
  return escapeHtml(str).replace(/"/g, "&quot;");
}