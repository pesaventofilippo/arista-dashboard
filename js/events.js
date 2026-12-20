"use strict";

/**
 * Events tab: the switch's syslog buffer (`show logging`, text on 4.18) and
 * alerts detected live from the polled data, optionally as browser notifications.
 */

const LOG_CMD = "show logging 1000";
const LOG_REFRESH_MS = 30_000;       // in the background (for error alerts from syslog)
const LOG_REFRESH_VISIBLE_MS = 10_000;
const ALERTS_MAX = 200;
const NOTIFY_KEY = "arista-dashboard.notify";
const SEVERITY = ["emerg", "alert", "crit", "error", "warning", "notice", "info", "debug"];
// Routine lines hidden by the "Important" filter even though their severity is notice.
const ROUTINE = /^SYS-5-CONFIG_SESSION_(ENTERED|EXITED)$/;

state.log = [];          // parsed syslog lines, newest first
state.logError = null;
state.alerts = [];       // { at, level: "bad"|"warn"|"ok", text, port? }, newest first
state.unreadAlerts = 0;
state.eventFilter = "important";
state.eventQuery = "";
state.lastLogKey = null; // newest line seen, to alert only on new syslog errors

// ---------- syslog ----------

const LOG_RE = /^(\w{3}\s+\d+ \d\d:\d\d:\d\d) (\S+) ([^:]+): (?:%([A-Z0-9_]+)-(\d)-([A-Z0-9_]+): )?(.*)$/;

function parseLog(text) {
  const out = [];
  for (const line of text.split("\n")) {
    const m = LOG_RE.exec(line);
    if (!m) continue;
    const [, time, host, process, facility, sev, mnemonic, message] = m;
    out.push({
      time: time.replace(/\s+/g, " "), host, process,
      tag: facility ? `${facility}-${sev}-${mnemonic}` : "",
      facility: facility || process,
      severity: sev != null ? +sev : 6,
      message,
      key: line,
    });
  }
  return out.reverse();
}

async function loadLog() {
  if (!state.config) return;
  try {
    const [, r] = await state.client.runCmds(["enable", LOG_CMD], "text");
    const log = parseLog(r.output || "");
    alertOnNewLogLines(log);
    state.log = log;
    state.logError = null;
  } catch (e) {
    if (e.kind === "auth") return;
    state.logError = e;
  }
  if (state.view === "events") renderEvents();
}

/** Syslog errors (severity ≤ 3) that appear while the dashboard is open become alerts. */
function alertOnNewLogLines(log) {
  if (state.lastLogKey !== null) {
    for (const l of log) {
      if (l.key === state.lastLogKey) break;
      if (l.severity <= 3) addAlert("bad", `${l.tag || l.process}: ${l.message}`);
    }
  }
  if (log.length) state.lastLogKey = log[0].key;
}

function startEventPolling() {
  clearInterval(state.logTicker);
  loadLog();
  state.logTicker = setInterval(loadLog, state.view === "events" ? LOG_REFRESH_VISIBLE_MS : LOG_REFRESH_MS);
}

function stopEvents() {
  clearInterval(state.logTicker);
  state.log = [];
  state.alerts = [];
  state.unreadAlerts = 0;
  state.lastLogKey = null;
  state.alertPrev = null;
  renderAlertBadge();
}

// ---------- alerts from polled data ----------

function addAlert(level, text, port) {
  state.alerts.unshift({ at: Date.now(), level, text, port });
  state.alerts.length = Math.min(state.alerts.length, ALERTS_MAX);
  if (state.view !== "events") state.unreadAlerts++;
  renderAlertBadge();
  if (state.view === "events") renderEvents();
  notify(text, level);
}

function healthProblems(h) {
  const out = new Map(); // key -> { level, text }
  if (!h) return out;
  for (const t of h.temps || []) {
    if (t.alert || t.current >= t.overheat) out.set(`temp:${t.name}`, { level: "bad", text: `${t.description} at ${t.current.toFixed(0)}°C (overheat ${t.overheat}°C)` });
    else if (t.current >= t.overheat - 10) out.set(`temp:${t.name}`, { level: "warn", text: `${t.description} at ${t.current.toFixed(0)}°C, near overheat (${t.overheat}°C)` });
  }
  for (const p of h.power || []) {
    if (p.state !== "ok") out.set(`psu:${p.id}`, { level: "bad", text: `Power supply ${p.id} is ${p.state}` });
  }
  for (const f of h.cooling?.fans || []) {
    if (f.status !== "ok") out.set(`fan:${f.label}`, { level: "bad", text: `Fan ${f.label} is ${f.status}` });
  }
  return out;
}

