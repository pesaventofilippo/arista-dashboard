"use strict";

/**
 * Side drawer: port details + edit form (staged in a config session, reviewed
 * as a diff, then applied), unsaved-changes view with Save, and change history.
 * Uses globals from app.js (state, $, escapeHtml, formatters).
 */

const UNSAVED_CHECK_MS = 60_000;

// ---------- drawer shell ----------

function openDrawer(title) {
  $("drawer-title").textContent = title;
  $("drawer").hidden = false;
  $("scrim").hidden = false;
}

async function closeDrawer() {
  const p = state.panel;
  state.panel = null;
  $("drawer").hidden = true;
  $("scrim").hidden = true;
  markSelectedRow(null);
  if (state.vlans) renderVlans();
  // A staged-but-not-applied session would linger on the switch: discard it.
  if (p?.phase === "review" && p.session) await state.config.abort(p.session).catch(() => {});
}

$("drawer-close").addEventListener("click", closeDrawer);
$("scrim").addEventListener("click", closeDrawer);
document.addEventListener("keydown", (ev) => { if (ev.key === "Escape" && !$("drawer").hidden) closeDrawer(); });

function markSelectedRow(name) {
  for (const [n, r] of state.rows) r.tr.classList.toggle("selected", n === name);
}

function renderDiff(text) {
  if (!text) return `<p class="meta">No differences.</p>`;
  const lines = text.split("\n").filter((l) => !l.startsWith("---") && !l.startsWith("+++"));
  return `<pre class="diff">${lines.map((l) => {
    const cls = l.startsWith("+") ? "add" : l.startsWith("-") ? "del" : l.startsWith("@@") ? "hunk" : "";
    return `<span class="${cls}">${escapeHtml(l)}</span>`;
  }).join("\n")}</pre>`;
}

function errorBox(err) {
  return err ? `<div class="login-error">${escapeHtml(err.message || String(err))}</div>` : "";
}

// ---------- port panel ----------

async function openPortPanel(name) {
  if (state.panel?.phase === "review") await closeDrawer();
  state.panel = {
    kind: "port", name, phase: "loading", target: name,
    protected: state.apiIfaces.includes(name),
    safeNote: "Description-only changes can't cut traffic, so this is off by default.",
    render: renderPortPanel,
    reload: loadPortState,
  };
  markSelectedRow(name);
  openDrawer(name);
  renderPortPanel();
  await loadPortState();
}

async function loadPortState(message) {
  const p = state.panel;
  try {
    p.cur = await state.config.interfaceState(p.name);
    p.phase = "edit";
    p.error = null;
    p.message = message || null;
  } catch (e) {
    p.phase = "error";
    p.error = e;
  }
  if (state.panel === p) renderPortPanel();
}

function portFacts(i) {
  if (!i) return "";
  const rows = [];
  const add = (k, v) => v && rows.push(`<dt>${k}</dt><dd>${v}</dd>`);
  const st = statusInfo(i);
  add("Status", `<span class="pill ${escapeHtml(i.linkStatus)}">${escapeHtml(STATUS_TEXT[i.linkStatus] || i.linkStatus)}</span>` +
      (st.sub ? ` <span class="meta">${escapeHtml(st.sub)}</span>` : ""));
  if (i.linkStatus === "connected") add("Speed", escapeHtml(`${fmtSpeed(i.bandwidth)} ${i.type || ""}`));
  const nb = neighborInfo(i);
  add("Neighbor", nb.text && escapeHtml(nb.text));
  if (i.lacp) add("LACP", escapeHtml(i.lacp.ok ? `Active in ${i.lacp.po}` : `${i.lacp.po}: ${i.lacp.reason}`));
  if (i.portChannel) add("Members", escapeHtml(`${i.portChannel.active} of ${i.portChannel.total} active`));
  if (i.stp && i.linkStatus === "connected") add("STP", escapeHtml(`${i.stp.role}, ${i.stp.state}${i.stp.edge ? ", edge" : ""}`));
  add("Traffic", `<span class="in">${fmtBps(i.inBps)}</span> in · <span class="out">${fmtBps(i.outBps)}</span> out`);
  add("Total", escapeHtml(`${fmtBytes(i.octets.in)} in · ${fmtBytes(i.octets.out)} out, ${countersSince(i)}`));
  add("Drops", escapeHtml(`${i.discards.in.toLocaleString()} in · ${i.discards.out.toLocaleString()} out`));
  add("Errors", escapeHtml(`${i.errors.in.toLocaleString()} in · ${i.errors.out.toLocaleString()} out`));
  return `<dl class="facts">${rows.join("")}</dl>`;
}

