// GTS post approvals: review, edit, approve or reject drafts kept in a private GitHub repo.
// This page never sees the Meta Page token. Posting is done by the repo's GitHub Actions job.

const STORE_KEY = "gtsPublisher.settings";
const DEFAULTS = { owner: "Biswajit6M", repo: "gts-publisher", token: "" };
const CAPTION_MAX = 2200;
const HASHTAG_MAX = 30;

const $ = (id) => document.getElementById(id);
let settings = { ...DEFAULTS, ...JSON.parse(localStorage.getItem(STORE_KEY) || "{}") };
let config = null;
let drafts = [];
let defaultBranch = "main";
let tab = "review";
const imageCache = new Map();

// ---------- small helpers ----------
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === "class") el.className = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "text") el.textContent = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat()) if (c != null && c !== false) el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return el;
}

function say(msg, isError = false) {
  const s = $("status");
  s.textContent = msg || "";
  s.className = isError ? "error" : "";
}

function b64encodeBytes(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
const b64encodeText = (s) => b64encodeBytes(new TextEncoder().encode(s));
const b64decodeText = (b) => new TextDecoder().decode(Uint8Array.from(atob(b.replace(/\s/g, "")), (c) => c.charCodeAt(0)));

const tz = () => config?.timezone || "America/Toronto";
function fmt(iso) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz(), weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(new Date(iso));
}

// Wall-clock time in the config's time zone -> real instant (handles daylight saving).
function tzOffsetMs(date, timeZone) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(date).map((x) => [x.type, x.value]));
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - Math.floor(date.getTime() / 1000) * 1000;
}
function zonedToUtc(y, m, d, hh, mm, timeZone) {
  const guess = Date.UTC(y, m - 1, d, hh, mm);
  const off = tzOffsetMs(new Date(guess), timeZone);
  let t = guess - off;
  const off2 = tzOffsetMs(new Date(t), timeZone);
  if (off2 !== off) t = guess - off2;
  return new Date(t);
}
function todayParts(timeZone, plusDays = 0) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date(Date.now() + plusDays * 86400000)).map((x) => [x.type, x.value]));
  return [+p.year, +p.month, +p.day];
}

// The next posting slots from config.json, skipping ones already taken by an approved draft.
function nextSlots(count = 8, exceptId = null) {
  const taken = new Set(drafts.filter((d) => ["approved", "posting"].includes(d.status) && d.id !== exceptId && d.scheduledFor).map((d) => Date.parse(d.scheduledFor)));
  const slots = (config?.slots || ["09:15", "18:15"]).map((s) => s.split(":").map(Number)).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out = [];
  const minLead = Date.now() + 10 * 60000; // at least 10 minutes from now
  for (let day = 0; day < 14 && out.length < count; day++) {
    const [y, m, d] = todayParts(tz(), day);
    for (const [hh, mm] of slots) {
      const t = zonedToUtc(y, m, d, hh, mm, tz());
      if (t.getTime() > minLead && !taken.has(t.getTime())) out.push(t.toISOString());
      if (out.length >= count) break;
    }
  }
  return out;
}

// ---------- GitHub API ----------
async function gh(path, opts = {}) {
  const res = await fetch(`https://api.github.com/repos/${encodeURIComponent(settings.owner)}/${encodeURIComponent(settings.repo)}${path}`, {
    ...opts,
    headers: {
      Authorization: `Bearer ${settings.token}`,
      Accept: opts.accept || "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      ...(opts.body ? { "Content-Type": "application/json" } : {}),
    },
    cache: "no-store",
  });
  if (res.status === 401) throw new Error("GitHub didn't accept the token. Check it in Settings.");
  if (res.status === 404) throw Object.assign(new Error("Not found. Check the repo name and that the token can reach it."), { status: 404 });
  if (res.status === 409 || res.status === 422) throw Object.assign(new Error("This draft changed somewhere else. I reloaded it, so please try again."), { status: res.status });
  if (!res.ok) throw new Error(`GitHub error ${res.status}`);
  if (opts.accept === "application/vnd.github.raw") return res.blob();
  return res.status === 204 ? null : res.json();
}

