"use strict";

/**
 * Polls the switch and turns raw counters into per-port rates.
 *
 * What EOS 4.18 gives us (measured on a 7050QX):
 *  - Interface counters are refreshed by the hardware only every ~2 s, for all
 *    ports at once. Reading them in between returns the same values.
 *  - No counter carries the time of that hardware refresh: `show interfaces
 *    counters` has no timestamp, and `counterRefreshTime` in `show interfaces`
 *    is just the time of the CLI read.
 *  - `show interfaces counters rates` is averaged over the load-interval
 *    (5 minutes by default), so it isn't live.
 *
 * So: poll the counters every second; a poll where any counter moved marks a
 * hardware refresh, which happened between the previous poll and this one
 * (we take the midpoint). Each port's rate is Δcounter / Δtime between the
 * oldest and newest refresh in the last RATE_WINDOW_S seconds. The timing
 * error is at most half a poll interval at each end, so ±5–10% at worst.
 */

const RATE_WINDOW_S = 10;
const IDLE_REFRESH_S = 5;       // nothing moved for this long: treat as a refresh with zero traffic
const DETAIL_REFRESH_MS = 5000; // status / MTU / errors change rarely
const SYSTEM_REFRESH_MS = 60_000;
const SLOW_REFRESH_MS = 15_000; // health, LLDP, LACP, MAC table, STP (see health.js)
const CPU_REFRESH_MS = 10_000;
const CLEARS_REFRESH_MS = 60_000; // when counters were last cleared (text `show interfaces`)
const EVENT_WINDOW_S = 60;      // drops/errors per second are averaged over this window

const COUNTER_CMD = "show interfaces counters";
const DETAIL_CMDS = ["show interfaces", "show interfaces status"];
const SYSTEM_CMDS = ["show version", "show hostname"];

const GROUP_ORDER = { Ethernet: 0, "Port-Channel": 1, Management: 2 };

function interfaceGroup(name) {
  for (const g of Object.keys(GROUP_ORDER)) if (name.startsWith(g)) return g;
  return "Other";
}

/** Natural order: Ethernet2 < Ethernet10, Ethernet1/2 < Ethernet1/10, groups in GROUP_ORDER. */
function compareInterfaces(a, b) {
  const ga = GROUP_ORDER[interfaceGroup(a)] ?? 9, gb = GROUP_ORDER[interfaceGroup(b)] ?? 9;
  if (ga !== gb) return ga - gb;
  const na = (a.match(/\d+/g) || []).map(Number), nb = (b.match(/\d+/g) || []).map(Number);
  for (let i = 0; i < Math.max(na.length, nb.length); i++) {
    const d = (na[i] ?? -1) - (nb[i] ?? -1);
    if (d) return d;
  }
  return a.localeCompare(b);
}

function vlanText(st) {
  const vi = st.vlanInformation || {};
  if (vi.vlanExplanation) return vi.vlanExplanation; // e.g. "in Po30"
  if (vi.interfaceForwardingModel === "routed") return "routed";
  if (vi.interfaceMode === "trunk") return "trunk";
  if (vi.vlanId != null) return String(vi.vlanId);
  return "";
}

function counterSample(c) {
  const pkts = (dir) => (c[`${dir}UcastPkts`] || 0) + (c[`${dir}MulticastPkts`] || 0) + (c[`${dir}BroadcastPkts`] || 0);
  return { inOctets: c.inOctets || 0, outOctets: c.outOctets || 0, inPkts: pkts("in"), outPkts: pkts("out") };
}

