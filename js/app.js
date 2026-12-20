"use strict";

const POLL_INTERVAL_MS = 1000; // counters refresh every ~2 s; polling at 1 s pins down when (see monitor.js)
const HISTORY_SECONDS = 300;
const STORE_PREFS = "arista-dashboard.prefs";      // localStorage: address + username
const STORE_SESSION = "arista-dashboard.session";  // sessionStorage: + password, gone when the tab closes

const $ = (id) => document.getElementById(id);

const state = {
  monitor: null,
  client: null,
  config: null,         // SwitchConfig (config.js)
  apiIfaces: [],        // interfaces eAPI is reached through: edits always auto-revert
  panel: null,          // open drawer (panel.js)
  timed: null,          // applied change waiting for Keep / auto-revert
  unsaved: "",          // running vs startup diff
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
const fmtBytes = (v) => fmtUnits(v, ["B", "KB", "MB", "GB", "TB", "PB"]);

/** "since boot (18d)" or "since cleared 28m ago" for an interface's counters. */
function countersSince(i) {
  if (i.clearedAt != null) return `since cleared ${fmtAge(Date.now() / 1000 - i.clearedAt)} ago`;
  const up = state.snap?.system?.uptime;
  return up != null ? `since boot (${fmtAge(up)} ago)` : "since boot";
}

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

/** Compact age: 45s, 12m, 3h, 21d. */
function fmtAge(sec) {
  if (sec == null || !Number.isFinite(sec)) return "";
  sec = Math.max(0, sec);
  if (sec < 60) return `${Math.floor(sec)}s`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m`;
  if (sec < 86400) return `${Math.floor(sec / 3600)}h`;
  return `${Math.floor(sec / 86400)}d`;
}

/** Events per second: 0.03, 2.4, 57, 1.2K */
function fmtEventRate(v) {
  if (v < 1) return v.toFixed(2);
  if (v < 10) return v.toFixed(1);
  if (v < 1000) return v.toFixed(0);
  return `${(v / 1000).toFixed(1)}K`;
}

// Switch timestamps (link changes, STP) are in the switch's clock, which may be off from ours.
const clockOffset = () => state.snap?.system?.clockOffset || 0;
const switchNow = () => Date.now() / 1000 + clockOffset();
const fmtSwitchTime = (ts) => new Date((ts - clockOffset()) * 1000).toLocaleString();

const normMac = (s) => String(s || "").toLowerCase().replace(/[^0-9a-f]/g, "");
/** The search box holds (part of) a MAC address: at least 4 hex digits, any separators. */
function macQuery() {
  const q = state.query;
  return q && /^[0-9a-f:.\-]+$/i.test(q) && normMac(q).length >= 4 ? normMac(q) : null;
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
  state.config = new SwitchConfig(state.client);
  state.everConnected = false;
  state.monitor = new SwitchMonitor(state.client, onSnapshot,
    { intervalMs: POLL_INTERVAL_MS, historySeconds: HISTORY_SECONDS });
  state.monitor.start();
}

function stopMonitor() {
  state.monitor?.stop();
  state.monitor = null;
  if (state.panel) closeDrawer();
  clearInterval(state.unsavedTicker);
  clearInterval(state.timedTicker);
  showView("ports");
  stopEvents();
  state.vlans = null;
  state.selected.clear();
  state.timed = null;
  state.unsaved = "";
  $("notice").hidden = true;
  $("unsaved-btn").hidden = true;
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
  // In and out track each other on a switch (what comes in goes out), so one number is enough.
  $("c-tput").textContent = fmtBps(sum.inBps);
  $("c-tput-card").title = `In ${fmtBps(sum.inBps)} · out ${fmtBps(sum.outBps)} across all Ethernet ports.\n` +
    "They match closely: the switch forwards what it receives (minus drops and its own traffic, plus flooding).";
  $("c-total").textContent = fmtBytes(sum.inOctets);
  const up = s.system?.uptime;
  $("c-total-sub").textContent = `switched since boot${up != null ? ` (${fmtAge(up)})` : ""}` +
    (sum.portsCleared ? ` · ${sum.portsCleared} port${sum.portsCleared > 1 ? "s" : ""} cleared since` : "");
  $("c-total-card").title = `In ${fmtBytes(sum.inOctets)} · out ${fmtBytes(sum.outOctets)} across all Ethernet ports, ` +
    "from the interface counters." + (sum.portsCleared ? " Ports whose counters were cleared count only since then." : "");
  $("c-err").textContent = sum.portsDropping ?? "—";
  renderHealth(s.health);

  $("banner").hidden = s.ok;
  if (!s.ok) $("banner").innerHTML = `Lost contact with the switch, retrying. ${explainError(s.error, state.client.baseUrl)}`;
}

// ---------- hardware strip ----------

function chip(label, value, level, title, key) {
  return `<div class="chip ${level}"${key ? ` data-key="${key}"` : ""} title="${escapeHtml(title)}"><span class="dot"></span>` +
         `<span class="k">${label}</span><span class="v">${escapeHtml(value)}</span></div>`;
}

function renderHealth(h) {
  if (!h) return;
  const chips = [];
  const cpu = h.cpu || {};
  if (cpu.cpu != null) {
    chips.push(chip("CPU", `${Math.round(cpu.cpu)}%`, cpu.cpu >= 90 ? "bad" : cpu.cpu >= 70 ? "warn" : "ok",
      cpu.load ? `Load average ${cpu.load.join(" / ")} (1 / 5 / 15 min)` : ""));
  }
  if (cpu.mem != null) {
    const gib = (kib) => (kib / 1048576).toFixed(1);
    chips.push(chip("Memory", `${Math.round(cpu.mem)}%`, cpu.mem >= 90 ? "bad" : cpu.mem >= 80 ? "warn" : "ok",
      `${gib(cpu.memUsedKiB)} of ${gib(cpu.memTotalKiB)} GiB used, not counting cache`));
  }
  if (h.temps?.length) {
    const hottest = h.temps.reduce((a, b) => (b.current > a.current ? b : a));
    const bad = h.temps.some((t) => t.alert || t.current >= t.overheat);
    const warn = h.temps.some((t) => t.current >= t.overheat - 10);
    const lines = h.temps.map((t) => `${t.description}: ${t.current.toFixed(1)}°C (overheat at ${t.overheat}°C)`);
    if (h.cooling?.ambient != null) lines.unshift(`Ambient: ${h.cooling.ambient}°C`);
    lines.push("Click for all sensors and fan control");
    chips.push(chip("Temp", `${Math.round(hottest.current)}°C`, bad ? "bad" : warn ? "warn" : "ok", lines.join("\n"), "temp"));
  }
  if (h.cooling?.fans?.length) {
    const c = h.cooling;
    const bad = c.status !== "coolingOk" || c.fans.some((f) => f.status !== "ok");
    const avg = c.fans.reduce((s, f) => s + (f.speed || 0), 0) / c.fans.length;
    const value = c.mode === "manual" ? `${c.override ?? Math.round(avg)}% · manual` : `${Math.round(avg)}%`;
    const lines = c.fans.map((f) => `Fan ${f.label}: ${f.speed}% (${f.status})`);
    lines.unshift(`Mode: ${c.mode}${c.airflow ? `, airflow ${c.airflow}` : ""}`);
    lines.push("Click for fan control");
    chips.push(chip("Fans", value, bad ? "bad" : "ok", lines.join("\n"), "fans"));
  }
  if (h.power?.length) {
    const ok = h.power.filter((p) => p.state === "ok").length;
    const watts = h.power.reduce((s, p) => s + (p.output || 0), 0);
    const lines = h.power.map((p) => `PSU ${p.id} ${p.model}: ${p.output} W of ${p.capacity} W (${p.state})`);
    chips.push(chip("Power", `${Math.round(watts)} W · ${ok}/${h.power.length} PSU`, ok < h.power.length ? "bad" : "ok", lines.join("\n")));
  }
  if (h.stp?.protocol) {
    const st = h.stp;
    const age = st.lastChange ? switchNow() - st.lastChange : null;
    const level = st.inconsistent ? "bad" : age != null && age < 600 ? "warn" : "ok";
    const value = age != null ? `changed ${fmtAge(age)} ago` : "stable";
    const lines = [
      st.lastChange && `Last port state change: ${fmtSwitchTime(st.lastChange)}`,
      `${st.blocking} port(s) blocking`,
      st.inconsistent && `${st.inconsistent} port(s) inconsistent (loop/root guard, bridge assurance)`,
    ].filter(Boolean);
    chips.push(chip(st.protocol.toUpperCase(), value, level, lines.join("\n")));
  }
  $("health").innerHTML = chips.join("");
}

// ---------- table ----------

function neighborInfo(i) {
  const mq = macQuery();
  if (mq) {
    const m = i.macs.find((x) => normMac(x.mac).includes(mq));
    if (m) return { text: m.mac, title: `VLAN ${m.vlan} · ${m.type}`, cls: "match" };
  }
  if (i.neighbor) {
    const n = i.neighbor;
    const name = n.systemName || n.chassisId;
    return {
      text: n.port ? `${name} · ${n.port}` : name,
      title: [n.systemName && `System: ${n.systemName}`, `Chassis: ${n.chassisId}`, n.port && `Port: ${n.port}`,
              n.mgmtAddress && `Management: ${n.mgmtAddress}`, n.description].filter(Boolean).join("\n"),
      cls: n.systemName ? "" : "muted",
    };
  }
  if (i.macs.length) {
    const list = i.macs.slice(0, 30).map((m) => `${m.mac}  VLAN ${m.vlan}`);
    if (i.macs.length > 30) list.push(`… and ${i.macs.length - 30} more`);
    return { text: i.macs.length === 1 ? i.macs[0].mac : `${i.macs.length} MACs`, title: list.join("\n"), cls: "muted" };
  }
  return { text: "", title: "", cls: "" };
}

function statusInfo(i) {
  let sub = "", subCls = "";
  const tips = [];
  if (i.portChannel) {
    const p = i.portChannel;
    sub = `${p.active}/${p.total} up`;
    if (p.active < p.total) subCls = "warn";
    tips.push(`${p.active} of ${p.total} members active (${p.protocol}${p.mode ? `, ${p.mode}` : ""})`);
  }
  if (i.lastChange) {
    const age = switchNow() - i.lastChange;
    if (!i.portChannel) {
      sub = fmtAge(age);
      if (age < 3600) subCls = "warn";
    }
    tips.push(`${i.linkStatus === "connected" ? "Up" : "Down"} since ${fmtSwitchTime(i.lastChange)}`);
  }
  if (i.linkChanges != null) tips.push(`${i.linkChanges} link changes since counters were cleared`);
  if (i.stp && i.linkStatus === "connected") {
    tips.push(`STP: ${i.stp.role}, ${i.stp.state}${i.stp.edge ? ", edge port" : ""}`);
    if (i.stp.inconsistent.length) { sub = `STP ${i.stp.inconsistent.join(", ")}`; subCls = "bad"; }
    else if (i.stp.state !== "forwarding") { sub = `STP ${i.stp.state}`; subCls = "warn"; }
  }
  return { sub, subCls, title: tips.join("\n") };
}

function eventCell(td, base, rate, total, activeCls, title) {
  if (rate > 0) {
    td.textContent = `${fmtEventRate(rate)}/s`;
    td.className = `${base} ${activeCls}`;
  } else {
    td.textContent = total.toLocaleString();
    td.className = `${base} past`;
  }
  td.title = title;
}

function makeRow() {
  const tr = document.createElement("tr");
  const names = ["sel", "name", "neighbor", "status", "speed num", "mtu num", "vlan", "in num", "out num", "total num", "utilcell",
                 "drops num", "errs num", "sparkcell"];
  const cells = {};
  for (const n of names) {
    const td = document.createElement("td");
    td.className = n;
    tr.appendChild(td);
    cells[n.split(" ")[0]] = td;
  }
  cells.sel.innerHTML = `<input type="checkbox" aria-label="Select port">`;
  cells.name.innerHTML = `<span class="name"></span><span class="pdesc"></span>`;
  cells.utilcell.innerHTML = `<div class="util"><div class="bar"><div class="fill"></div></div><span class="pct"></span></div>`;
  const canvas = document.createElement("canvas");
  canvas.className = "spark";
  cells.sparkcell.appendChild(canvas);
  return { tr, cells, canvas };
}

function updateRow(row, i) {
  const c = row.cells;
  c.name.firstChild.textContent = i.name;
  c.name.lastChild.textContent = i.description;
  c.name.title = [i.description, i.membership].filter(Boolean).join("\n");
  const nb = neighborInfo(i);
  c.neighbor.textContent = nb.text;
  c.neighbor.title = nb.title;
  c.neighbor.className = `neighbor ${nb.cls}`;
  const st = statusInfo(i);
  c.status.innerHTML = `<span class="pill ${escapeHtml(i.linkStatus)}">${escapeHtml(STATUS_TEXT[i.linkStatus] || i.linkStatus)}</span>` +
    (st.sub ? `<span class="sub ${st.subCls}">${escapeHtml(st.sub)}</span>` : "");
  c.status.title = st.title;
  c.speed.textContent = i.linkStatus === "connected" ? fmtSpeed(i.bandwidth) : "—";
  c.speed.title = i.type || "";
  c.mtu.textContent = i.mtu ?? "—";
  c.vlan.textContent = i.vlan;
  const lagProblem = i.lacp && !i.lacp.ok && i.linkStatus === "connected";
  c.vlan.classList.toggle("warn", !!lagProblem);
  c.vlan.title = i.lacp ? (i.lacp.ok ? `Active member of ${i.lacp.po}` : `${i.lacp.po}: ${i.lacp.reason}`) : "";
  c.in.textContent = fmtBps(i.inBps);
  c.out.textContent = fmtBps(i.outBps);
  c.in.title = fmtPps(i.inPps);
  c.out.title = fmtPps(i.outPps);
  c.total.textContent = fmtBytes(i.octets.in + i.octets.out);
  c.total.title = `In ${fmtBytes(i.octets.in)} · out ${fmtBytes(i.octets.out)}\n${countersSince(i)}`;

  const pct = i.util == null ? null : Math.min(1, i.util) * 100;
  const fill = c.utilcell.querySelector(".fill");
  fill.style.width = `${pct ?? 0}%`;
  fill.className = "fill" + (pct >= 95 ? " bad" : pct >= 80 ? " warn" : "");
  c.utilcell.querySelector(".pct").textContent = pct == null ? "" : pct < 1 && pct > 0 ? "<1%" : `${pct.toFixed(0)}%`;

  const r = i.eventRates;
  const perSec = (v) => (r ? `${fmtEventRate(v)}/s` : "—");
  eventCell(c.drops, "drops num", i.dropRate, i.discards.in + i.discards.out, "active-warn",
    `Last minute: in ${perSec(r?.drops.in)} · out ${perSec(r?.drops.out)}\n` +
    `Since counters were cleared: in ${i.discards.in.toLocaleString()} · out ${i.discards.out.toLocaleString()}`);
  const e = i.errors;
  eventCell(c.errs, "errs num", i.errorRate, e.in + e.out, "active-bad",
    `Last minute: in ${perSec(r?.errors.in)} · out ${perSec(r?.errors.out)}\n` +
    `Since counters were cleared: in ${e.in} · out ${e.out}\n` +
    `FCS ${e.fcs} · alignment ${e.align} · symbol ${e.symbol} · runts ${e.runts} · giants ${e.giants}`);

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
    const n = i.neighbor || {};
    const hay = `${i.name} ${i.description} ${i.vlan} ${n.systemName || ""} ${n.port || ""}`.toLowerCase();
    const mq = macQuery();
    const macHit = mq && (i.macs.some((m) => normMac(m.mac).includes(mq)) || normMac(n.chassisId).includes(mq));
    if (!hay.includes(state.query) && !macHit) return false;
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
        g.innerHTML = `<td colspan="14"></td>`;
        state.groupRows.set(i.group, g);
      }
      place(g);
    }
    let row = state.rows.get(i.name);
    if (!row) {
      row = makeRow();
      const name = i.name;
      row.tr.addEventListener("click", () => openPortPanel(name));
      const box = row.cells.sel.firstChild;
      row.cells.sel.addEventListener("click", (ev) => ev.stopPropagation()); // selecting doesn't open the panel
      box.addEventListener("change", () => toggleSelected(name, box.checked));
      state.rows.set(name, row);
    }
    seen.add(i.name);
    const show = visible(i);
    row.tr.hidden = !show;
    if (show) groupCount.set(i.group, (groupCount.get(i.group) || 0) + 1);
    updateRow(row, i);
    row.cells.sel.firstChild.checked = state.selected.has(i.name);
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
  renderSelection();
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
    initConfig();
    startEventPolling();
  }
  state.snap = s;
  checkAlerts(s);
  renderHeader(s);
  renderTable();
  refreshPanelFacts();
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

// Runs once every script (panel.js, vlans.js…) has loaded: they add to `state` and the UI.
document.addEventListener("DOMContentLoaded", () => {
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
});
