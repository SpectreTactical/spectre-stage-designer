#!/usr/bin/env node
/* Automated checks for stage-definition export, QR/link thumb fallback, and existing exports. */
"use strict";

const { spawn } = require("child_process");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const HTML = path.join(ROOT, "index.html");
const PORT = 8766;

function fail(msg) {
  console.error("FAIL: " + msg);
  process.exitCode = 1;
}
function assert(cond, msg) {
  if (!cond) fail(msg);
  else console.log("ok  " + msg);
}
function eq(a, b, msg) {
  const left = JSON.stringify(a), right = JSON.stringify(b);
  assert(left === right, msg + " (got " + left + ", expected " + right + ")");
}

function chromePath() {
  const candidates = [
    process.env.CHROME_PATH,
    "google-chrome",
    "google-chrome-stable",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "chromium",
    "chromium-browser"
  ].filter(Boolean);
  for (const c of candidates) {
    try {
      require("child_process").execFileSync(c, ["--version"], { stdio: "ignore" });
      return c;
    } catch (e) {}
  }
  throw new Error("Chrome/Chromium is required to run the stage designer tests.");
}

function getJSON(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let d = "";
      res.on("data", (c) => (d += c));
      res.on("end", () => {
        try { resolve(JSON.parse(d)); } catch (e) { reject(e); }
      });
    }).on("error", reject);
  });
}

function wait(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function waitFor(fn, label, tries) {
  tries = tries || 50;
  let last;
  for (let i = 0; i < tries; i++) {
    try { const v = await fn(); if (v) return v; } catch (e) { last = e; }
    await wait(100);
  }
  throw new Error("Timed out waiting for " + label + (last ? ": " + last.message : ""));
}

function readDebugPort(userData) {
  const file = path.join(userData, "DevToolsActivePort");
  if (!fs.existsSync(file)) return null;
  const port = parseInt(String(fs.readFileSync(file, "utf8")).split(/\r?\n/)[0], 10);
  return port > 0 ? port : null;
}

class CDP {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.id = 0;
    this.pending = new Map();
  }
  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    this.ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(typeof ev.data === "string" ? ev.data : ev.data.toString());
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else resolve(msg.result);
      }
    });
    await new Promise((resolve, reject) => {
      this.ws.addEventListener("open", resolve);
      this.ws.addEventListener("error", reject);
    });
  }
  send(method, params) {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params: params || {} }));
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
  }
  async eval(expression) {
    const r = await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true
    });
    if (r.exceptionDetails) {
      const t = r.exceptionDetails.exception && r.exceptionDetails.exception.description;
      throw new Error(t || r.exceptionDetails.text || "evaluate failed");
    }
    return r.result.value;
  }
  close() { try { this.ws.close(); } catch (e) {} }
}

