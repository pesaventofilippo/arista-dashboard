"use strict";

/**
 * Cooling panel (click the Fans or Temp chip): every fan and temperature
 * sensor, and fan control: automatic, or a fixed speed of 30–100 %
 * (`[no] environment fan-speed override N`, verified on 4.18).
 */

const FAN_MIN = 30, FAN_MAX = 100;

$("health").addEventListener("click", (ev) => {
  const chipEl = ev.target.closest(".chip[data-key]");
  if (chipEl && ["fans", "temp"].includes(chipEl.dataset.key)) openCoolingPanel();
});

async function openCoolingPanel() {
  if (state.panel?.phase === "review") await closeDrawer();
  const p = {
    kind: "cooling", phase: "loading", target: "Fan speed",
    protected: false, risky: false,
    safeNote: "Fan speed can't cut traffic, so this is off by default. Watch the temperatures after a change.",
    render: () => renderCoolingPanel(p),
    reload: (message) => loadCooling(p, message),
  };
  state.panel = p;
  markSelectedRow(null);
  openDrawer("Cooling");
  p.render();
  await loadCooling(p);
}

async function loadCooling(p, message) {
  try {
    const [cooling, temp] = await state.client.runCmds(["show environment cooling", "show environment temperature"]);
    p.cooling = parseCooling(cooling);
    p.temps = parseTemps(temp);
    p.phase = "edit";
    p.message = message || null;
  } catch (e) {
    p.phase = "error";
    p.error = e;
  }
  if (state.panel === p) p.render();
}

function renderCoolingPanel(p) {
  if (state.panel !== p) return;
  const body = $("drawer-body");
  if (["loading", "staging", "applying"].includes(p.phase)) { body.innerHTML = `<p class="meta">${busyText(p.phase)}</p>`; return; }
  if (p.phase === "error") { body.innerHTML = errorBox(p.error); return; }
  if (p.phase === "review") {
    const low = p.want?.fixed && p.want.speed < 50;
    renderReview(p, low ? `<div class="warnbox">A low fixed speed can let the switch run hot. Check the temperatures
      for a while after applying.</div>` : "");
    return;
  }

  const c = p.cooling;
  const manual = c.mode === "manual";
  const tempClass = (t) => (t.alert || t.current >= t.overheat ? "bad" : t.current >= t.overheat - 10 ? "warn" : "");
  body.innerHTML = `
    ${p.message ? `<div class="okbox">${escapeHtml(p.message)}</div>` : ""}
    <dl class="facts">
      <dt>Status</dt><dd>${c.status === "coolingOk" ? "OK" : escapeHtml(c.status)}</dd>
      <dt>Mode</dt><dd>${manual ? `fixed at ${c.override}%` : "automatic"}</dd>
      ${c.ambient != null ? `<dt>Ambient</dt><dd>${c.ambient}°C</dd>` : ""}
      ${c.airflow ? `<dt>Airflow</dt><dd>${escapeHtml(c.airflow.replace(/Airflow$/, "").replace(/([A-Z])/g, " $1").toLowerCase())}</dd>` : ""}
    </dl>
    <h3>Fans</h3>
    <table class="mini">
      <thead><tr><th>Fan</th><th class="num">Speed</th><th class="num">Target</th><th>Status</th></tr></thead>
      <tbody>${c.fans.map((f) => `<tr><td>${escapeHtml(f.label)}</td><td class="num">${f.speed}%</td>
        <td class="num">${f.configured ?? "—"}%</td><td class="${f.status === "ok" ? "" : "bad"}">${escapeHtml(f.status)}</td></tr>`).join("")}</tbody>
    </table>
    <h3>Temperatures</h3>
    <table class="mini">
      <thead><tr><th>Sensor</th><th class="num">Now</th><th class="num">Max seen</th><th class="num">Overheat</th></tr></thead>
      <tbody>${p.temps.map((t) => `<tr><td>${escapeHtml(t.description)}</td>
        <td class="num ${tempClass(t)}">${t.current.toFixed(1)}°C</td><td class="num">${t.max?.toFixed(1) ?? "—"}°C</td>
        <td class="num">${t.overheat}°C</td></tr>`).join("")}</tbody>
    </table>
    <h3>Fan control</h3>
    ${errorBox(p.error)}
    <form id="fan-form" class="edit">
      <label class="check"><input type="radio" name="fanmode" value="auto"${manual ? "" : " checked"}> Automatic (the switch adjusts speed to temperature)</label>
      <div class="row2">
        <label class="check"><input type="radio" name="fanmode" value="fixed"${manual ? " checked" : ""}> Fixed speed</label>
        <label><input name="speed" type="number" min="${FAN_MIN}" max="${FAN_MAX}" value="${c.override ?? 60}"></label>
      </div>
      <div class="form-errors login-error" hidden></div>
      <button type="submit" class="primary" disabled>No changes</button>
    </form>`;
  p.error = null;
  p.message = null;
  const f = $("fan-form");
  const onInput = () => onFanInput(p);
  f.addEventListener("input", onInput);
  f.addEventListener("change", onInput);
  f.addEventListener("submit", (ev) => { ev.preventDefault(); stageChanges(p); });
  onInput();
}

function onFanInput(p) {
  const f = $("fan-form");
  const fixed = f.fanmode.value === "fixed";
  const speed = Number(f.speed.value);
  f.speed.disabled = !fixed;
  p.want = { fixed, speed };
  const errs = fixed && !(Number.isInteger(speed) && speed >= FAN_MIN && speed <= FAN_MAX)
    ? [`Fixed speed must be between ${FAN_MIN} and ${FAN_MAX}%.`] : [];
  const c = p.cooling;
  const isManual = c.mode === "manual";
  p.cmds = errs.length ? []
    : fixed ? (isManual && c.override === speed ? [] : [`environment fan-speed override ${speed}`])
    : isManual ? ["no environment fan-speed"] : [];
  const box = f.querySelector(".form-errors");
  box.hidden = !errs.length;
  box.innerHTML = errs.map(escapeHtml).join("<br>");
  const btn = f.querySelector("button[type=submit]");
  btn.disabled = !p.cmds.length;
  btn.textContent = errs.length ? "Fix the errors above" : p.cmds.length ? "Review change" : "No changes";
}