function portForm(cur, iface) {
  const allowLag = iface?.group === "Ethernet";
  const vlanOpts = cur.vlans.map((v) => `<option value="${v.id}">${escapeHtml(v.name)}</option>`).join("");
  const sel = (v, opts) => opts.map((o) => `<option value="${o}"${o === v ? " selected" : ""}>${o}</option>`).join("");
  return `
    <form id="port-form" class="edit" autocomplete="off">
      <datalist id="vlan-ids">${vlanOpts}</datalist>
      <label>Description
        <input name="description" type="text" maxlength="240" value="${escapeHtml(cur.description)}">
      </label>
      <div class="row2">
        <label class="check"><input name="enabled" type="checkbox"${cur.enabled ? " checked" : ""}> Enabled</label>
        <label>MTU <input name="mtu" type="number" min="68" max="9214" value="${cur.mtu ?? ""}"
          placeholder="${cur.mtu == null && cur.effectiveMtu ? `default (${cur.effectiveMtu})` : "default"}"></label>
      </div>
      ${cur.switchport ? `<p class="meta hint">On switched ports EOS 4.18 applies MTU to routed traffic only: bridged
        frames up to ${cur.effectiveMtu ?? 9214} bytes pass regardless.</p>` : ""}
      ${allowLag ? `
      <div class="row2">
        <label>Port-Channel <input name="channelGroup" type="number" min="1" max="2000" placeholder="none" value="${cur.channelGroup ?? ""}"></label>
        <label>LACP mode <select name="lacpMode">${sel(cur.lacpMode, ["active", "passive", "on"])}</select></label>
      </div>` : ""}
      ${cur.switchport ? `
      <div class="lag-note meta" hidden>VLAN settings come from the Port-Channel this port joins.</div>
      <div class="switchport">
        <label>Mode <select name="mode">${sel(cur.mode, ["access", "trunk"])}</select></label>
        <div class="row2 access">
          <label>Access VLAN <input name="accessVlan" type="number" min="1" max="4094" list="vlan-ids" value="${cur.accessVlan ?? ""}"></label>
        </div>
        <div class="row2 trunk">
          <label>Allowed VLANs <input name="trunkAllowed" type="text" placeholder="all, none, 1,10-20" value="${escapeHtml(cur.trunkAllowed)}"></label>
          <label>Native VLAN <input name="nativeVlan" type="number" min="1" max="4094" list="vlan-ids" value="${cur.nativeVlan ?? ""}"></label>
        </div>
        <div class="row2">
          <label class="check"><input name="portfast" type="checkbox"${cur.portfast ? " checked" : ""}> PortFast</label>
          <label class="check"><input name="bpduguard" type="checkbox"${cur.bpduguard ? " checked" : ""}> BPDU Guard</label>
        </div>
        <p class="meta hint">For ports to end devices only: PortFast skips the spanning-tree wait when the link comes up;
          BPDU Guard shuts the port down if another switch is plugged into it (a loop guard).</p>
      </div>` : ""}
      <div class="form-errors login-error" hidden></div>
      <button type="submit" class="primary" disabled>No changes</button>
    </form>`;
}

function readPortForm(cur) {
  const f = $("port-form");
  const num = (el, fallback) => (el ? (el.value.trim() === "" ? null : Number(el.value)) : fallback);
  return {
    description: f.description.value.trim(),
    enabled: f.enabled.checked,
    mtu: num(f.mtu, cur.mtu),
    mode: f.mode ? f.mode.value : cur.mode,
    accessVlan: num(f.accessVlan, cur.accessVlan),
    trunkAllowed: f.trunkAllowed ? f.trunkAllowed.value.trim().toLowerCase().replace(/\s+/g, "") : cur.trunkAllowed,
    nativeVlan: num(f.nativeVlan, cur.nativeVlan),
    channelGroup: num(f.channelGroup, cur.channelGroup),
    lacpMode: f.lacpMode ? f.lacpMode.value : cur.lacpMode,
    portfast: f.portfast ? f.portfast.checked : cur.portfast,
    bpduguard: f.bpduguard ? f.bpduguard.checked : cur.bpduguard,
  };
}