async function main() {
  if (!fs.existsSync(HTML)) throw new Error("index.html is missing");

  const server = http.createServer((req, res) => {
    const file = req.url === "/" || req.url.startsWith("/index.html") ? HTML : path.join(ROOT, req.url.split("?")[0]);
    fs.readFile(file, (err, data) => {
      if (err) { res.writeHead(404); res.end("not found"); return; }
      const type = file.endsWith(".html") ? "text/html; charset=utf-8" : "application/octet-stream";
      res.writeHead(200, { "Content-Type": type });
      res.end(data);
    });
  });
  await new Promise((r) => server.listen(PORT, "127.0.0.1", r));

  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "ssd-stagedef-"));
  let chromeErr = "";
  let chromeExit = null;
  const chrome = spawn(chromePath(), [
    "--headless=new",
    "--disable-gpu",
    "--no-sandbox",
    "--disable-dev-shm-usage",
    "--remote-debugging-address=127.0.0.1",
    "--remote-debugging-port=0",
    "--user-data-dir=" + userData,
    "about:blank"
  ], { stdio: ["ignore", "ignore", "pipe"] });
  chrome.stderr.on("data", (chunk) => { chromeErr += chunk.toString(); });
  chrome.on("exit", (code, signal) => { chromeExit = code == null ? signal : code; });

  let cdp;
  try {
    const debugPort = await waitFor(() => {
      if (chromeExit != null) throw new Error("Chrome exited before the debugger started (" + chromeExit + "): " + chromeErr.trim());
      return readDebugPort(userData);
    }, "Chrome debug port", 300);
    await waitFor(() => getJSON("http://127.0.0.1:" + debugPort + "/json/version"), "Chrome debugger", 300);
    const page = await waitFor(async () => {
      const tabs = await getJSON("http://127.0.0.1:" + debugPort + "/json/list");
      return tabs.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
    }, "Chrome page", 100);
    cdp = new CDP(page.webSocketDebuggerUrl);
    await cdp.connect();
    await cdp.send("Runtime.enable");
    await cdp.send("Page.enable");
    await cdp.send("Page.navigate", { url: "http://127.0.0.1:" + PORT + "/index.html" });
    await waitFor(() => cdp.eval("!!(window.SSD && SSD.stageDef && SSD.exportMatch && SSD.qr)"), "Stage Designer APIs");

    const result = await cdp.eval(`(async function(){
      function clone(o){ return JSON.parse(JSON.stringify(o)); }
      var ex = SSD.exampleMatch();
      SSD.commit(function(){ SSD.state.match = ex.match; SSD.state.stages = ex.stages; SSD.state.settings = ex.settings; SSD.state.cur = ex.cur; });
      SSD.render();

      var stages = SSD.state.stages;
      var defs = stages.map(function(st){ return SSD.stageDef.build(st, { thumb: true }); });
      var noThumb = SSD.stageDef.build(stages[0], { thumb: false });

      var matchOut = SSD.exportMatch();
      var stageOut = SSD.exportStage();
      var qrMatch = await SSD.qr.codes();

      var qr0 = await SSD.stageDef.qr(stages[0]);
      var qrForcedDrop = await SSD.stageDef.qr(stages[2], { maxCodes: 1 });
      var link0 = await SSD.stageDef.link(stages[0], { base: "https://example.test/designer.html" });
      var linkForcedDrop = await SSD.stageDef.link(stages[2], { base: "https://example.test/designer.html", maxChars: 80, hardChars: 100000 });
      var linkTooLarge = await SSD.stageDef.link(stages[2], { base: "https://example.test/designer.html", maxChars: 40, hardChars: 50 });

      var unpackedQR = await SSD.stageDef.unpack(qr0.codes.map(function(c){ return c.split("|").slice(4).join("|"); }).join(""));
      var unpackedLink = await SSD.stageDef.unpack(link0.payload);

      var roundtrip = SSD.readStagesFile(JSON.stringify(defs[1]));
      var oldStage = SSD.readStagesFile(JSON.stringify(stageOut));
      var oldMatch = SSD.readStagesFile(JSON.stringify(matchOut));

      /* privacy probe: match-level personal fields must not leak into the definition */
      SSD.state.match.designer = "Test Designer";
      SSD.state.match.name = "Secret Match Name";
      SSD.state.match.venue = "Secret Venue";
      var privacyDef = SSD.stageDef.build(SSD.cur(), { thumb: true });

      /* noshoot counting: stand-alone + stapled overlay */
      var probe = SSD.normalizeStage(clone(stages[0]));
      probe.items.push({ id: "ns1", type: "noshoot", x: 1, y: 1, rot: 0, label: "NS1", nsKind: "noshoot", shape: "ipsc" });
      probe.items[0].staple = { on: true, kind: "hostage", pos: "left" };
      var probeCounts = SSD.stageDef.counts(probe);

      return {
        defs: defs,
        noThumb: noThumb,
        matchOut: matchOut,
        stageOut: stageOut,
        qrMatch: qrMatch,
        qr0: { codes: qr0.codes, thumb: qr0.thumb, droppedThumb: qr0.droppedThumb, kind: qr0.def.kind },
        qrForcedDrop: { n: qrForcedDrop.codes.length, thumb: qrForcedDrop.thumb, droppedThumb: qrForcedDrop.droppedThumb, hasThumb: !!qrForcedDrop.def.thumb },
        link0: { url: link0.url, hash: link0.hash, thumb: link0.thumb, droppedThumb: link0.droppedThumb, tooLarge: link0.tooLarge, length: link0.length },
        linkForcedDrop: { thumb: linkForcedDrop.thumb, droppedThumb: linkForcedDrop.droppedThumb, tooLarge: linkForcedDrop.tooLarge, hash: linkForcedDrop.hash },
        linkTooLarge: { tooLarge: linkTooLarge.tooLarge, droppedThumb: linkTooLarge.droppedThumb },
        unpackedQR: unpackedQR,
        unpackedLink: unpackedLink,
        roundtrip: { kind: roundtrip.kind, title: roundtrip.stages[0].title, n: roundtrip.stages.length },
        oldStage: { kind: oldStage.kind, title: oldStage.stages[0].title },
        oldMatch: { kind: oldMatch.kind, n: oldMatch.stages.length, name: oldMatch.name },
        privacyJSON: JSON.stringify(privacyDef),
        probeCounts: probeCounts,
        fileName: SSD.stageDef.fileName(stages[0]),
        buttons: {
          exportMatch: !!document.getElementById("btnExport"),
          exportStage: !!document.getElementById("stExport"),
          qr: !!document.getElementById("btnQR"),
          stageDef: !!document.getElementById("stDef")
        },
        stageSummaries: stages.map(function(st){
          return { title: st.title, rounds: SSD.stageTotal(st).rounds, note: SSD.stageDef.roundsNote(st), counts: SSD.stageDef.counts(st) };
        })
      };
    })()`);

    const requiredTop = ["app", "kind", "v", "rulebookEdition", "stage", "summary", "rules", "full"];
    const requiredStage = ["id", "title", "subtitle", "scoring", "ranking", "firearms", "limited", "parTime", "cover"];

    result.defs.forEach((def, i) => {
      requiredTop.forEach((k) => assert(Object.prototype.hasOwnProperty.call(def, k), "stage " + (i + 1) + " stagedef has " + k));
      eq(def.app, "spectre-stage-designer", "stage " + (i + 1) + " app id");
      eq(def.kind, "stagedef", "stage " + (i + 1) + " kind");
      eq(def.v, 1, "stage " + (i + 1) + " v");
      eq(def.rulebookEdition, "2027-3rd", "stage " + (i + 1) + " rulebookEdition");
      requiredStage.forEach((k) => assert(Object.prototype.hasOwnProperty.call(def.stage, k), "stage " + (i + 1) + " summary field " + k));
      assert(def.full && def.full.id === def.stage.id, "stage " + (i + 1) + " full object keeps the stage id");
      assert(typeof def.thumb === "string" && def.thumb.indexOf("<svg") === 0, "stage " + (i + 1) + " file export includes a compact SVG thumb");
      assert(Array.isArray(def.rules) && def.rules.length > 0, "stage " + (i + 1) + " lists applicable rules");
      assert(def.summary && def.summary.targets && typeof def.summary.rounds === "number", "stage " + (i + 1) + " has summary counts");
    });

    assert(!Object.prototype.hasOwnProperty.call(result.noThumb, "thumb"), "thumb can be omitted from a stage definition");

    eq(result.stageSummaries[0].counts, { paper: 1, steel: 0, noshoot: 0 }, "example stage 1 target counts");
    eq(result.stageSummaries[0].rounds, 15, "example stage 1 round count");
    eq(result.defs[0].summary.rounds, 15, "stagedef stage 1 rounds");
    eq(result.defs[0].summary.roundsNote, "15 rds handgun", "stagedef stage 1 roundsNote");
    eq(result.defs[0].summary.targets, { paper: 1, steel: 0, noshoot: 0 }, "stagedef stage 1 targets");

    eq(result.stageSummaries[1].counts, { paper: 4, steel: 0, noshoot: 0 }, "example stage 2 target counts");
    eq(result.defs[1].summary.rounds, 15, "stagedef stage 2 rounds");
    eq(result.defs[1].summary.roundsNote, "15 rds handgun", "stagedef stage 2 roundsNote");

    eq(result.stageSummaries[2].counts, { paper: 6, steel: 5, noshoot: 0 }, "example stage 3 target counts");
    eq(result.defs[2].summary.rounds, 31, "stagedef stage 3 rounds");
    eq(result.defs[2].summary.roundsNote, "12 rds handgun, 7 rds shotgun, 12 rds rifle", "stagedef stage 3 roundsNote");
    eq(result.probeCounts, { paper: 1, steel: 0, noshoot: 2 }, "noshoot count includes stand-alone targets and stapled overlays");

    eq(result.fileName, "spectre-stagedef-fifteen-to-the-third.json", "stage definition download name");

    assert(result.qr0.codes.length >= 1, "stage definition QR produces at least one code");
    result.qr0.codes.forEach((c, i) => assert(/^SSQ1\|[^|]+\|\d+\|\d+\|/.test(c), "stagedef QR code " + (i + 1) + " uses SSQ1"));
    eq(result.unpackedQR.kind, "stagedef", "SSQ1 stagedef QR round-trips");
    eq(result.unpackedQR.summary.rounds, 15, "QR payload keeps the round count");
    assert(result.qrForcedDrop.droppedThumb === true && result.qrForcedDrop.hasThumb === false, "QR drops thumb when the code budget is exceeded");

    assert(result.link0.hash.indexOf("#stagedef=") === 0, "copy link uses a #stagedef= hash");
    assert(result.link0.url.indexOf("https://example.test/designer.html#stagedef=") === 0, "copy link keeps the payload in the hash");
    assert(result.link0.url.indexOf("?") === -1, "copy link does not put the payload in the query string");
    eq(result.unpackedLink.kind, "stagedef", "hash payload round-trips");
    assert(result.linkForcedDrop.droppedThumb === true && result.linkForcedDrop.thumb === false, "copy link drops thumb when the URL would be too large");
    assert(result.linkTooLarge.tooLarge === true, "copy link reports when the payload is still too large after dropping thumb");

    eq(result.matchOut.app, "spectre-stage-designer", "match export app id unchanged");
    eq(result.matchOut.version, 2, "match export schema unchanged");
    assert(Array.isArray(result.matchOut.stages) && result.matchOut.stages.length === 3, "match export still contains all stages");
    assert(result.matchOut.match && result.matchOut.settings, "match export still contains match and settings");
    eq(result.stageOut.kind, "stage", "single-stage export kind unchanged");
    assert(result.stageOut.stage && result.stageOut.from, "single-stage export still has stage and from");
    assert(result.qrMatch.length >= 1 && result.qrMatch.every((c) => c.indexOf("SSQ1|") === 0), "match QR export still uses SSQ1");
    eq(result.oldStage.kind, "stage", "existing single-stage files still import");
    eq(result.oldMatch.kind, "match", "existing match files still import");
    eq(result.oldMatch.n, 3, "existing match import still returns every stage");
    eq(result.roundtrip.kind, "stagedef", "stage definition files can be read back");
    eq(result.roundtrip.title, "Mozambican Bill", "stage definition import restores the full stage");

    const privacy = result.privacyJSON;
    ["Secret Match Name", "Secret Venue", "Test Designer", "shooter", "cell", "email"].forEach((s) => {
      assert(privacy.toLowerCase().indexOf(s.toLowerCase()) === -1, "stagedef omits " + s);
    });
    assert(!/"match"\s*:/.test(privacy), "stagedef has no match object");

    assert(result.buttons.exportMatch && result.buttons.exportStage && result.buttons.qr && result.buttons.stageDef,
      "Export match, Export stage, QR to scoring and Export stage definition are all present");

    if (process.exitCode) {
      console.error("Stage definition tests failed.");
      process.exit(1);
    }
    console.log("All stage definition tests passed.");
  } finally {
    if (cdp) cdp.close();
    chrome.kill("SIGKILL");
    server.close();
    try { fs.rmSync(userData, { recursive: true, force: true }); } catch (e) {}
  }
}

main().catch((err) => {
  console.error(err && err.stack || err);
  process.exit(1);
});