async function getJsonFile(path) {
  const f = await gh(`/contents/${path}`);
  return { data: JSON.parse(b64decodeText(f.content)), sha: f.sha };
}

async function loadAll() {
  say("Loading drafts...");
  const repo = await gh("");
  defaultBranch = repo.default_branch || "main";
  config = (await getJsonFile("config.json")).data;
  let files = [];
  try { files = await gh("/contents/drafts"); } catch (e) { if (e.status !== 404) throw e; }
  const jsonFiles = files.filter((f) => f.type === "file" && f.name.endsWith(".json"));
  drafts = await Promise.all(jsonFiles.map(async (f) => {
    const { data, sha } = await getJsonFile(`drafts/${f.name}`);
    return { ...data, _file: f.name, _sha: sha };
  }));
  drafts.sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""));
  say(config.posting?.enabled ? "" : "Posting is switched off in config.json, so approved drafts won't post yet.");
  render();
}

async function saveDraft(d, message) {
  const data = Object.fromEntries(Object.entries(d).filter(([k]) => !k.startsWith("_")));
  data.updatedAt = new Date().toISOString();
  const file = d._file || `${data.id}.json`;
  const _sha = d._sha;
  try {
    const res = await gh(`/contents/drafts/${file}`, {
      method: "PUT",
      body: JSON.stringify({ message, content: b64encodeText(JSON.stringify(data, null, 2) + "\n"), sha: _sha, branch: defaultBranch }),
    });
    Object.assign(d, data, { _file: file, _sha: res.content.sha });
  } catch (e) {
    if (e.status === 409 || e.status === 422) await loadAll();
    throw e;
  }
}

// ---------- pictures ----------
// Instagram takes JPEG between 4:5 (tall) and 1.91:1 (wide). Crops to fit, resizes to 1080 wide, saves as JPEG.
async function toInstagramJpeg(file) {
  const bmp = await createImageBitmap(file);
  let sx = 0, sy = 0, sw = bmp.width, sh = bmp.height;
  const r = sw / sh;
  if (r < 0.8) { sh = Math.round(sw / 0.8); sy = Math.round((bmp.height - sh) / 2); }
  if (r > 1.91) { sw = Math.round(sh * 1.91); sx = Math.round((bmp.width - sw) / 2); }
  const scale = Math.min(1, 1080 / sw);
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(sw * scale);
  canvas.height = Math.round(sh * scale);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#000";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(bmp, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
  for (const q of [0.9, 0.8, 0.7, 0.6]) {
    const blob = await new Promise((res) => canvas.toBlob(res, "image/jpeg", q));
    if (blob.size < 1_400_000 || q === 0.6) return blob;
  }
}