/** Recompute commands as the form changes: toggles fields, validates, labels the button. */
function onPortFormInput() {
  const p = state.panel, f = $("port-form");
  const want = readPortForm(p.cur);
  const inLag = want.channelGroup != null;
  const sp = f.querySelector(".switchport");
  if (sp) {
    sp.hidden = inLag;
    f.querySelector(".lag-note").hidden = !inLag;
    f.querySelector(".access").hidden = want.mode !== "access";
    f.querySelector(".trunk").hidden = want.mode !== "trunk";
  }
  const iface = state.snap?.interfaces.find((x) => x.name === p.name);
  const errs = validateEdit(want, p.cur);
  p.cmds = errs.length ? [] : buildCommands(p.cur, want, { allowChannelGroup: iface?.group === "Ethernet" });
  p.risky = isRisky(p.cmds);
  const box = f.querySelector(".form-errors");
  box.hidden = !errs.length;
  box.innerHTML = errs.map(escapeHtml).join("<br>");
  const btn = f.querySelector("button[type=submit]");
  const n = Math.max(0, p.cmds.length - 1);
  btn.disabled = !n;
  btn.textContent = errs.length ? "Fix the errors above" : n ? `Review ${n} change${n > 1 ? "s" : ""}` : "No changes";
}

// ---------- review → apply → keep/revert, shared by every panel ----------
//
// A panel object p carries: cmds, target (label for log/notice), protected (always
// auto-revert), risky (auto-revert on by default), safeNote, render(), reload(message).

async function stageChanges(p) {
  if (!p.cmds?.length) return;
  p.phase = "staging";
  p.render();
  p.session = SwitchConfig.newSessionName();
  try {
    p.warnings = await state.config.stage(p.session, p.cmds);
    p.diff = await state.config.diff(p.session);
    p.phase = "review";
    p.revert = p.risky || p.protected;
  } catch (e) {
    p.phase = "edit";
    p.error = e;
    p.session = null;
  }
  if (state.panel === p) p.render();
}

async function applyChanges(p) {
  const revert = p.protected || $("revert-check").checked;
  p.phase = "applying";
  p.render();
  try {
    await state.config.commit(p.session, revert ? REVERT_AFTER_S : 0);
    logChange({ session: p.session, switch: state.client.baseUrl, iface: p.target, commands: p.cmds, diff: p.diff,
                outcome: revert ? "applied, waiting for confirmation" : "applied" });
    if (revert) startTimedChange({ session: p.session, iface: p.target, endsAt: Date.now() + REVERT_AFTER_S * 1000 });
    p.session = null;
    await p.reload(revert
      ? `Applied. Confirm with Keep in the bar at the bottom left within ${REVERT_AFTER_S / 60} minutes, or it reverts by itself.`
      : "Applied.");
    refreshUnsaved();
  } catch (e) {
    p.phase = "review";
    p.error = e;
    p.render();
  }
}

async function discardChanges(p) {
  p.phase = "applying";
  p.render();
  await state.config.abort(p.session).catch(() => {});
  p.session = null;
  p.phase = "edit";
  p.render();
}

/** The review step: the switch's diff, warnings, auto-revert choice, Apply / Discard. */
function renderReview(p, extraHtml = "") {
  $("drawer-body").innerHTML = `
    ${extraHtml}
    <h3>Review</h3>
    <p class="meta">Staged in session <code>${escapeHtml(p.session)}</code>. Nothing is live yet.</p>
    ${(p.warnings || []).map((w) => `<div class="warnbox">Switch warning: ${escapeHtml(w)}</div>`).join("")}
    ${renderDiff(p.diff)}
    <label class="check revert">
      <input id="revert-check" type="checkbox"${p.revert ? " checked" : ""}${p.protected ? " disabled" : ""}>
      Revert automatically after ${REVERT_AFTER_S / 60} minutes unless I confirm
    </label>
    ${p.risky || p.protected ? "" : `<p class="meta">${escapeHtml(p.safeNote || "This change can't cut traffic, so this is off by default.")}</p>`}
    ${errorBox(p.error)}
    <div class="actions">
      <button class="primary" id="apply-btn">Apply</button>
      <button class="secondary" id="discard-btn">Discard</button>
    </div>`;
  p.error = null;
  $("apply-btn").addEventListener("click", () => applyChanges(p));
  $("discard-btn").addEventListener("click", () => discardChanges(p));
}

