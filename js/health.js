"use strict";

/**
 * Parsers for the slower-changing data: hardware health, LLDP, LACP, MAC
 * table and spanning tree. Each takes eAPI JSON (EOS 4.18 shapes) and returns
 * plain objects the UI can use directly.
 */

const SLOW_CMDS = [
  "show environment temperature",
  "show environment cooling",
  "show environment power",
  "show lldp neighbors detail",
  "show port-channel summary",
  "show mac address-table",
  "show spanning-tree",
  "show spanning-tree topology status detail",
];

// Not converted to JSON on 4.18: parsed from text.
const CPU_CMD = "show processes top once";

function parseSlow([temp, cooling, power, lldp, po, mac, stp, stpTopo]) {
  return {
    health: {
      temps: parseTemps(temp),
      cooling: parseCooling(cooling),
      power: parsePower(power),
      stp: parseStpSummary(stp, stpTopo),
    },
    lldp: parseLldp(lldp),
    ...parseLacp(po),
    macs: parseMacs(mac),
    stp: parseStpPorts(stp),
  };
}

function parseTemps(t) {
  const sensors = [
    ...(t.tempSensors || []),
    ...(t.powerSupplySlots || []).flatMap((s) => s.tempSensors || []),
    ...(t.cardSlots || []).flatMap((s) => s.tempSensors || []),
  ];
  return sensors.map((s) => ({
    name: s.name,
    description: s.description || s.name,
    current: s.currentTemperature,
    max: s.maxTemperature,
    overheat: s.overheatThreshold,
    critical: s.criticalThreshold,
    alert: !!s.inAlertState || (s.hwStatus && s.hwStatus !== "ok"),
  }));
}

function parseCooling(c) {
  const slots = [...(c.fanTraySlots || []), ...(c.powerSupplySlots || [])];
  return {
    status: c.systemStatus || "",         // "coolingOk" when fine
    mode: c.coolingMode || "",            // "automatic" | "manual"
    override: c.overrideFanSpeed ?? null, // % when manual
    ambient: c.ambientTemperature ?? null,
    airflow: c.airflowDirection || "",
    fans: slots.flatMap((slot) => (slot.fans || []).map((f) => ({
      label: f.label, status: f.status, speed: f.actualSpeed, configured: f.configuredSpeed,
    }))),
  };
}

function parsePower(p) {
  return Object.entries(p.powerSupplies || {}).map(([id, s]) => ({
    id, state: s.state, model: s.modelName, output: s.outputPower, capacity: s.capacity,
  }));
}

/** name -> { systemName, chassisId, port } for the first LLDP neighbor on each port. */
function parseLldp(l) {
  const out = new Map();
  for (const [name, v] of Object.entries(l.lldpNeighbors || {})) {
    const n = (v.lldpNeighborInfo || [])[0];
    if (!n) continue;
    const ii = n.neighborInterfaceInfo || {};
    out.set(name, {
      systemName: n.systemName || "",
      chassisId: n.chassisId || "",
      port: ii.interfaceDescription || (ii.interfaceId !== n.chassisId ? ii.interfaceId : "") || "",
      description: n.systemDescription || "",
      mgmtAddress: (n.managementAddresses || [])[0]?.address || "",
    });
  }
  return out;
}

/**
 * lacpMember: member port -> { po, ok, reason }
 * portChannels: Port-ChannelN -> { protocol, active, total }
 */
function parseLacp(p) {
  const lacpMember = new Map(), portChannels = new Map();
  for (const [po, v] of Object.entries(p.portChannels || {})) {
    let active = 0, total = 0;
    for (const [port, m] of Object.entries(v.ports || {})) {
      total++;
      const st = m.lacpState || {};
      const lacp = v.protocol === "lacp";
      const ok = !m.linkDown && !m.suspended && (!lacp || (st.collecting && st.distributing));
      if (ok) active++;
      let reason = "";
      if (m.linkDown) reason = "link down";
      else if (m.suspended) reason = "suspended";
      else if (lacp && !(st.collecting && st.distributing)) reason = `LACP not bundled (${m.lacpMisconfig?.status || "negotiating"})`;
      lacpMember.set(port, { po, ok, reason });
    }
    portChannels.set(po, { protocol: v.protocol, mode: v.lacpMode, active, total });
  }
  return { lacpMember, portChannels };
}