async function uploadPicture(d, file) {
  if (!/^image\//.test(file.type)) throw new Error("Please pick a picture file.");
  say("Preparing the picture...");
  const blob = await toInstagramJpeg(file);
  const path = `media/${d.id}.jpg`;
  let sha;
  try { sha = (await gh(`/contents/${path}`)).sha; } catch (e) { if (e.status !== 404) throw e; }
  say("Uploading the picture...");
  const bytes = new Uint8Array(await blob.arrayBuffer());
  await gh(`/contents/${path}`, { method: "PUT", body: JSON.stringify({ message: `Picture for ${d.id}`, content: b64encodeBytes(bytes), sha, branch: defaultBranch }) });
  imageCache.set(path, URL.createObjectURL(blob));
  d.image = { path };
  await saveDraft(d, `Add picture to ${d.id}`);
}

async function pictureSrc(img) {
  if (!img) return null;
  if (img.url) return img.url;
  if (imageCache.has(img.path)) return imageCache.get(img.path);
  const blob = await gh(`/contents/${img.path}`, { accept: "application/vnd.github.raw" });
  const url = URL.createObjectURL(blob);
  imageCache.set(img.path, url);
  return url;
}

// ---------- checks before approving ----------
function problems(d) {
  const p = [];
  const cap = (d.caption || "").trim();
  if (!cap) p.push("The caption is empty.");
  if (cap.length > CAPTION_MAX) p.push(`The caption is ${cap.length} characters; Instagram allows ${CAPTION_MAX}.`);
  const tags = (cap.match(/#[\p{L}\p{N}_]+/gu) || []).length;
  if (tags > HASHTAG_MAX) p.push(`The caption has ${tags} hashtags; Instagram allows ${HASHTAG_MAX}.`);
  if (!d.image) p.push("Add a picture first.");
  if (!d.targets?.length) p.push("Pick Facebook, Instagram or both.");
  return p;
}

// ---------- rendering ----------
const GROUPS = {
  review: ["pending", "missed", "failed"],
  scheduled: ["approved", "posting"],
  done: ["posted", "partial", "rejected"],
};
const LABEL = { pending: "To review", missed: "Missed its time", failed: "Didn't post", approved: "Scheduled", posting: "Posting now", posted: "Posted", partial: "Partly posted", rejected: "Rejected" };

function render() {
  for (const [k, statuses] of Object.entries(GROUPS)) {
    const n = drafts.filter((d) => statuses.includes(d.status)).length;
    $(`count-${k}`).textContent = n ? `(${n})` : "";
  }
  document.querySelectorAll(".tab").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
  const list = $("list");
  list.replaceChildren();
  let items = drafts.filter((d) => GROUPS[tab].includes(d.status));
  if (tab === "scheduled") items.sort((a, b) => (a.scheduledFor || "").localeCompare(b.scheduledFor || ""));
  if (!items.length) list.append($("tpl-empty").content.cloneNode(true));
  for (const d of items) list.append(card(d));
}

function card(d) {
  const pic = h("div", { class: "pic" }, d.image ? "Loading picture..." : "No picture yet");
  if (d.image) pictureSrc(d.image).then((src) => pic.replaceChildren(h("img", { src, alt: d.title || "Draft picture" }))).catch(() => pic.replaceChildren("Couldn't load the picture"));

  const editable = ["pending", "missed", "failed"].includes(d.status);
  const right = h("div", {},
    h("p", { class: "title", text: d.title || d.id }),
    h("span", { class: `badge ${d.status}`, text: LABEL[d.status] || d.status }),
    d.scheduledFor && ["approved", "posting", "missed"].includes(d.status) ? h("span", { class: "muted", text: fmt(d.scheduledFor) }) : null,
    d.postedAt ? h("span", { class: "muted", text: `Posted ${fmt(d.postedAt)}` }) : null,
    d.error ? h("div", { class: `note ${d.status === "failed" ? "bad" : ""}`, text: d.error }) : null,
    d.status === "posting" ? h("div", { class: "note", text: "The scheduler is posting this now. If it still says this after half an hour, check the Page and Instagram before doing anything." }) : null,
  );

  if (editable) right.append(editor(d));
  else right.append(h("div", { class: "caption-view", text: d.caption }), h("p", { class: "muted", text: `Goes to: ${(d.targets || []).join(" and ")}` }));
  if (d.notes) right.append(h("details", {}, h("summary", { text: "Notes (picture idea and sources, not posted)" }), h("div", { class: "notes-text", text: d.notes })));
  right.append(links(d), actions(d));

  return h("article", { class: "card" }, h("div", { class: "card-grid" }, h("div", {}, pic, editable ? pictureControls(d) : null), right));
}

function pictureControls(d) {
  const file = h("input", { type: "file", accept: "image/*" });
  file.addEventListener("change", () => run(async () => { if (file.files[0]) { await uploadPicture(d, file.files[0]); say("Picture saved."); render(); } }));
  const url = h("input", { type: "url", placeholder: "or paste a public https link to a JPEG", value: d.image?.url || "" });
  const useUrl = h("button", { class: "ghost", text: "Use link", onclick: () => run(async () => {
    const v = url.value.trim();
    if (!/^https:\/\/\S+$/.test(v)) throw new Error("The link must start with https://");
    d.image = { url: v };
    await saveDraft(d, `Picture link for ${d.id}`);
    say("Picture link saved. Instagram needs it to be a JPEG.");
    render();
  }) });
  return h("div", {}, h("label", {}, d.image ? "Change picture" : "Add a picture", file), url, h("div", { class: "row" }, useUrl));
}

function editor(d) {
  const ta = h("textarea", {}, d.caption || "");
  const counter = h("div", { class: "counter" });
  const count = () => {
    const n = ta.value.length;
    const tags = (ta.value.match(/#[\p{L}\p{N}_]+/gu) || []).length;
    counter.textContent = `${n} / ${CAPTION_MAX} characters, ${tags} / ${HASHTAG_MAX} hashtags`;
    counter.classList.toggle("over", n > CAPTION_MAX || tags > HASHTAG_MAX);
    d._caption = ta.value;
  };
  ta.addEventListener("input", count);
  count();
  const targets = config?.defaultTargets || ["facebook", "instagram"];
  const boxes = ["facebook", "instagram"].map((t) => {
    const cb = h("input", { type: "checkbox", checked: (d.targets || targets).includes(t) });
    cb.addEventListener("change", () => { d._targets = [...d._targetsSet()]; });
    return { t, cb };
  });
  d._targetsSet = () => new Set(boxes.filter((b) => b.cb.checked).map((b) => b.t));
  d._targets = [...d._targetsSet()];
  return h("div", {},
    h("label", {}, "Caption", ta), counter,
    h("div", { class: "checks" }, boxes.map(({ t, cb }) => h("label", {}, cb, t === "facebook" ? "Facebook" : "Instagram"))),
  );
}

function timePicker(d) {
  const sel = h("select", {}, nextSlots(8, d.id).map((iso, i) => h("option", { value: iso, selected: i === 0 }, fmt(iso))), h("option", { value: "custom" }, "Another time..."));
  const custom = h("input", { type: "datetime-local", hidden: true });
  sel.addEventListener("change", () => { custom.hidden = sel.value !== "custom"; });
  const value = () => {
    if (sel.value !== "custom") return sel.value;
    const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(custom.value);
    if (!m) throw new Error("Pick a date and time.");
    const t = zonedToUtc(+m[1], +m[2], +m[3], +m[4], +m[5], tz());
    if (t.getTime() < Date.now() + 5 * 60000) throw new Error("Pick a time at least 5 minutes from now.");
    return t.toISOString();
  };
  return { el: h("label", {}, `Post at (${tz()} time)`, sel, custom), value };
}

function applyEdits(d) {
  if (d._caption != null) d.caption = d._caption;
  if (d._targets) d.targets = d._targets;
}

function actions(d) {
  const row = h("div", { class: "row" });
  if (["pending", "missed", "failed"].includes(d.status)) {
    const picker = timePicker(d);
    row.append(
      picker.el,
      h("button", { class: "ok", text: "Approve", onclick: () => run(async () => {
        applyEdits(d);
        const p = problems(d);
        if (p.length) throw new Error(p.join(" "));
        const when = picker.value();
        d.status = "approved"; d.scheduledFor = when; d.approvedAt = new Date().toISOString(); d.error = null;
        await saveDraft(d, `Approve ${d.id} for ${when}`);
        say(`Approved. It posts ${fmt(when)}`);
        render();
      }) }),
      h("button", { class: "ghost", text: "Save edits", onclick: () => run(async () => { applyEdits(d); await saveDraft(d, `Edit ${d.id}`); say("Saved."); render(); }) }),
      h("button", { class: "danger ghost", text: "Reject", onclick: () => run(async () => {
        if (!confirm("Reject this draft? You can bring it back from the Posted and rejected tab.")) return;
        d.status = "rejected"; d.scheduledFor = null;
        await saveDraft(d, `Reject ${d.id}`);
        say("Rejected.");
        render();
      }) }),
    );
  } else if (d.status === "approved") {
    const picker = timePicker(d);
    row.append(
      picker.el,
      h("button", { class: "ghost", text: "Change time", onclick: () => run(async () => {
        d.scheduledFor = picker.value();
        await saveDraft(d, `Reschedule ${d.id}`);
        say(`Moved to ${fmt(d.scheduledFor)}`);
        render();
      }) }),
      h("button", { class: "ghost", text: "Back to review", onclick: () => run(async () => {
        d.status = "pending"; d.scheduledFor = null;
        await saveDraft(d, `Unapprove ${d.id}`);
        say("Moved back to review. It won't post.");
        render();
      }) }),
    );
  } else if (d.status === "rejected") {
    row.append(h("button", { class: "ghost", text: "Restore to review", onclick: () => run(async () => {
      d.status = "pending"; d.error = null;
      await saveDraft(d, `Restore ${d.id}`);
      say("Back in To review.");
      render();
    }) }));
  }
  return row;
}

function links(d) {
  const r = d.result || {};
  const out = h("div", { class: "row" });
  if (r.facebook?.postId) out.append(h("a", { href: `https://www.facebook.com/${encodeURIComponent(r.facebook.postId)}`, target: "_blank", rel: "noopener", text: "Open on Facebook" }));
  if (r.instagram?.permalink && /^https:\/\/(www\.)?instagram\.com\//.test(r.instagram.permalink)) out.append(h("a", { href: r.instagram.permalink, target: "_blank", rel: "noopener", text: "Open on Instagram" }));
  return out;
}

// ---------- top buttons ----------
async function newDraft() {
  const day = new Date().toISOString().slice(0, 10);
  let id = `${day}-manual-${Math.random().toString(36).slice(2, 7)}`;
  const d = { id, source: { type: "manual" }, title: "New draft", caption: "", notes: "", image: null, targets: config?.defaultTargets || ["facebook", "instagram"], status: "pending", scheduledFor: null, createdAt: new Date().toISOString(), result: {}, error: null };
  await saveDraft(d, `New draft ${id}`);
  drafts.unshift(d);
  tab = "review";
  render();
  say("New draft added at the top.");
}

async function importNow() {
  await gh(`/actions/workflows/publisher.yml/dispatches`, { method: "POST", body: JSON.stringify({ ref: defaultBranch, inputs: { mode: "import" } }) });
  say("Import started. New drafts show up here in about a minute; press Refresh.");
}

let busy = false;
async function run(fn) {
  if (busy) return;
  busy = true;
  document.body.style.cursor = "progress";
  try { await fn(); } catch (e) { say(e.message || String(e), true); } finally { busy = false; document.body.style.cursor = ""; }
}

function showSettings(show) {
  $("settings").hidden = !show;
  $("set-owner").value = settings.owner;
  $("set-repo").value = settings.repo;
  $("set-token").value = "";
  $("set-token").placeholder = settings.token ? "Saved on this browser (leave empty to keep it)" : "github_pat_...";
}

function connected(on) {
  for (const id of ["tabs", "btn-import", "btn-new", "btn-refresh"]) $(id).hidden = !on;
}

$("btn-settings").addEventListener("click", () => showSettings($("settings").hidden));
$("btn-save-settings").addEventListener("click", () => run(async () => {
  settings.owner = $("set-owner").value.trim() || DEFAULTS.owner;
  settings.repo = $("set-repo").value.trim() || DEFAULTS.repo;
  const t = $("set-token").value.trim();
  if (t) settings.token = t;
  if (!settings.token) throw new Error("Paste a GitHub token first.");
  localStorage.setItem(STORE_KEY, JSON.stringify(settings));
  await loadAll();
  connected(true);
  showSettings(false);
}));
$("btn-forget").addEventListener("click", () => {
  settings.token = "";
  localStorage.setItem(STORE_KEY, JSON.stringify(settings));
  drafts = [];
  connected(false);
  $("list").replaceChildren();
  showSettings(true);
  say("Token removed from this browser.");
});
$("btn-refresh").addEventListener("click", () => run(loadAll));
$("btn-new").addEventListener("click", () => run(newDraft));
$("btn-import").addEventListener("click", () => run(importNow));
document.querySelectorAll(".tab").forEach((b) => b.addEventListener("click", () => { tab = b.dataset.tab; render(); }));

if (settings.token) run(async () => { await loadAll(); connected(true); });
else showSettings(true);
