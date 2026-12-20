"use strict";

const POLL_INTERVAL_MS = 1000; // counters refresh every ~2 s; polling at 1 s pins down when (see monitor.js)
const HISTORY_SECONDS = 300;
const STORE_PREFS = "arista-dashboard.prefs";      // localStorage: address + username
const STORE_SESSION = "arista-dashboard.session";  // sessionStorage: + password, gone when the tab closes

const $ = (id) => document.getElementById(id);

const state = {
  monitor: null,
  client: null,
  snap: null,
  everConnected: false,
  rows: new Map(),      // name -> { tr, cells, canvas }
  groupRows: new Map(), // group -> tr
  filter: "all",
  query: "",
};

// ---------- formatting ----------

function fmtUnits(v, units) {
  if (v == null || Number.isNaN(v)) return "—";
  let i = 0;
  while (Math.abs(v) >= 1000 && i < units.length - 1) { v /= 1000; i++; }
  const digits = i === 0 ? 0 : v < 10 ? 2 : v < 100 ? 1 : 0;
  return `${v.toFixed(digits)} ${units[i]}`;
}
const fmtBps = (v) => fmtUnits(v, ["bps", "Kbps", "Mbps", "Gbps", "Tbps"]);
const fmtPps = (v) => fmtUnits(v, ["pps", "Kpps", "Mpps", "Gpps"]);

function fmtSpeed(bw) {
  if (!bw) return "—";
  if (bw >= 1e9) return `${+(bw / 1e9).toFixed(1)}G`;
  if (bw >= 1e6) return `${+(bw / 1e6).toFixed(0)}M`;
  return `${bw}`;
}