function busyText(phase) {
  return phase === "loading" ? "Reading configuration…"
    : phase === "staging" ? "Staging changes in a configuration session…" : "Talking to the switch…";
}

function renderPortPanel() {
  const p = state.panel;
  if (!p || p.kind !== "port") return;
  const body = $("drawer-body");
  const iface = state.snap?.interfaces.find((x) => x.name === p.name);
  const warnProtected = p.protected
    ? `<div class="warnbox">The dashboard reaches the switch through this interface. A wrong change can cut you off,
       so changes here always auto-revert unless you confirm them.</div>` : "";

  if (p.phase === "loading" || p.phase === "staging" || p.phase === "applying") {
    body.innerHTML = `${portFacts(iface)}<p class="meta">${busyText(p.phase)}</p>`;
    return;
  }
  if (p.phase === "error") {
    body.innerHTML = `${portFacts(iface)}${errorBox(p.error)}`;
    return;
  }
  if (p.phase === "review") {
    renderReview(p, warnProtected);
    return;
  }
  // edit
  body.innerHTML = `
    ${p.message ? `<div class="okbox">${escapeHtml(p.message)}</div>` : ""}
    ${portFacts(iface)}
    <div class="clear-row" id="clear-row">
      <button class="link" id="clear-port-btn">Clear counters</button>
    </div>
    ${warnProtected}
    <h3>Configuration</h3>
    ${errorBox(p.error)}
    ${portForm(p.cur, iface)}
    <details class="running"><summary>Running config</summary><pre>${escapeHtml(p.cur.runningConfig)}</pre></details>`;
  p.error = null;
  p.message = null;
  $("clear-port-btn").addEventListener("click", () => confirmClearCounters($("clear-row"), p.name));
  const f = $("port-form");
  f.addEventListener("input", onPortFormInput);
  f.addEventListener("change", onPortFormInput);
  f.addEventListener("submit", (ev) => { ev.preventDefault(); stageChanges(p); });
  onPortFormInput();
}

/** Keep the facts block live while the panel is open on the edit form. */
function refreshPanelFacts() {
  const p = state.panel;
  if (p?.kind !== "port" || p.phase !== "edit") return;
  const facts = $("drawer-body").querySelector(".facts");
  const iface = state.snap?.interfaces.find((x) => x.name === p.name);
  if (facts && iface) facts.outerHTML = portFacts(iface);
}

// ---------- clear counters ----------

/** Inline confirmation inside `box`; name = one interface, or null for all. */
function confirmClearCounters(box, name) {
  const what = name ? `the counters of ${name}` : "the counters of every interface";
  box.innerHTML = `<div class="warnbox">Clear ${escapeHtml(what)}? Traffic, drop and error totals restart from zero
      (link-change counts too). This can't be undone, but changes no configuration.
      <div class="actions"><button class="primary" id="clear-yes">Clear</button>
      <button class="secondary" id="clear-no">Cancel</button></div></div>`;
  $("clear-no").addEventListener("click", () => {
    if (!name) { closeDrawer(); return; }
    box.innerHTML = `<button class="link" id="clear-port-btn">Clear counters</button>`;
    $("clear-port-btn").addEventListener("click", () => confirmClearCounters(box, name));
  });
  $("clear-yes").addEventListener("click", async () => {
    $("clear-yes").disabled = true;
    $("clear-yes").textContent = "Clearing…";
    try {
      await state.config.clearCounters(name);
      if (state.monitor) state.monitor._clearsAt = 0; // re-read "last cleared" on the next poll
      logChange({ session: null, switch: state.client.baseUrl, iface: name || "all interfaces",
                  commands: [name ? `clear counters ${name}` : "clear counters"], diff: "", outcome: "counters cleared" });
      box.innerHTML = `<div class="okbox">Counters cleared. Totals restart from zero; rates recover within a few seconds.</div>`;
    } catch (e) {
      box.innerHTML = errorBox(e);
    }
  });
}