/** interface -> [{ mac, vlan, type }] */
function parseMacs(m) {
  const out = new Map();
  for (const e of m.unicastTable?.tableEntries || []) {
    if (!out.has(e.interface)) out.set(e.interface, []);
    out.get(e.interface).push({ mac: e.macAddress, vlan: e.vlanId, type: e.entryType });
  }
  return out;
}

/** interface -> { state, role, inconsistent } (worst across STP instances) */
function parseStpPorts(s) {
  const out = new Map();
  for (const inst of Object.values(s.spanningTreeInstances || {})) {
    for (const [name, p] of Object.entries(inst.interfaces || {})) {
      const inconsistent = Object.entries(p.inconsistentFeatures || {}).filter(([, on]) => on).map(([k]) => k);
      const prev = out.get(name);
      if (!prev || prev.state === "forwarding") {
        out.set(name, { state: p.state, role: p.role, edge: !!p.isEdgePort, inconsistent });
      }
    }
  }
  return out;
}

function parseStpSummary(s, topo) {
  const insts = Object.values(s.spanningTreeInstances || {});
  let lastChange = null, changes = 0;
  for (const t of Object.values(topo?.topologies || {})) {
    for (const p of Object.values(t.interfaces || {})) {
      lastChange = Math.max(lastChange ?? 0, p.lastChange || 0);
      changes += p.numChanges || 0;
    }
  }
  const ports = insts.flatMap((i) => Object.values(i.interfaces || {}));
  return {
    protocol: insts[0]?.protocol || "",
    lastChange,  // switch clock
    changes,
    blocking: ports.filter((p) => p.state && !["forwarding", "disabled"].includes(p.state)).length,
    inconsistent: ports.filter((p) => Object.values(p.inconsistentFeatures || {}).some(Boolean)).length,
  };
}

/** CPU and memory from `top` text. Memory excludes Linux buffers/cache. */
function parseTop(text) {
  const out = {};
  const cpu = /%Cpu\(s\):.*?([\d.]+)\s*id/.exec(text);
  if (cpu) out.cpu = Math.max(0, 100 - parseFloat(cpu[1]));
  const load = /load average:\s*([\d.]+),\s*([\d.]+),\s*([\d.]+)/.exec(text);
  if (load) out.load = load.slice(1, 4).map(Number);

  const fields = (line) => {
    const f = {};
    for (const [, n, k] of line.matchAll(/(\d+)\s+(total|used|free|buffers|buff\/cache|cached|avail Mem)/g)) f[k] = +n;
    return f;
  };
  const mem = fields(/^.*Mem\s*:.*$/m.exec(text)?.[0] || "");
  const swap = fields(/^.*Swap\s*:.*$/m.exec(text)?.[0] || "");
  if (mem.total) {
    const used = swap["avail Mem"] != null
      ? mem.total - swap["avail Mem"]
      : mem.total - (mem.free || 0) - (mem.buffers || 0) - (mem["buff/cache"] || 0) - (swap.cached || 0);
    out.memTotalKiB = mem.total;
    out.memUsedKiB = used;
    out.mem = (used / mem.total) * 100;
  }
  return out;
}

// Not in the JSON on 4.18: when each interface's counters were last cleared.
const CLEARS_CMD = "show interfaces";

/** name -> seconds since the counters were cleared, or null if never (i.e. since boot). */
function parseLastClears(text) {
  const out = new Map();
  const re = /^(\S+) is [\s\S]*?Last clearing of "show interface" counters (.*)$/gm;
  for (const m of text.matchAll(re)) out.set(m[1], m[2].trim() === "never" ? null : parseAgo(m[2]));
  return out;
}

/** "0:28:10 ago", "1 day, 2:03:04 ago", "2 weeks, 3 days ago" -> seconds (NaN if unknown). */
function parseAgo(s) {
  let sec = 0, found = false;
  const unit = { week: 604800, day: 86400, hour: 3600, minute: 60, second: 1 };
  for (const [, n, u] of s.matchAll(/(\d+) (week|day|hour|minute|second)s?/g)) { sec += +n * unit[u]; found = true; }
  const hms = /(\d+):(\d\d):(\d\d)/.exec(s);
  if (hms) { sec += +hms[1] * 3600 + +hms[2] * 60 + +hms[3]; found = true; }
  return found ? sec : NaN;
}
