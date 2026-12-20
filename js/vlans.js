"use strict";

/**
 * VLANs view: list with member ports and MAC counts; drawer to create,
 * rename, suspend/activate and delete, through the shared review flow.
 */

const VLAN_REFRESH_MS = 10_000;

state.view = "ports";
state.vlans = null;     // [{ id, name, active, status, ports, macs }]
state.vlanError = null;

// ---------- tabs ----------

$("tabs").addEventListener("click", (ev) => {
  const b = ev.target.closest("button");
  if (b) showView(b.dataset.view);
});

function showView(view) {
  state.view = view;
  for (const b of $("tabs").children) b.classList.toggle("on", b.dataset.view === view);
  for (const v of ["ports", "vlans", "events", "config"]) $(`${v}-view`).hidden = v !== view;
  if (view === "config") renderConfigView();
  clearInterval(state.vlanTicker);
  if (view === "vlans") {
    loadVlans();
    state.vlanTicker = setInterval(loadVlans, VLAN_REFRESH_MS);
  }
  if (view === "events") {
    state.unreadAlerts = 0;
    renderAlertBadge();
    renderEvents();
  }
  if (state.monitor) startEventPolling(); // faster log refresh while the Events tab is open
}

// ---------- list ----------

async function loadVlans() {
  if (!state.config) return;
  try {
    state.vlans = await state.config.vlanState();
    state.vlanError = null;
  } catch (e) {
    state.vlanError = e;
  }
  renderVlans();
}

const shortIf = (n) => n.replace(/^Ethernet/, "Et").replace(/^Port-Channel/, "Po").replace(/^Management/, "Ma");

/** How a port carries a VLAN, from the live status table. */
function portMode(name) {
  const i = state.snap?.interfaces.find((x) => x.name === name);
  return i?.vlan === "trunk" ? "trunk" : "access";
}

function renderVlans() {
  const tbody = $("vlan-rows");
  if (state.vlanError) {
    $("vlan-meta").textContent = `Couldn't read VLANs: ${state.vlanError.message}`;
    return;
  }
  const vlans = state.vlans || [];
  $("vlan-meta").textContent = `${vlans.length} VLANs · click one to edit`;
  tbody.innerHTML = vlans.map((v) => {
    const shown = v.ports.slice(0, 8).map(shortIf).join(", ");
    const more = v.ports.length > 8 ? ` +${v.ports.length - 8}` : "";
    const tip = v.ports.map((p) => `${p} (${portMode(p)})`).join("\n");
    return `<tr data-vlan="${v.id}">
      <td class="num name">${v.id}</td>
      <td>${escapeHtml(v.name)}${v.dynamic ? ' <span class="meta">dynamic</span>' : ""}</td>
      <td><span class="pill ${v.active ? "connected" : "disabled"}">${v.active ? "Active" : "Suspended"}</span></td>
      <td title="${escapeHtml(tip)}">${v.ports.length
        ? `${v.ports.length} <span class="meta">· ${escapeHtml(shown)}${more}</span>`
        : '<span class="meta">none</span>'}</td>
      <td class="num">${v.macs}</td>
    </tr>`;
  }).join("");
  const sel = state.panel?.kind === "vlan" ? state.panel.id : null;
  for (const tr of tbody.children) {
    const id = +tr.dataset.vlan;
    tr.classList.toggle("selected", id === sel);
    tr.addEventListener("click", () => openVlanPanel(id));
  }
}

$("new-vlan").addEventListener("click", () => openVlanPanel(null));

// ---------- drawer ----------

async function openVlanPanel(id) {
  if (state.panel?.phase === "review") await closeDrawer();
  const p = {
    kind: "vlan", id, isNew: id == null, phase: "edit",
    target: id == null ? "New VLAN" : `VLAN ${id}`,
    protected: false,
    safeNote: "Creating or renaming a VLAN can't cut traffic, so this is off by default.",
    render: () => renderVlanPanel(p),
    reload: (message) => reloadVlanPanel(p, message),
  };
  state.panel = p;
  markSelectedRow(null);
  openDrawer(p.isNew ? "New VLAN" : `VLAN ${id}`);
  if (!state.vlans) await loadVlans();
  p.cur = p.isNew ? null : state.vlans.find((v) => v.id === id) || null;
  p.render();
  renderVlans();
}

async function reloadVlanPanel(p, message) {
  await loadVlans();
  if (p.want && p.isNew) { // just created: switch the panel to the new VLAN
    p.id = p.want.id;
    p.isNew = false;
    p.target = `VLAN ${p.id}`;
    $("drawer-title").textContent = p.target;
  }
  p.cur = state.vlans.find((v) => v.id === p.id) || null;
  p.phase = "edit";
  p.message = message;
  if (state.panel === p) p.render();
  refreshUnsaved();
}

/** Access ports whose only VLAN this is: deleting or suspending it cuts them off. */
function accessPortsIn(v) {
  return (v?.ports || []).filter((n) => portMode(n) === "access");
}