$("clear-all-btn").addEventListener("click", async () => {
  if (state.panel?.phase === "review") await closeDrawer();
  state.panel = { kind: "clear-all" };
  markSelectedRow(null);
  openDrawer("Clear all counters");
  $("drawer-body").innerHTML = `<div id="clear-all-box"></div>`;
  confirmClearCounters($("clear-all-box"), null);
});

// ---------- timed changes (auto-revert) ----------

function startTimedChange(t) {
  state.timed = t;
  renderNotice();
  clearInterval(state.timedTicker);
  state.timedTicker = setInterval(renderNotice, 1000);
  watchTimedSession(t.session);
}

/** If the session disappears (confirmed or reverted elsewhere, or expired), stop asking. */
function watchTimedSession(session) {
  const iv = setInterval(async () => {
    if (state.timed?.session !== session) { clearInterval(iv); return; }
    try {
      const open = await state.config.ownSessions();
      const t = state.timed;
      if (!open.some((s) => s.name === session) && t?.session === session) {
        clearInterval(iv);
        clearInterval(state.timedTicker);
        state.timed = null;
        const expired = !t.endsAt || Date.now() > t.endsAt - 15_000;
        updateChangeLog(session, { outcome: expired ? "reverted automatically (not confirmed)" : "confirmed or reverted elsewhere" });
        $("notice").innerHTML = `<span>${escapeHtml(t.iface || "The pending change")} was ${expired ? "reverted automatically" : "resolved from another window"}.</span>`;
        setTimeout(() => { if (!state.timed) $("notice").hidden = true; }, 8000);
        afterRevert();
      }
    } catch { /* try again next time */ }
  }, 10_000);
}

function renderNotice() {
  const t = state.timed, el = $("notice");
  if (!t) { el.hidden = true; clearInterval(state.timedTicker); return; }
  el.hidden = false;
  const left = t.endsAt ? Math.round((t.endsAt - Date.now()) / 1000) : null;
  if (left != null && left <= 0) {
    el.innerHTML = `<span>${escapeHtml(t.iface || "The change")} was reverted automatically.</span>`;
    updateChangeLog(t.session, { outcome: "reverted automatically (not confirmed)" });
    clearInterval(state.timedTicker);
    state.timed = null;
    afterRevert();
    setTimeout(() => { if (!state.timed) el.hidden = true; }, 8000);
    return;
  }
  const what = t.iface ? `${t.iface} changed.` : "A change made from this dashboard is waiting for confirmation.";
  const when = left != null ? `Reverts automatically in ${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}.` : "It will revert automatically.";
  // Build the buttons once; afterwards only the text changes, so clicks are never lost to a re-render.
  if (!$("keep-btn")) {
    el.innerHTML = `<span id="notice-text"></span>
      <button class="primary" id="keep-btn">Keep</button>
      <button class="secondary" id="revert-btn">Revert now</button>`;
    $("keep-btn").onclick = () => resolveTimed(true);
    $("revert-btn").onclick = () => resolveTimed(false);
  }
  $("notice-text").textContent = `${what} Keep it? ${when}`;
}

async function resolveTimed(keep) {
  const t = state.timed;
  if (!t) return;
  clearInterval(state.timedTicker);
  $("notice").innerHTML = `<span>${keep ? "Confirming…" : "Reverting…"}</span>`;
  try {
    if (keep) await state.config.confirm(t.session);
    else await state.config.abort(t.session);
    updateChangeLog(t.session, { outcome: keep ? "applied and confirmed" : "reverted" });
    state.timed = null;
    $("notice").innerHTML = `<span>${keep ? "Change kept." : "Reverting: the switch restores the previous config in a few seconds."}</span>`;
    setTimeout(() => { if (!state.timed) $("notice").hidden = true; }, 6000);
    if (keep) refreshUnsaved(); else afterRevert();
  } catch (e) {
    $("notice").innerHTML = `<span>Couldn't ${keep ? "confirm" : "revert"}: ${escapeHtml(e.message)}</span>`;
    state.timedTicker = setInterval(renderNotice, 4000);
  }
}

