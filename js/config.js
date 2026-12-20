"use strict";

/**
 * Configuration changes through EOS configuration sessions (verified on 4.18):
 *
 *   stage    configure session NAME / <commands> / end    nothing live yet
 *   diff     show session-config named NAME diffs        exact change, unified diff
 *   commit   configure session NAME / commit [timer T]    live; with a timer the switch
 *                                                         rolls back unless confirmed
 *   confirm  configure session NAME commit               keeps a timed commit
 *   abort    configure session NAME abort                discards a staged session, or
 *                                                         rolls back a timed commit now
 *
 * Saving to startup-config is a separate, explicit step.
 */

const SESSION_PREFIX = "dash-";
const REVERT_AFTER_S = 120;
const LOG_KEY = "arista-dashboard.changelog";
const LOG_MAX = 100;

const hms = (s) => [Math.floor(s / 3600), Math.floor((s % 3600) / 60), s % 60].map((n) => String(n).padStart(2, "0")).join(":");

class SwitchConfig {
  constructor(client) {
    this.client = client;
  }

  static newSessionName() {
    return SESSION_PREFIX + Date.now().toString(36);
  }

  /** Current editable settings of one interface, read fresh from the switch. */
  async interfaceState(name) {
    const [ifaces, vlans] = await this.client.runCmds([`show interfaces ${name}`, "show vlan"]);
    let spi = null;
    try {
      const [sw] = await this.client.runCmds([`show interfaces ${name} switchport`]);
      spi = sw.switchports?.[name]?.switchportInfo || null;
    } catch { /* routed / management ports have no switchport info */ }
    const [, rc] = await this.client.runCmds(["enable", `show running-config interfaces ${name}`], "text");

    const d = ifaces.interfaces?.[name] || {};
    const text = (rc.output || "").trim();
    const cg = /^\s*channel-group (\d+) mode (\w+)/m.exec(text);
    const mtu = /^\s*mtu (\d+)/m.exec(text);
    return {
      name,
      runningConfig: text,
      vlans: Object.entries(vlans.vlans || {}).map(([id, v]) => ({ id: +id, name: v.name })),
      description: d.description || "",
      enabled: d.interfaceStatus !== "disabled",
      mtu: mtu ? +mtu[1] : null,      // configured on this interface; null = inherited default
      effectiveMtu: d.mtu ?? null,
      switchport: !!spi && d.forwardingModel !== "routed",
      mode: spi?.mode || "",
      accessVlan: spi?.accessVlanId ?? null,
      trunkAllowed: (spi?.trunkAllowedVlans || "").toLowerCase(),
      nativeVlan: spi?.trunkingNativeVlanId ?? null,
      portfast: /^\s*spanning-tree portfast\s*$/m.test(text),
      bpduguard: /^\s*spanning-tree bpduguard enable\s*$/m.test(text),
      channelGroup: cg ? +cg[1] : null,
      lacpMode: cg ? cg[2] : "active",
    };
  }

  /** All VLANs with their member ports and learned-MAC counts, sorted by id. */
  async vlanState() {
    const [v, counts] = await this.client.runCmds(["show vlan", "show mac address-table count"]);
    const c = counts.vlanCounts || {};
    return Object.entries(v.vlans || {}).map(([id, d]) => ({
      id: +id,
      name: d.name || "",
      active: (d.status || "active") === "active",
      status: d.status || "",
      dynamic: !!d.dynamic,
      ports: Array.isArray(d.interfaces) ? d.interfaces : Object.keys(d.interfaces || {}),
      macs: (c[id]?.dynamic || 0) + (c[id]?.unicast || 0),
    })).sort((a, b) => a.id - b.id);
  }

  /** Stage commands in a new session. Returns the switch's warnings. Aborts the session on error. */
  async stage(session, cmds) {
    try {
      const res = await this.client.runCmds(["enable", `configure session ${session}`, ...cmds, "end"]);
      return res.flatMap((r) => r?.warnings || []);
    } catch (e) {
      await this.abort(session).catch(() => {});
      throw e;
    }
  }