function fmtUptime(sec) {
  if (sec == null) return "";
  sec = Math.floor(sec);
  const d = Math.floor(sec / 86400), h = Math.floor((sec % 86400) / 3600), m = Math.floor((sec % 3600) / 60);
  return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`;
}

const STATUS_TEXT = { connected: "Connected", notconnect: "No link", disabled: "Disabled", errdisabled: "Err-disabled" };

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

/** Human explanation for an EapiError, as HTML. */
function explainError(err, baseUrl) {
  if (err?.kind === "network") {
    const url = escapeHtml(baseUrl);
    return `Can't reach the switch at ${url}. Usually one of:
      <ul>
        <li>The certificate isn't accepted yet: open <a href="${url}" target="_blank" rel="noopener">${url}</a>,
            accept the warning, then come back and retry.</li>
        <li>CORS isn't enabled for this page: on the switch, under <code>management api http-commands</code>,
            add <code>cors allowed-origin ${escapeHtml(location.origin)}</code>.</li>
        <li>The address is wrong, or the switch isn't reachable from this computer.</li>
      </ul>`;
  }
  return escapeHtml(err?.message || String(err));
}

// ---------- sign-in ----------

function loadPrefs() {
  try { return JSON.parse(localStorage.getItem(STORE_PREFS)) || {}; } catch { return {}; }
}

function loadSession() {
  try { return JSON.parse(sessionStorage.getItem(STORE_SESSION)); } catch { return null; }
}

function showLogin(errorHtml) {
  $("dash-view").hidden = true;
  $("login-view").hidden = false;
  const f = $("login-form");
  const prefs = loadPrefs();
  if (!f.address.value) f.address.value = prefs.address || "";
  if (!f.username.value) f.username.value = prefs.username || "";
  $("login-error").hidden = !errorHtml;
  $("login-error").innerHTML = errorHtml || "";
  $("login-submit").disabled = false;
  $("login-submit").textContent = "Connect";
  (f.address.value ? (f.username.value ? f.password : f.username) : f.address).focus();
}

function connect({ address, username, password }) {
  stopMonitor();
  state.client = new EapiClient(address, username, password);
  state.everConnected = false;
  state.monitor = new SwitchMonitor(state.client, onSnapshot,
    { intervalMs: POLL_INTERVAL_MS, historySeconds: HISTORY_SECONDS });
  state.monitor.start();
}

function stopMonitor() {
  state.monitor?.stop();
  state.monitor = null;
  state.snap = null;
  for (const r of state.rows.values()) r.tr.remove();
  for (const g of state.groupRows.values()) g.remove();
  state.rows.clear();
  state.groupRows.clear();
}

$("login-form").addEventListener("submit", (ev) => {
  ev.preventDefault();
  const f = ev.target;
  const creds = {
    address: EapiClient.normalizeAddress(f.address.value),
    username: f.username.value.trim(),
    password: f.password.value,
  };
  localStorage.setItem(STORE_PREFS, JSON.stringify({ address: creds.address, username: creds.username }));
  if (f.remember.checked) sessionStorage.setItem(STORE_SESSION, JSON.stringify(creds));
  else sessionStorage.removeItem(STORE_SESSION);
  $("login-submit").disabled = true;
  $("login-submit").textContent = "Connecting…";
  $("login-error").hidden = true;
  connect(creds);
});

$("signout").addEventListener("click", () => {
  stopMonitor();
  sessionStorage.removeItem(STORE_SESSION);
  $("login-form").password.value = "";
  showLogin();
});

// ---------- rendering ----------

function renderHeader(s) {
  const sys = s.system || {};
  $("hostname").textContent = sys.hostname || "Switch";
  document.title = `${sys.hostname || "Switch"} · dashboard`;
  const bits = [sys.model, sys.version && `EOS ${sys.version}`, sys.serial && `S/N ${sys.serial}`,
                sys.uptime != null && `up ${fmtUptime(sys.uptime)}`].filter(Boolean);
  $("sysmeta").textContent = bits.join(" · ") || "—";

  const sum = s.summary || {};
  $("c-ports").textContent = sum.portsTotal != null ? `${sum.portsUp} / ${sum.portsTotal}` : "—";
  $("c-in").textContent = fmtBps(sum.inBps);
  $("c-out").textContent = fmtBps(sum.outBps);
  $("c-err").textContent = sum.portsWithErrors ?? "—";

  $("banner").hidden = s.ok;
  if (!s.ok) $("banner").innerHTML = `Lost contact with the switch, retrying. ${explainError(s.error, state.client.baseUrl)}`;
}

function makeRow() {
  const tr = document.createElement("tr");
  const names = ["name", "desc", "status", "speed num", "mtu num", "vlan", "in num", "out num", "utilcell",
                 "inpps num", "outpps num", "errs num", "sparkcell"];
  const cells = {};
  for (const n of names) {
    const td = document.createElement("td");
    td.className = n;
    tr.appendChild(td);
    cells[n.split(" ")[0]] = td;
  }
  cells.name.innerHTML = `<span class="name"></span>`;
  cells.utilcell.innerHTML = `<div class="util"><div class="bar"><div class="fill"></div></div><span class="pct"></span></div>`;
  const canvas = document.createElement("canvas");
  canvas.className = "spark";
  cells.sparkcell.appendChild(canvas);
  return { tr, cells, canvas };
}

function updateRow(row, i) {
  const c = row.cells;
  c.name.firstChild.textContent = i.name;
  c.name.title = i.membership;
  c.desc.textContent = i.description;
  c.desc.title = i.description;
  c.status.innerHTML = `<span class="pill ${escapeHtml(i.linkStatus)}">${escapeHtml(STATUS_TEXT[i.linkStatus] || i.linkStatus)}</span>`;
  c.speed.textContent = i.linkStatus === "connected" ? fmtSpeed(i.bandwidth) : "—";
  c.speed.title = i.type || "";
  c.mtu.textContent = i.mtu ?? "—";
  c.vlan.textContent = i.vlan;
  c.in.textContent = fmtBps(i.inBps);
  c.out.textContent = fmtBps(i.outBps);
  c.inpps.textContent = fmtPps(i.inPps);
  c.outpps.textContent = fmtPps(i.outPps);

  const pct = i.util == null ? null : Math.min(1, i.util) * 100;
  const fill = c.utilcell.querySelector(".fill");
  fill.style.width = `${pct ?? 0}%`;
  fill.className = "fill" + (pct >= 95 ? " bad" : pct >= 80 ? " warn" : "");
  c.utilcell.querySelector(".pct").textContent = pct == null ? "" : pct < 1 && pct > 0 ? "<1%" : `${pct.toFixed(0)}%`;

  const e = i.errors;
  const totalErr = e.in + e.out;
  c.errs.textContent = totalErr.toLocaleString();
  c.errs.classList.toggle("has", totalErr > 0);
  c.errs.title = `in ${e.in} · out ${e.out} · FCS ${e.fcs} · align ${e.align} · symbol ${e.symbol} · runts ${e.runts} · giants ${e.giants}\n` +
                 `discards: in ${i.discards.in} · out ${i.discards.out}`;

  row.tr.classList.toggle("down", i.linkStatus !== "connected");
  row.tr.classList.toggle("idle", !(i.inBps > 0 || i.outBps > 0));
  drawSpark(row.canvas, state.monitor?.history.get(i.name) || []);
}

function drawSpark(canvas, hist) {
  const w = 120, h = 26, dpr = window.devicePixelRatio || 1;
  if (canvas.width !== w * dpr) {
    canvas.width = w * dpr; canvas.height = h * dpr;
    canvas.style.width = `${w}px`; canvas.style.height = `${h}px`;
  }
  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  if (hist.length < 2) return;

  const now = Date.now() / 1000, t0 = now - HISTORY_SECONDS;
  let max = 1000;
  for (const [, a, b] of hist) max = Math.max(max, a, b);
  const css = getComputedStyle(document.documentElement);
  const x = (t) => ((t - t0) / HISTORY_SECONDS) * w;
  const y = (v) => h - 2 - (v / max) * (h - 4);

  for (const [idx, color] of [[1, css.getPropertyValue("--in")], [2, css.getPropertyValue("--out")]]) {
    ctx.beginPath();
    hist.forEach((p, k) => (k ? ctx.lineTo(x(p[0]), y(p[idx])) : ctx.moveTo(x(p[0]), y(p[idx]))));
    ctx.strokeStyle = color.trim();
    ctx.lineWidth = 1.25;
    ctx.stroke();
  }
}

function visible(i) {
  if (state.filter === "connected" && i.linkStatus !== "connected") return false;
  if (state.filter === "active" && !(i.inBps > 0 || i.outBps > 0)) return false;
  if (state.query) {
    const hay = `${i.name} ${i.description} ${i.vlan}`.toLowerCase();
    if (!hay.includes(state.query)) return false;
  }
  return true;
}

const GROUP_TITLE = { Ethernet: "Ethernet ports", "Port-Channel": "Port-Channels" };

function renderTable() {
  const s = state.snap;
  if (!s?.interfaces) return;
  const tbody = $("rows");
  const seen = new Set();
  const groupCount = new Map();
  let lastGroup = null;
  let cursor = null; // keep DOM order in sync with snapshot order without rebuilding rows

  const place = (el) => {
    const next = cursor ? cursor.nextSibling : tbody.firstChild;
    if (el !== next) tbody.insertBefore(el, next);
    cursor = el;
  };

  for (const i of s.interfaces) {
    if (i.group !== lastGroup) {
      lastGroup = i.group;
      let g = state.groupRows.get(i.group);
      if (!g) {
        g = document.createElement("tr");
        g.className = "group";
        g.innerHTML = `<td colspan="13"></td>`;
        state.groupRows.set(i.group, g);
      }
      place(g);
    }
    let row = state.rows.get(i.name);
    if (!row) { row = makeRow(); state.rows.set(i.name, row); }
    seen.add(i.name);
    const show = visible(i);
    row.tr.hidden = !show;
    if (show) groupCount.set(i.group, (groupCount.get(i.group) || 0) + 1);
    updateRow(row, i);
    place(row.tr);
  }
  for (const [name, row] of state.rows) {
    if (!seen.has(name)) { row.tr.remove(); state.rows.delete(name); }
  }
  for (const [group, g] of state.groupRows) {
    const n = groupCount.get(group) || 0;
    g.hidden = n === 0;
    g.firstChild.textContent = `${GROUP_TITLE[group] || group} · ${n}`;
  }
}

// ---------- live updates ----------

function onSnapshot(s) {
  if (!s.ok && !state.everConnected) {
    // First attempt failed: back to the sign-in form with the reason.
    const baseUrl = state.client.baseUrl;
    stopMonitor();
    if (s.error?.kind === "auth") sessionStorage.removeItem(STORE_SESSION);
    showLogin(explainError(s.error, baseUrl));
    return;
  }
  if (!s.ok && s.error?.kind === "auth") {
    // Password changed while we were connected.
    stopMonitor();
    sessionStorage.removeItem(STORE_SESSION);
    showLogin(explainError(s.error));
    return;
  }
  if (s.ok && !state.everConnected) {
    state.everConnected = true;
    $("login-view").hidden = true;
    $("dash-view").hidden = false;
  }
  state.snap = s;
  renderHeader(s);
  renderTable();
  setConn(s.ok ? "live" : "down", s.ok ? "Live" : "Switch unreachable");
}

function setConn(cls, text) {
  $("conn").className = `conn ${cls}`;
  $("conn-text").textContent = text;
}

setInterval(() => {
  const s = state.snap;
  if (!s?.ok) return;
  const age = Date.now() / 1000 - s.polledAt;
  $("conn-text").textContent = age > 5 ? `Stale · ${Math.round(age)}s ago` : "Live";
}, 1000);

// ---------- controls ----------

$("filter").addEventListener("click", (ev) => {
  const b = ev.target.closest("button");
  if (!b) return;
  state.filter = b.dataset.f;
  for (const x of $("filter").children) x.classList.toggle("on", x === b);
  renderTable();
});
$("search").addEventListener("input", (ev) => {
  state.query = ev.target.value.trim().toLowerCase();
  renderTable();
});

// ---------- start ----------

const saved = loadSession();
if (saved?.address && saved?.username) {
  $("login-view").hidden = false; // shown with "Connecting…" until the first poll answers
  const f = $("login-form");
  f.address.value = saved.address;
  f.username.value = saved.username;
  $("login-submit").disabled = true;
  $("login-submit").textContent = "Connecting…";
  connect(saved);
} else {
  showLogin();
}