class SwitchMonitor {
  /**
   * @param {EapiClient} client
   * @param {(snapshot) => void} onSnapshot called after every poll (also on errors)
   */
  constructor(client, onSnapshot, { intervalMs = 1000, historySeconds = 300 } = {}) {
    this.client = client;
    this.onSnapshot = onSnapshot;
    this.intervalMs = intervalMs;
    this.historySeconds = historySeconds;
    this.history = new Map(); // name -> [[unixSeconds, inBps, outBps], ...]
    this.snapshot = null;

    this._raw = null;           // Map name -> latest counter sample (for change detection)
    this._prevReadAt = null;    // local time of the previous counter read
    this._lastRefreshAt = null; // estimated time of the last hardware refresh
    this._windows = new Map();  // name -> [{ t, ...sample }] refreshes within RATE_WINDOW_S
    this._rates = new Map();    // name -> { inBps, outBps, inPps, outPps }
    this._detail = null;        // { ifaces, statuses }
    this._detailAt = 0;
    this._events = new Map();   // name -> [{ t, inDiscards, outDiscards, inErrors, outErrors }]
    this._eventRates = new Map();
    this._clockOffset = 0;      // switch clock minus ours, seconds
    this._system = null;
    this._systemAt = 0;
    this._slow = null;          // parseSlow() result
    this._slowAt = 0;
    this._cpu = null;           // parseTop() result
    this._cpuAt = 0;
    this._clears = new Map();   // name -> local unix time counters were last cleared (absent = since boot)
    this._clearsAt = 0;         // set to 0 to refresh on the next poll (e.g. after clearing)
    this._timer = null;
    this._running = false;
  }

  start() {
    if (this._running) return;
    this._running = true;
    this._loop();
  }

  stop() {
    this._running = false;
    clearTimeout(this._timer);
  }

  async _loop() {
    const started = performance.now();
    try {
      this.snapshot = await this._poll();
    } catch (e) {
      this.snapshot = { ...(this.snapshot || {}), ok: false, error: e, polledAt: Date.now() / 1000 };
    }
    if (!this._running) return; // stopped (signed out) while the request was in flight
    if (this.snapshot.error?.kind === "auth") this._running = false; // retrying won't help
    this.onSnapshot(this.snapshot);
    if (this._running) {
      this._timer = setTimeout(() => this._loop(),
        Math.max(0, this.intervalMs - (performance.now() - started)));
    }
  }

  async _poll() {
    const nowMs = Date.now();
    const wantSystem = !this._system || nowMs - this._systemAt > SYSTEM_REFRESH_MS;
    const wantDetail = !this._detail || nowMs - this._detailAt > DETAIL_REFRESH_MS;

    // Counters go first so they're read right at the start of the request:
    // its send time is then a consistent stand-in for the read time.
    const cmds = [COUNTER_CMD, ...(wantDetail ? DETAIL_CMDS : []), ...(wantSystem ? SYSTEM_CMDS : [])];
    const readAt = Date.now() / 1000;
    const results = await this.client.runCmds(cmds);

    const counters = results.shift().interfaces || {};
    if (wantDetail) {
      const [ifaces, status] = results.splice(0, 2);
      this._detail = { ifaces: ifaces.interfaces || {}, statuses: status.interfaceStatuses || {} };
      this._detailAt = nowMs;
      // counterRefreshTime is the switch's clock at read time: use it to convert
      // switch timestamps (link changes, boot time) without trusting either clock.
      let switchNow = 0;
      for (const d of Object.values(this._detail.ifaces)) {
        switchNow = Math.max(switchNow, d.interfaceCounters?.counterRefreshTime || 0);
      }
      if (switchNow) this._clockOffset = switchNow - readAt;
      this._updateEventRates(readAt);
    }
    if (wantSystem) {
      const [version, host] = results.splice(0, 2);
      this._system = {
        hostname: host.hostname || "",
        fqdn: host.fqdn || "",
        model: version.modelName || "",
        version: version.version || "",
        serial: version.serialNumber || "",
        mac: version.systemMacAddress || "",
        memTotal: version.memTotal,
        memFree: version.memFree,
        bootupTimestamp: version.bootupTimestamp,
      };
      this._systemAt = nowMs;
    }

    this._updateRates(counters, readAt);

    // Optional extras, each in its own request so a failure doesn't hide the traffic view.
    if (nowMs - this._slowAt > SLOW_REFRESH_MS) {
      this._slowAt = nowMs;
      try {
        this._slow = parseSlow(await this.client.runCmds(SLOW_CMDS));
      } catch (e) {
        if (e.kind === "auth") throw e;
        console.warn("health/LLDP/LACP poll failed:", e);
      }
    }
    if (nowMs - this._cpuAt > CPU_REFRESH_MS) {
      this._cpuAt = nowMs;
      try {
        const [top] = await this.client.runCmds([CPU_CMD], "text");
        this._cpu = parseTop(top.output || "");
      } catch (e) {
        if (e.kind === "auth") throw e;
        console.warn("CPU poll failed:", e);
      }
    }
    if (nowMs - this._clearsAt > CLEARS_REFRESH_MS) {
      this._clearsAt = nowMs;
      try {
        const [r] = await this.client.runCmds([CLEARS_CMD], "text");
        const clears = new Map();
        for (const [name, ago] of parseLastClears(r.output || "")) {
          if (ago != null && Number.isFinite(ago)) clears.set(name, nowMs / 1000 - ago);
        }
        this._clears = clears;
      } catch (e) {
        if (e.kind === "auth") throw e;
        console.warn("last-clear poll failed:", e);
      }
    }
    return this._buildSnapshot(counters, readAt);
  }