  async diff(session) {
    const [, r] = await this.client.runCmds(["enable", `show session-config named ${session} diffs`], "text");
    return (r.output || "").trim();
  }

  /** Make the session live. With revertAfterS, the switch rolls back unless confirm() is called in time. */
  async commit(session, revertAfterS = 0) {
    await this.client.runCmds(["enable", `configure session ${session}`,
      revertAfterS ? `commit timer ${hms(revertAfterS)}` : "commit"]);
  }

  async confirm(session) {
    await this.client.runCmds(["enable", `configure session ${session} commit`]);
  }

  async abort(session) {
    await this.client.runCmds(["enable", `configure session ${session} abort`]);
  }

  /** Our own sessions still open on the switch: [{ name, state }] ("pending" | "pendingCommitTimer"). */
  async ownSessions() {
    const [r] = await this.client.runCmds(["show configuration sessions"]);
    return Object.entries(r.sessions || {})
      .filter(([n]) => n.startsWith(SESSION_PREFIX))
      .map(([name, s]) => ({ name, state: s.state }));
  }

  /** running-config vs startup-config, as a unified diff ("" when saved). */
  async unsavedDiff() {
    const [, r] = await this.client.runCmds(["enable", "show running-config diffs"], "text");
    return (r.output || "").trim();
  }

  /** Reset traffic/drop/error counters of one interface, or of all when name is omitted. Not a config change. */
  async clearCounters(name) {
    await this.client.runCmds(["enable", name ? `clear counters ${name}` : "clear counters"]);
  }

  async save() {
    await this.client.runCmds(["enable", "copy running-config startup-config"]);
  }

  /** Interfaces eAPI is reachable through, e.g. ["Management1"]: editing them can lock us out. */
  async apiInterfaces() {
    const [, r] = await this.client.runCmds(["enable", "show management api http-commands"]);
    return (r.urls || []).map((u) => u.split(" : ")[0].trim()).filter(Boolean);
  }
}

// ---------- building commands from a form ----------

const VLAN_LIST_RE = /^(all|none|\d{1,4}(-\d{1,4})?(,\d{1,4}(-\d{1,4})?)*)$/;

/** Returns a list of problems with the requested settings (empty when valid). */
function validateEdit(want, cur) {
  const errs = [];
  const vlanOk = (v) => Number.isInteger(v) && v >= 1 && v <= 4094;
  if (/[\x00-\x1f\x7f]/.test(want.description)) errs.push("Description can't contain control characters.");
  if (want.description.length > 240) errs.push("Description is limited to 240 characters.");
  if (want.mtu != null && (!Number.isInteger(want.mtu) || want.mtu < 68 || want.mtu > 9214)) {
    errs.push("MTU must be between 68 and 9214, or empty for the default.");
  }
  if (cur.switchport && want.channelGroup == null) {
    if (want.mode === "access" && !vlanOk(want.accessVlan)) errs.push("Access VLAN must be between 1 and 4094.");
    if (want.mode === "trunk") {
      if (!VLAN_LIST_RE.test(want.trunkAllowed)) errs.push('Allowed VLANs: use "all", "none" or a list like 1,10-20.');
      if (!vlanOk(want.nativeVlan)) errs.push("Native VLAN must be between 1 and 4094.");
    }
  }
  if (want.channelGroup != null && !(Number.isInteger(want.channelGroup) && want.channelGroup >= 1 && want.channelGroup <= 2000)) {
    errs.push("Port-Channel number must be between 1 and 2000.");
  }
  return errs;
}

