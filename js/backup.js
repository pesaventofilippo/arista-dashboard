"use strict";

/**
 * Config tab: download running/startup config, keep snapshots in this browser,
 * and compare any two sources (running, startup, a snapshot, an uploaded file).
 */

const SNAP_KEY = "arista-dashboard.snapshots";
const SNAP_MAX = 30;
// Lines that differ between otherwise identical configs: the command echo and save time.
const META_LINE = /^! (Command:|Startup-config last modified|Time:)/;

state.uploaded = null; // { name, text }

// ---------- sources ----------

async function fetchConfig(which) {
  const [, r] = await state.client.runCmds(["enable", `show ${which}-config`], "text");
  return r.output || "";
}

function loadSnapshots() {
  try { return JSON.parse(localStorage.getItem(SNAP_KEY)) || []; } catch { return []; }
}

function saveSnapshots(list) {
  localStorage.setItem(SNAP_KEY, JSON.stringify(list.slice(0, SNAP_MAX)));
}

/** Text of a source id: "running" | "startup" | "upload" | "snap:<at>". */
async function sourceText(id) {
  if (id === "running" || id === "startup") return fetchConfig(id);
  if (id === "upload") return state.uploaded?.text ?? "";
  const snap = loadSnapshots().find((s) => `snap:${s.at}` === id);
  return snap?.text ?? "";
}

function sourceLabel(id) {
  if (id === "running") return "running-config";
  if (id === "startup") return "startup-config";
  if (id === "upload") return state.uploaded ? `file ${state.uploaded.name}` : "uploaded file";
  const snap = loadSnapshots().find((s) => `snap:${s.at}` === id);
  return snap ? `snapshot "${snap.name}"` : id;
}

function download(name, text) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type: "text/plain" }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

const stamp = () => new Date().toISOString().slice(0, 16).replace("T", "_").replace(":", "");
const host = () => state.snap?.system?.hostname || "switch";

// ---------- diff (line LCS, unified output) ----------

/** Unified diff of two texts, 3 lines of context; "" when equal. Good for configs of a few thousand lines. */
function unifiedDiff(aText, bText, aName, bName) {
  const clean = (t) => t.replace(/\r/g, "").split("\n").filter((l) => !META_LINE.test(l));
  const a = clean(aText), b = clean(bText);
  // Trim common prefix/suffix so the DP table only covers the changed middle.
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const A = a.slice(pre, a.length - suf), B = b.slice(pre, b.length - suf);
  if (!A.length && !B.length) return "";

  const n = A.length, m = B.length, w = m + 1;
  const L = new Uint32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      L[i * w + j] = A[i] === B[j] ? L[(i + 1) * w + j + 1] + 1 : Math.max(L[(i + 1) * w + j], L[i * w + j + 1]);
    }
  }
  const ops = []; // [type, text, aLine, bLine] with type " " | "-" | "+"
  for (let k = 0; k < pre; k++) ops.push([" ", a[k], k, k]);
  let i = 0, j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && A[i] === B[j]) { ops.push([" ", A[i], pre + i, pre + j]); i++; j++; }
    else if (i < n && (j === m || L[(i + 1) * w + j] >= L[i * w + j + 1])) { ops.push(["-", A[i], pre + i, pre + j]); i++; }
    else { ops.push(["+", B[j], pre + i, pre + j]); j++; }
  }
  for (let k = 0; k < suf; k++) ops.push([" ", a[a.length - suf + k], a.length - suf + k, b.length - suf + k]);

  // Group changes into hunks with 3 lines of context.
  const out = [`--- ${aName}`, `+++ ${bName}`];
  const changed = ops.map((o, k) => (o[0] !== " " ? k : -1)).filter((k) => k >= 0);
  let k = 0;
  while (k < changed.length) {
    let start = Math.max(0, changed[k] - 3), end = Math.min(ops.length, changed[k] + 4);
    while (k + 1 < changed.length && changed[k + 1] - 3 <= end) { k++; end = Math.min(ops.length, changed[k] + 4); }
    const h = ops.slice(start, end);
    const aCount = h.filter((o) => o[0] !== "+").length, bCount = h.filter((o) => o[0] !== "-").length;
    out.push(`@@ -${h[0][2] + 1},${aCount} +${h[0][3] + 1},${bCount} @@`);
    for (const o of h) out.push(o[0] + o[1]);
    k++;
  }
  return out.join("\n");
}

// ---------- rendering ----------