  /** Drops and errors per second, from the cumulative counters in `show interfaces`. */
  _updateEventRates(t) {
    for (const [name, d] of Object.entries(this._detail.ifaces)) {
      const c = d.interfaceCounters;
      if (!c) continue;
      const s = { t, inDiscards: c.inDiscards || 0, outDiscards: c.outDiscards || 0,
                  inErrors: c.totalInErrors || 0, outErrors: c.totalOutErrors || 0 };
      let w = this._events.get(name);
      if (!w) this._events.set(name, (w = []));
      const last = w[w.length - 1];
      if (last && ["inDiscards", "outDiscards", "inErrors", "outErrors"].some((k) => s[k] < last[k])) w.length = 0;
      w.push(s);
      while (w.length > 2 && w[1].t <= t - EVENT_WINDOW_S) w.shift();
      if (w.length < 2) continue;
      const a = w[0], dt = s.t - a.t;
      this._eventRates.set(name, {
        drops: { in: (s.inDiscards - a.inDiscards) / dt, out: (s.outDiscards - a.outDiscards) / dt },
        errors: { in: (s.inErrors - a.inErrors) / dt, out: (s.outErrors - a.outErrors) / dt },
      });
    }
  }

  _updateRates(counters, readAt) {
    const raw = new Map();
    let moved = false;
    for (const [name, c] of Object.entries(counters)) {
      const s = counterSample(c);
      raw.set(name, s);
      const old = this._raw?.get(name);
      if (old && (old.inOctets !== s.inOctets || old.outOctets !== s.outOctets)) moved = true;
    }
    const first = this._raw === null;
    const prevReadAt = this._prevReadAt;
    this._raw = raw;
    this._prevReadAt = readAt;
    if (first) return; // can't tell when these counters were refreshed: wait for the next refresh

    const idleFor = readAt - (this._lastRefreshAt ?? prevReadAt);
    if (!moved && idleFor < IDLE_REFRESH_S) return; // no hardware refresh since last poll

    // The refresh happened between the previous read and this one.
    const t = moved ? (prevReadAt + readAt) / 2 : readAt;
    this._lastRefreshAt = t;

    for (const [name, s] of raw) {
      let w = this._windows.get(name);
      if (!w) this._windows.set(name, (w = []));
      const last = w[w.length - 1];
      if (last && (s.inOctets < last.inOctets || s.outOctets < last.outOctets)) w.length = 0; // cleared
      w.push({ t, ...s });
      while (w.length > 2 && w[1].t <= t - RATE_WINDOW_S) w.shift();
      if (w.length < 2) continue;

      const a = w[0], b = w[w.length - 1], dt = b.t - a.t;
      const rate = {
        inBps: ((b.inOctets - a.inOctets) * 8) / dt,
        outBps: ((b.outOctets - a.outOctets) * 8) / dt,
        inPps: (b.inPkts - a.inPkts) / dt,
        outPps: (b.outPkts - a.outPkts) / dt,
      };
      this._rates.set(name, rate);

      let h = this.history.get(name);
      if (!h) this.history.set(name, (h = []));
      h.push([t, rate.inBps, rate.outBps]);
      while (h.length && h[0][0] < t - this.historySeconds) h.shift();
    }
  }

