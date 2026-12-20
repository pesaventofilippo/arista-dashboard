"use strict";

/**
 * Bulk edit: select ports in the table, set any fields once ("unchanged" by
 * default), review one diff for all of them, apply in one config session.
 */

state.selected = new Set();

function toggleSelected(name, on) {
  if (on) state.selected.add(name); else state.selected.delete(name);
  renderSelection();
}

function renderSelection() {
  const n = state.selected.size;
  $("selbar").hidden = !n;
  $("sel-text").textContent = `${n} port${n === 1 ? "" : "s"} selected`;
  for (const [name, row] of state.rows) row.cells.sel.firstChild.checked = state.selected.has(name);
  const shown = [...state.rows].filter(([, r]) => !r.tr.hidden).map(([name]) => name);
  const all = $("select-all");
  all.checked = shown.length > 0 && shown.every((x) => state.selected.has(x));
  all.indeterminate = !all.checked && shown.some((x) => state.selected.has(x));
}

$("select-all").addEventListener("change", (ev) => {
  for (const [name, row] of state.rows) {
    if (!row.tr.hidden) ev.target.checked ? state.selected.add(name) : state.selected.delete(name);
  }
  renderSelection();
});
$("sel-clear").addEventListener("click", () => { state.selected.clear(); renderSelection(); });
$("bulk-edit-btn").addEventListener("click", () => openBulkPanel());

// ---------- panel ----------

const BULK_VLAN_LIST_RE = /^(all|none|\d{1,4}(-\d{1,4})?(,\d{1,4}(-\d{1,4})?)*)$/;

/** Ports whose VLAN settings can't be set: LAG members (the Port-Channel decides) and routed ports. */
function vlanSkipReason(i) {
  if (i.lacp || /^in Po/.test(i.vlan)) return `member of ${i.lacp?.po || i.vlan.slice(3)}`;
  if (i.vlan === "routed" || i.group === "Management") return "routed";
  return "";
}

async function openBulkPanel() {
  if (state.panel?.phase === "review") await closeDrawer();
  const names = [...state.selected];
  const p = {
    kind: "bulk", names, phase: "edit",
    target: names.length <= 3 ? names.join(", ") : `${names.length} ports`,
    protected: names.some((n) => state.apiIfaces.includes(n)),
    safeNote: "Description-only changes can't cut traffic, so this is off by default.",
    render: () => renderBulkPanel(p),
    reload: async (message) => { p.phase = "edit"; p.message = message; p.render(); refreshUnsaved(); },
  };
  state.panel = p;
  markSelectedRow(null);
  openDrawer(`Edit ${names.length} port${names.length === 1 ? "" : "s"}`);
  p.render();
}

function renderBulkPanel(p) {
  if (state.panel !== p) return;
  const body = $("drawer-body");
  if (["staging", "applying"].includes(p.phase)) { body.innerHTML = `<p class="meta">${busyText(p.phase)}</p>`; return; }
  const ifaces = p.names.map((n) => state.snap.interfaces.find((i) => i.name === n)).filter(Boolean);
  const skipped = ifaces.filter(vlanSkipReason);
  const warnProtected = p.protected ? `<div class="warnbox">The selection includes the interface the dashboard reaches the
      switch through. Changes always auto-revert unless you confirm them.</div>` : "";
  if (p.phase === "review") { renderReview(p, warnProtected); return; }

  const sel = (name, opts) => `<select name="${name}">${opts.map(([v, t]) => `<option value="${v}">${t}</option>`).join("")}</select>`;
  body.innerHTML = `
    ${p.message ? `<div class="okbox">${escapeHtml(p.message)}</div>` : ""}
    <p class="bulk-ports">${ifaces.map((i) => `<button class="portlink" data-port="${escapeHtml(i.name)}">${escapeHtml(i.name)}</button>`).join(" ")}</p>
    ${warnProtected}
    <p class="meta">Empty fields and "unchanged" leave each port as it is.</p>
    ${errorBox(p.error)}
    <form id="bulk-form" class="edit" autocomplete="off">
      <label>Description <input name="description" type="text" maxlength="240" placeholder="unchanged"></label>
      <div class="row2">
        <label>State ${sel("enabled", [["", "unchanged"], ["on", "enabled"], ["off", "shut down"]])}</label>
        <label>MTU <input name="mtu" type="number" min="68" max="9214" placeholder="unchanged"></label>
      </div>
      <label>Mode ${sel("mode", [["", "unchanged"], ["access", "access"], ["trunk", "trunk"]])}</label>
      <div class="row2">
        <label>Access VLAN <input name="accessVlan" type="number" min="1" max="4094" placeholder="unchanged" list="bulk-vlans"></label>
        <label>Native VLAN <input name="nativeVlan" type="number" min="1" max="4094" placeholder="unchanged" list="bulk-vlans"></label>
      </div>
      <label>Allowed VLANs (trunk) <input name="trunkAllowed" type="text" placeholder="unchanged, or all, none, 1,10-20"></label>
      <div class="row2">
        <label>PortFast ${sel("portfast", [["", "unchanged"], ["on", "on"], ["off", "off"]])}</label>
        <label>BPDU Guard ${sel("bpduguard", [["", "unchanged"], ["on", "on"], ["off", "off"]])}</label>
      </div>
      <datalist id="bulk-vlans">${(state.vlans || []).map((v) => `<option value="${v.id}">${escapeHtml(v.name)}</option>`).join("")}</datalist>
      ${skipped.length ? `<p class="meta hint">VLAN and spanning-tree settings are skipped for ${skipped.map((i) => `${escapeHtml(i.name)} (${vlanSkipReason(i)})`).join(", ")}.</p>` : ""}
      <div class="form-errors login-error" hidden></div>
      <button type="submit" class="primary" disabled>No changes</button>
    </form>`;
  p.error = null;
  p.message = null;

  for (const b of body.querySelectorAll(".portlink")) b.addEventListener("click", () => openPortPanel(b.dataset.port));
  const f = $("bulk-form");
  const onInput = () => onBulkInput(p, ifaces);
  f.addEventListener("input", onInput);
  f.addEventListener("change", onInput);
  f.addEventListener("submit", (ev) => { ev.preventDefault(); stageChanges(p); });
  onInput();
  if (!state.vlans) loadVlans().then(() => { if (state.panel === p && p.phase === "edit") p.render(); });
}