function vlanFacts(v) {
  if (!v) return "";
  const ports = v.ports.length
    ? v.ports.map((n) => `<button class="portlink" data-port="${escapeHtml(n)}" title="${portMode(n)}">${escapeHtml(n)}</button>`).join(" ")
    : '<span class="meta">none</span>';
  return `<dl class="facts">
    <dt>Status</dt><dd><span class="pill ${v.active ? "connected" : "disabled"}">${v.active ? "Active" : "Suspended"}</span></dd>
    <dt>Ports</dt><dd class="portlinks">${ports}</dd>
    <dt>MACs</dt><dd>${v.macs} learned</dd>
  </dl>`;
}

function renderVlanPanel(p) {
  if (state.panel !== p) return;
  const body = $("drawer-body");
  if (["loading", "staging", "applying"].includes(p.phase)) {
    body.innerHTML = `${vlanFacts(p.cur)}<p class="meta">${busyText(p.phase)}</p>`;
    return;
  }
  if (p.phase === "review") {
    const affected = accessPortsIn(p.cur);
    const extra = p.deleting || p.cmds.includes("state suspend")
      ? `<div class="warnbox">${p.deleting ? "Deleting" : "Suspending"} VLAN ${p.id} stops all its traffic.${affected.length
          ? ` These access ports lose connectivity: ${affected.map(escapeHtml).join(", ")}.` : ""}</div>` : "";
    renderReview(p, extra);
    return;
  }
  if (!p.isNew && !p.cur) {
    body.innerHTML = `${p.message ? `<div class="okbox">${escapeHtml(p.message)}</div>` : ""}
      <p class="meta">VLAN ${p.id} doesn't exist (anymore).</p>`;
    p.message = null;
    return;
  }

  const v = p.cur;
  body.innerHTML = `
    ${p.message ? `<div class="okbox">${escapeHtml(p.message)}</div>` : ""}
    ${vlanFacts(v)}
    <h3>${p.isNew ? "Create" : "Configuration"}</h3>
    ${errorBox(p.error)}
    <form id="vlan-form" class="edit" autocomplete="off">
      ${p.isNew ? `<label>VLAN ID <input name="id" type="number" min="2" max="4094" required></label>` : ""}
      <label>Name <input name="name" type="text" maxlength="32" placeholder="${p.isNew ? "e.g. servers" : "default name"}"
        value="${escapeHtml(v?.name || "")}"></label>
      <label class="check"><input name="active" type="checkbox"${!v || v.active ? " checked" : ""}> Active</label>
      <div class="form-errors login-error" hidden></div>
      <button type="submit" class="primary" disabled>No changes</button>
    </form>
    ${!p.isNew ? `
      <h3>Delete</h3>
      ${v.id === 1
        ? '<p class="meta">VLAN 1 is the default VLAN and can\'t be deleted.</p>'
        : `<p class="meta">${accessPortsIn(v).length
            ? `${accessPortsIn(v).length} access port(s) use this VLAN and would lose connectivity.`
            : "No access ports use this VLAN."} You'll review the change before it's applied.</p>
           <div class="actions"><button class="secondary danger" id="delete-vlan">Delete VLAN ${v.id}…</button></div>`}` : ""}`;
  p.error = null;
  p.message = null;

  for (const b of body.querySelectorAll(".portlink")) b.addEventListener("click", () => {
    showView("ports");
    openPortPanel(b.dataset.port);
  });
  const f = $("vlan-form");
  const onInput = () => onVlanFormInput(p);
  f.addEventListener("input", onInput);
  f.addEventListener("change", onInput);
  f.addEventListener("submit", (ev) => { ev.preventDefault(); p.deleting = false; stageChanges(p); });
  onInput();
  $("delete-vlan")?.addEventListener("click", () => {
    p.deleting = true;
    p.cmds = [`no vlan ${p.id}`];
    p.risky = true;
    stageChanges(p);
  });
}

function onVlanFormInput(p) {
  const f = $("vlan-form");
  const want = {
    id: p.isNew ? (f.id.value.trim() === "" ? null : Number(f.id.value)) : p.id,
    name: f.name.value.trim(),
    active: f.active.checked,
  };
  p.want = want;
  if (p.isNew) p.target = want.id ? `VLAN ${want.id}` : "New VLAN"; // label in the log and the Keep bar
  const touched = !p.isNew || f.id.value.trim() !== "";
  const errs = touched ? validateVlan(want, (state.vlans || []).map((v) => v.id), p.isNew) : [];
  p.cmds = errs.length || !touched ? [] : buildVlanCommands(p.cur, want);
  p.risky = isRiskyVlan(p.cmds);
  const box = f.querySelector(".form-errors");
  box.hidden = !errs.length;
  box.innerHTML = errs.map(escapeHtml).join("<br>");
  const btn = f.querySelector("button[type=submit]");
  btn.disabled = !p.cmds.length;
  btn.textContent = errs.length ? "Fix the errors above"
    : p.isNew ? (p.cmds.length ? `Review new VLAN ${want.id}` : "Enter a VLAN ID")
    : p.cmds.length ? `Review ${p.cmds.length - 1} change${p.cmds.length > 2 ? "s" : ""}` : "No changes";
}