  _buildSnapshot(counters, readAt) {
    const { ifaces, statuses } = this._detail;
    const names = [...new Set([...Object.keys(statuses), ...Object.keys(ifaces), ...Object.keys(counters)])]
      .sort(compareInterfaces);

    const slow = this._slow;
    const interfaces = names.map((name) => {
      const d = ifaces[name] || {};
      const st = statuses[name] || {};
      const c = { ...(d.interfaceCounters || {}), ...(counters[name] || {}) };
      const rate = this._rates.get(name);
      const ev = this._eventRates.get(name);
      const bandwidth = d.bandwidth || st.bandwidth || 0;
      const inErr = c.inputErrorsDetail || {};
      return {
        name,
        group: interfaceGroup(name),
        description: d.description ?? st.description ?? "",
        linkStatus: st.linkStatus || d.interfaceStatus || "unknown",
        lineProtocol: d.lineProtocolStatus || st.lineProtocolStatus || "",
        bandwidth,
        mtu: d.mtu ?? null,
        type: st.interfaceType || d.hardware || "",
        duplex: d.duplex || st.duplex || "",
        vlan: vlanText(st),
        membership: d.interfaceMembership || "",
        inBps: rate?.inBps ?? null,
        outBps: rate?.outBps ?? null,
        inPps: rate?.inPps ?? null,
        outPps: rate?.outPps ?? null,
        util: rate && bandwidth ? Math.max(rate.inBps, rate.outBps) / bandwidth : null,
        errors: {
          in: c.totalInErrors ?? 0,
          out: c.totalOutErrors ?? 0,
          fcs: inErr.fcsErrors ?? 0,
          align: inErr.alignmentErrors ?? 0,
          symbol: inErr.symbolErrors ?? 0,
          runts: inErr.runtFrames ?? 0,
          giants: inErr.giantFrames ?? 0,
        },
        discards: { in: c.inDiscards ?? 0, out: c.outDiscards ?? 0 },
        octets: { in: c.inOctets ?? 0, out: c.outOctets ?? 0 },   // since boot or the last clear
        clearedAt: this._clears.get(name) ?? null,              // local unix time; null = never cleared
        dropRate: ev ? ev.drops.in + ev.drops.out : null,   // per second, last minute
        errorRate: ev ? ev.errors.in + ev.errors.out : null,
        eventRates: ev || null,
        lastChange: d.lastStatusChangeTimestamp ?? null,     // switch clock
        linkChanges: d.interfaceCounters?.linkStatusChanges ?? null,
        neighbor: slow?.lldp.get(name) || null,
        macs: slow?.macs.get(name) || [],
        lacp: slow?.lacpMember.get(name) || null,            // set on Port-Channel members
        portChannel: slow?.portChannels.get(name) || null,   // set on Port-Channels
        stp: slow?.stp.get(name) || null,
      };
    });

    const sys = { ...this._system, clockOffset: this._clockOffset };
    if (sys.bootupTimestamp) sys.uptime = Date.now() / 1000 + this._clockOffset - sys.bootupTimestamp;

    // Totals over physical ports only: Port-Channels would count traffic twice.
    const phys = interfaces.filter((i) => i.group === "Ethernet");
    return {
      ok: true,
      error: null,
      polledAt: readAt,
      system: sys,
      summary: {
        portsTotal: phys.length,
        portsUp: phys.filter((i) => i.linkStatus === "connected").length,
        inBps: phys.reduce((s, i) => s + (i.inBps || 0), 0),
        outBps: phys.reduce((s, i) => s + (i.outBps || 0), 0),
        portsWithErrors: phys.filter((i) => i.errors.in || i.errors.out).length,
        inOctets: phys.reduce((s, i) => s + i.octets.in, 0),
        outOctets: phys.reduce((s, i) => s + i.octets.out, 0),
        portsCleared: phys.filter((i) => i.clearedAt != null).length,
        portsDropping: interfaces.filter((i) => i.group !== "Port-Channel" && (i.dropRate > 0 || i.errorRate > 0)).length,
      },
      health: slow ? { ...slow.health, cpu: this._cpu } : (this._cpu ? { cpu: this._cpu } : null),
      interfaces,
    };
  }
}