function sourceOptions(selected) {
  const snaps = loadSnapshots();
  const opts = [["running", "running-config (live)"], ["startup", "startup-config (saved)"],
    ...snaps.map((s) => [`snap:${s.at}`, `snapshot: ${s.name}`]),
    ...(state.uploaded ? [["upload", `file: ${state.uploaded.name}`]] : [])];
  return opts.map(([v, t]) => `<option value="${escapeHtml(v)}"${v === selected ? " selected" : ""}>${escapeHtml(t)}</option>`).join("");
}

function renderConfigView() {
  const a = $("cmp-a").value || "startup", b = $("cmp-b").value || "running";
  $("cmp-a").innerHTML = sourceOptions(a);
  $("cmp-b").innerHTML = sourceOptions(b);
  const snaps = loadSnapshots();
  $("snap-list").innerHTML = snaps.length ? snaps.map((s) => `
    <li><span><strong>${escapeHtml(s.name)}</strong> <span class="meta">${new Date(s.at).toLocaleString()} · ${escapeHtml(s.host || "")}
      · ${s.text.split("\n").length} lines</span></span>
      <button class="link" data-act="dl" data-at="${s.at}">Download</button>
      <button class="link" data-act="cmp" data-at="${s.at}">Compare with running</button>
      <button class="link danger" data-act="del" data-at="${s.at}">Delete</button></li>`).join("")
    : `<li class="meta">No snapshots yet. A snapshot keeps a copy of the running-config in this browser, to compare against later.</li>`;
}

async function runCompare() {
  const a = $("cmp-a").value, b = $("cmp-b").value;
  $("cmp-result").innerHTML = `<p class="meta">Comparing…</p>`;
  try {
    const [ta, tb] = await Promise.all([sourceText(a), sourceText(b)]);
    const diff = unifiedDiff(ta, tb, sourceLabel(a), sourceLabel(b));
    const adds = diff.split("\n").filter((l) => l.startsWith("+") && !l.startsWith("+++")).length;
    const dels = diff.split("\n").filter((l) => l.startsWith("-") && !l.startsWith("---")).length;
    $("cmp-result").innerHTML = diff
      ? `<p class="meta">${escapeHtml(sourceLabel(a))} → ${escapeHtml(sourceLabel(b))}: <span class="add">+${adds}</span> / <span class="del">−${dels}</span> lines</p>${renderDiff(diff)}`
      : `<div class="okbox">${escapeHtml(sourceLabel(a))} and ${escapeHtml(sourceLabel(b))} are identical (ignoring the header comments).</div>`;
  } catch (e) {
    $("cmp-result").innerHTML = errorBox(e);
  }
}

// ---------- actions ----------

$("dl-running").addEventListener("click", async () => {
  try { download(`${host()}_running-config_${stamp()}.txt`, await fetchConfig("running")); }
  catch (e) { $("cmp-result").innerHTML = errorBox(e); }
});
$("dl-startup").addEventListener("click", async () => {
  try { download(`${host()}_startup-config_${stamp()}.txt`, await fetchConfig("startup")); }
  catch (e) { $("cmp-result").innerHTML = errorBox(e); }
});
$("snap-save").addEventListener("click", async () => {
  const name = $("snap-name").value.trim() || new Date().toLocaleString();
  try {
    const text = await fetchConfig("running");
    const list = loadSnapshots();
    list.unshift({ at: Date.now(), name, host: host(), text });
    saveSnapshots(list);
    $("snap-name").value = "";
    renderConfigView();
  } catch (e) { $("cmp-result").innerHTML = errorBox(e); }
});
$("snap-list").addEventListener("click", (ev) => {
  const b = ev.target.closest("button[data-act]");
  if (!b) return;
  const list = loadSnapshots();
  const snap = list.find((s) => String(s.at) === b.dataset.at);
  if (!snap) return;
  if (b.dataset.act === "dl") download(`${snap.host || host()}_snapshot_${snap.name.replace(/[^\w.-]+/g, "-")}.txt`, snap.text);
  if (b.dataset.act === "del") { saveSnapshots(list.filter((s) => s !== snap)); renderConfigView(); }
  if (b.dataset.act === "cmp") {
    renderConfigView();
    $("cmp-a").value = `snap:${snap.at}`;
    $("cmp-b").value = "running";
    runCompare();
  }
});
$("cmp-upload").addEventListener("change", async (ev) => {
  const file = ev.target.files[0];
  if (!file) return;
  state.uploaded = { name: file.name, text: await file.text() };
  renderConfigView();
  $("cmp-a").value = "upload";
  ev.target.value = "";
});
$("cmp-run").addEventListener("click", runCompare);