/** Compare two snapshots and raise alerts for what changed. Called from onSnapshot. */
function checkAlerts(s) {
  const prev = state.alertPrev;
  if (!s.ok) {
    if (prev?.ok) addAlert("bad", "Lost contact with the switch");
    state.alertPrev = { ...prev, ok: false };
    return;
  }
  if (prev && !prev.ok) addAlert("ok", "Contact with the switch restored");

  const now = {
    ok: true,
    links: new Map(s.interfaces.map((i) => [i.name, i.linkStatus])),
    members: new Map(s.interfaces.filter((i) => i.portChannel).map((i) => [i.name, i.portChannel])),
    erroring: new Set(s.interfaces.filter((i) => i.errorRate > 0).map((i) => i.name)),
    dropping: new Set(s.interfaces.filter((i) => i.group !== "Port-Channel" && i.dropRate > 0).map((i) => i.name)),
    health: s.health ? healthProblems(s.health) : prev?.health,
  };
  if (prev?.links) {
    for (const [name, st] of now.links) {
      const was = prev.links.get(name);
      if (was === "connected" && st !== "connected") addAlert("bad", `${name} went down (${STATUS_TEXT[st] || st})`, name);
      else if (was && was !== "connected" && st === "connected") addAlert("ok", `${name} came up`, name);
    }
    for (const [name, pc] of now.members) {
      const was = prev.members.get(name);
      if (was && pc.active < was.active) addAlert("bad", `${name} lost a member: ${pc.active}/${pc.total} active`, name);
      else if (was && pc.active > was.active) addAlert("ok", `${name}: ${pc.active}/${pc.total} members active`, name);
    }
    for (const name of now.erroring) if (!prev.erroring.has(name)) addAlert("bad", `${name} is receiving or sending errored packets`, name);
    for (const name of now.dropping) if (!prev.dropping.has(name)) addAlert("warn", `${name} is dropping packets`, name);
  }
  if (prev?.health && now.health) {
    for (const [key, p] of now.health) {
      const was = prev.health.get(key);
      if (!was || was.level !== p.level) addAlert(p.level, p.text);
    }
    for (const [key, p] of prev.health) if (!now.health.has(key)) addAlert("ok", `Back to normal: ${p.text}`);
  }
  state.alertPrev = now;
}

// ---------- browser notifications ----------

const notifyEnabled = () => localStorage.getItem(NOTIFY_KEY) === "on" && window.Notification?.permission === "granted";

function notify(text, level) {
  if (!notifyEnabled() || level === "ok") return;
  const host = state.snap?.system?.hostname || "Switch";
  try { new Notification(host, { body: text, tag: text }); } catch { /* unsupported context */ }
}

async function toggleNotifications() {
  if (!window.Notification) return;
  if (notifyEnabled()) {
    localStorage.setItem(NOTIFY_KEY, "off");
  } else {
    const perm = Notification.permission === "granted" ? "granted" : await Notification.requestPermission();
    localStorage.setItem(NOTIFY_KEY, perm === "granted" ? "on" : "off");
  }
  renderEvents();
}

// ---------- rendering ----------

function renderAlertBadge() {
  const tab = $("tabs").querySelector('[data-view="events"]');
  tab.innerHTML = `Events${state.unreadAlerts ? ` <span class="badge">${state.unreadAlerts}</span>` : ""}`;
}

/** Message text with interface names turned into buttons that open the port panel. */
function linkifyPorts(text) {
  const known = new Set(state.snap?.interfaces.map((i) => i.name));
  return escapeHtml(text).replace(/\b(Ethernet\d+(?:\/\d+)*|Port-Channel\d+|Management\d+)\b/g,
    (m) => (known.has(m) ? `<button class="portlink" data-port="${m}">${m}</button>` : m));
}

function eventVisible(l) {
  if (state.eventFilter === "important" && (l.severity > 5 || ROUTINE.test(l.tag))) return false;
  if (state.eventQuery) return `${l.tag} ${l.process} ${l.message}`.toLowerCase().includes(state.eventQuery);
  return true;
}

function renderEvents() {
  const notifSupported = !!window.Notification;
  $("notify-btn").hidden = !notifSupported;
  $("notify-btn").textContent = notifyEnabled() ? "Notifications on" : "Enable notifications";
  $("notify-btn").classList.toggle("on", notifyEnabled());

  const alerts = state.alerts.filter((a) => !state.eventQuery || a.text.toLowerCase().includes(state.eventQuery));
  $("alerts").innerHTML = alerts.length ? `
    <h3>Alerts while this page was open</h3>
    <ul class="alerts">${alerts.map((a) => `
      <li class="${a.level}"><span class="dot"></span>
        <span class="time">${new Date(a.at).toLocaleTimeString()}</span>
        <span>${linkifyPorts(a.text)}</span></li>`).join("")}
    </ul>` : `<p class="meta">No alerts since this page was opened. Link changes, LAG members, drops/errors starting,
      hardware problems and syslog errors show up here${notifSupported ? " (and as notifications, if enabled)" : ""}.</p>`;

  const rows = state.log.filter(eventVisible);
  $("event-meta").textContent = state.logError ? `Couldn't read the log: ${state.logError.message}`
    : `${rows.length} of ${state.log.length} log lines`;
  $("event-rows").innerHTML = rows.slice(0, 500).map((l) => `
    <tr class="sev${Math.min(l.severity, 7)}">
      <td class="time">${escapeHtml(l.time)}</td>
      <td><span class="sev">${SEVERITY[l.severity] || l.severity}</span></td>
      <td class="src" title="${escapeHtml(l.tag)}">${escapeHtml(l.tag ? l.tag.replace(/-\d-/, " ") : l.process)}</td>
      <td class="msg">${linkifyPorts(l.message)}</td>
    </tr>`).join("");
}

// Clicking a port name anywhere in the Events view opens it.
$("events-view").addEventListener("click", (ev) => {
  const b = ev.target.closest(".portlink");
  if (!b) return;
  showView("ports");
  openPortPanel(b.dataset.port);
});
$("event-filter").addEventListener("click", (ev) => {
  const b = ev.target.closest("button");
  if (!b) return;
  state.eventFilter = b.dataset.f;
  for (const x of $("event-filter").children) x.classList.toggle("on", x === b);
  renderEvents();
});
$("event-search").addEventListener("input", (ev) => {
  state.eventQuery = ev.target.value.trim().toLowerCase();
  renderEvents();
});
$("notify-btn").addEventListener("click", toggleNotifications);