/** Commands that turn `cur` into `want` for one interface ([] when nothing changed). */
function buildCommands(cur, want, { allowChannelGroup }) {
  const c = [];
  if (want.description !== cur.description) c.push(want.description ? `description ${want.description}` : "no description");
  if (want.enabled !== cur.enabled) c.push(want.enabled ? "no shutdown" : "shutdown");
  if (want.mtu !== cur.mtu) c.push(want.mtu != null ? `mtu ${want.mtu}` : "no mtu");

  const joiningLag = allowChannelGroup && want.channelGroup != null;
  if (cur.switchport && !joiningLag) {
    if (want.mode !== cur.mode) c.push(`switchport mode ${want.mode}`);
    if (want.mode === "access" && (want.accessVlan !== cur.accessVlan || want.mode !== cur.mode)) {
      c.push(`switchport access vlan ${want.accessVlan}`);
    }
    if (want.mode === "trunk") {
      if (want.trunkAllowed !== cur.trunkAllowed) c.push(`switchport trunk allowed vlan ${want.trunkAllowed}`);
      if (want.nativeVlan !== cur.nativeVlan) c.push(`switchport trunk native vlan ${want.nativeVlan}`);
    }
    if (want.portfast !== cur.portfast) c.push(want.portfast ? "spanning-tree portfast" : "no spanning-tree portfast");
    if (want.bpduguard !== cur.bpduguard) c.push(want.bpduguard ? "spanning-tree bpduguard enable" : "no spanning-tree bpduguard");
  }
  if (allowChannelGroup && (want.channelGroup !== cur.channelGroup ||
      (want.channelGroup != null && want.lacpMode !== cur.lacpMode))) {
    c.push(want.channelGroup != null ? `channel-group ${want.channelGroup} mode ${want.lacpMode}` : "no channel-group");
  }
  return c.length ? [`interface ${cur.name}`, ...c] : [];
}

/** Anything beyond a description change can cut traffic: use the auto-revert timer. */
function isRisky(cmds) {
  return cmds.slice(1).some((c) => !/^(no )?description\b/.test(c));
}

// ---------- change log (this browser only) ----------

function loadChangeLog() {
  try { return JSON.parse(localStorage.getItem(LOG_KEY)) || []; } catch { return []; }
}

function logChange(entry) {
  const log = loadChangeLog();
  log.unshift({ at: Date.now(), ...entry });
  localStorage.setItem(LOG_KEY, JSON.stringify(log.slice(0, LOG_MAX)));
}

function updateChangeLog(session, patch) {
  const log = loadChangeLog();
  const e = log.find((x) => x.session === session);
  if (e) Object.assign(e, patch, { updatedAt: Date.now() });
  localStorage.setItem(LOG_KEY, JSON.stringify(log));
}

// ---------- VLANs ----------

const VLAN_NAME_RE = /^[A-Za-z0-9_.-]{1,32}$/; // EOS rejects spaces in VLAN names

function validateVlan(want, existingIds, isNew) {
  const errs = [];
  if (isNew) {
    if (!Number.isInteger(want.id) || want.id < 2 || want.id > 4094) errs.push("VLAN ID must be between 2 and 4094.");
    else if (existingIds.includes(want.id)) errs.push(`VLAN ${want.id} already exists.`);
  }
  if (want.name && !VLAN_NAME_RE.test(want.name)) {
    errs.push("Name: up to 32 letters, digits, '_', '.' or '-' (no spaces).");
  }
  return errs;
}

/** Commands to create (cur = null) or change a VLAN; [] when nothing changed. */
function buildVlanCommands(cur, want) {
  const c = [];
  if (!cur ? want.name : want.name !== cur.name) c.push(want.name ? `name ${want.name}` : "no name");
  if (cur ? want.active !== cur.active : !want.active) c.push(want.active ? "state active" : "state suspend");
  return !cur || c.length ? [`vlan ${want.id}`, ...c] : [];
}

/** Suspending or deleting a VLAN stops its traffic; creating or renaming doesn't. */
function isRiskyVlan(cmds) {
  return cmds.some((c) => /^no vlan\b|^state suspend\b/.test(c));
}