/** The switch takes a few seconds to roll back; then re-read what changed. */
function afterRevert() {
  setTimeout(() => {
    refreshUnsaved();
    const p = state.panel;
    if (p?.reload && p.phase === "edit") p.reload("Reverted.");      // re-reads its own data (and the VLAN list)
    else if (state.view === "vlans") loadVlans();
  }, 7000);
}

// ---------- unsaved changes + save ----------

async function refreshUnsaved() {
  if (!state.config) return;
  try {
    state.unsaved = await state.config.unsavedDiff();
  } catch { return; }
  $("unsaved-btn").hidden = !state.unsaved;
  if (state.panel?.kind === "unsaved") renderUnsavedPanel();
}

$("unsaved-btn").addEventListener("click", async () => {
  if (state.panel?.phase === "review") await closeDrawer();
  state.panel = { kind: "unsaved" };
  markSelectedRow(null);
  openDrawer("Unsaved changes");
  renderUnsavedPanel();
  refreshUnsaved();
});

function renderUnsavedPanel(error) {
  const body = $("drawer-body");
  if (!state.unsaved) {
    body.innerHTML = `<div class="okbox">The running config matches the startup config: nothing to save.</div>`;
    return;
  }
  body.innerHTML = `
    <p class="meta">Running config compared with the startup config. These changes are live but will be lost
      at the next reboot unless you save them.</p>
    ${state.timed ? `<div class="warnbox">A change is still waiting for confirmation. Keep or revert it before saving.</div>` : ""}
    ${renderDiff(state.unsaved)}
    ${error ? errorBox(error) : ""}
    <div class="actions"><button class="primary" id="save-btn"${state.timed ? " disabled" : ""}>Save to startup-config</button></div>`;
  $("save-btn").addEventListener("click", async () => {
    $("save-btn").disabled = true;
    $("save-btn").textContent = "Saving…";
    try {
      await state.config.save();
      logChange({ session: null, switch: state.client.baseUrl, iface: "running-config", commands: ["copy running-config startup-config"],
                  diff: state.unsaved, outcome: "saved to startup-config" });
      await refreshUnsaved();
      renderUnsavedPanel();
    } catch (e) {
      renderUnsavedPanel(e);
    }
  });
}

// ---------- history ----------

$("history-btn").addEventListener("click", async () => {
  if (state.panel?.phase === "review") await closeDrawer();
  state.panel = { kind: "history" };
  markSelectedRow(null);
  openDrawer("Change history");
  const log = loadChangeLog();
  $("drawer-body").innerHTML = log.length ? `
    <p class="meta">Changes made from this browser (last ${LOG_MAX}).</p>
    ${log.map((e) => `
      <details class="history">
        <summary><strong>${escapeHtml(e.iface)}</strong> · ${escapeHtml(e.outcome)}
          <span class="meta">${new Date(e.updatedAt || e.at).toLocaleString()}</span></summary>
        <pre>${escapeHtml(e.commands.join("\n"))}</pre>
        ${e.diff ? renderDiff(e.diff) : ""}
      </details>`).join("")}` : `<p class="meta">No changes made from this browser yet.</p>`;
});

// ---------- startup ----------

/** After connecting: learn the protected interfaces, clean up, resume pending timed changes. */
async function initConfig() {
  try {
    state.apiIfaces = await state.config.apiInterfaces();
  } catch { state.apiIfaces = ["Management1"]; }
  try {
    for (const s of await state.config.ownSessions()) {
      if (s.state === "pending") {
        await state.config.abort(s.name).catch(() => {}); // staged in a closed tab, never applied
      } else if (s.state === "pendingCommitTimer" && !state.timed) {
        const entry = loadChangeLog().find((e) => e.session === s.name);
        startTimedChange({ session: s.name, iface: entry?.iface || null,
                           endsAt: entry ? entry.at + REVERT_AFTER_S * 1000 : null });
      }
    }
  } catch (e) { console.warn("session check failed:", e); }
  refreshUnsaved();
  clearInterval(state.unsavedTicker);
  state.unsavedTicker = setInterval(refreshUnsaved, UNSAVED_CHECK_MS);
}