function onBulkInput(p, ifaces) {
  const f = $("bulk-form");
  const v = (n) => f[n].value.trim();
  const int = (n) => (v(n) === "" ? null : Number(v(n)));
  const want = {
    description: v("description"), enabled: v("enabled"), mtu: int("mtu"), mode: v("mode"),
    accessVlan: int("accessVlan"), nativeVlan: int("nativeVlan"), trunkAllowed: v("trunkAllowed").toLowerCase().replace(/\s+/g, ""),
    portfast: v("portfast"), bpduguard: v("bpduguard"),
  };
  const errs = [];
  const vlanOk = (x) => x == null || (Number.isInteger(x) && x >= 1 && x <= 4094);
  if (/[\x00-\x1f\x7f]/.test(want.description)) errs.push("Description can't contain control characters.");
  if (want.mtu != null && !(Number.isInteger(want.mtu) && want.mtu >= 68 && want.mtu <= 9214)) errs.push("MTU must be between 68 and 9214.");
  if (!vlanOk(want.accessVlan) || !vlanOk(want.nativeVlan)) errs.push("VLANs must be between 1 and 4094.");
  if (want.trunkAllowed && !BULK_VLAN_LIST_RE.test(want.trunkAllowed)) errs.push('Allowed VLANs: use "all", "none" or a list like 1,10-20.');

  const common = [];
  if (want.description) common.push(`description ${want.description}`);
  if (want.enabled) common.push(want.enabled === "on" ? "no shutdown" : "shutdown");
  if (want.mtu != null) common.push(`mtu ${want.mtu}`);
  const vlanCmds = [];
  if (want.mode) vlanCmds.push(`switchport mode ${want.mode}`);
  if (want.accessVlan != null) vlanCmds.push(`switchport access vlan ${want.accessVlan}`);
  if (want.trunkAllowed) vlanCmds.push(`switchport trunk allowed vlan ${want.trunkAllowed}`);
  if (want.nativeVlan != null) vlanCmds.push(`switchport trunk native vlan ${want.nativeVlan}`);
  if (want.portfast) vlanCmds.push(want.portfast === "on" ? "spanning-tree portfast" : "no spanning-tree portfast");
  if (want.bpduguard) vlanCmds.push(want.bpduguard === "on" ? "spanning-tree bpduguard enable" : "no spanning-tree bpduguard");

  p.cmds = [];
  if (!errs.length) {
    for (const i of ifaces) {
      const cmds = [...common, ...(vlanSkipReason(i) ? [] : vlanCmds)];
      if (cmds.length) p.cmds.push(`interface ${i.name}`, ...cmds);
    }
  }
  p.risky = p.cmds.some((c) => !/^interface |^(no )?description\b/.test(c));
  const box = f.querySelector(".form-errors");
  box.hidden = !errs.length;
  box.innerHTML = errs.map(escapeHtml).join("<br>");
  const btn = f.querySelector("button[type=submit]");
  const ports = p.cmds.filter((c) => c.startsWith("interface ")).length;
  btn.disabled = !p.cmds.length;
  btn.textContent = errs.length ? "Fix the errors above" : ports ? `Review changes on ${ports} port${ports > 1 ? "s" : ""}` : "No changes";
}
