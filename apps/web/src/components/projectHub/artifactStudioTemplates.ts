import { msg } from "gt-react";

export interface ArtifactStudioSampleDataset {
  readonly slug: string;
  readonly title: string;
  readonly summary: string;
  readonly tags: ReadonlyArray<string>;
  readonly content: string;
}

export interface ArtifactStudioTemplate {
  readonly id: "ml-experiment-tracker" | "release-readiness" | "task-dag-explorer";
  readonly slug: string;
  readonly title: string;
  readonly label: string;
  readonly description: string;
  readonly categoryLabel: string;
  readonly summary: string;
  readonly tags: ReadonlyArray<string>;
  readonly html: string;
  readonly sampleDataset: ArtifactStudioSampleDataset;
}

const SHARED_STUDIO_CSS = `
:root {
  --bg: var(--background, #0d1117);
  --surface: var(--card, #161b22);
  --surface-muted: var(--muted, #1f242c);
  --text: var(--foreground, #e6edf3);
  --text-muted: var(--muted-foreground, #8b949e);
  --line: var(--border, #30363d);
  --brand: var(--accent, #2f81f7);
  --brand-fg: var(--accent-foreground, #ffffff);
  --ok: var(--success, #2ea043);
  --ok-fg: var(--success-foreground, #3fb950);
  --warn: var(--warning, #d29922);
  --warn-fg: var(--warning-foreground, #e3b341);
  --bad: var(--destructive, #f85149);
  --bad-fg: var(--destructive-foreground, #ff7b72);
  --info-c: var(--info, #388bfd);
  --info-fg: var(--info-foreground, #79c0ff);
  --sans: var(--font-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif);
  --mono: var(--font-mono, "SF Mono", Menlo, Consolas, monospace);
}
@media (prefers-color-scheme: light) {
  :root {
    --bg: var(--background, #f6f8fa);
    --surface: var(--card, #ffffff);
    --surface-muted: var(--muted, #eef1f5);
    --text: var(--foreground, #1f2328);
    --text-muted: var(--muted-foreground, #59636e);
    --line: var(--border, #d0d7de);
    --brand: var(--accent, #0969da);
    --brand-fg: var(--accent-foreground, #ffffff);
    --ok: var(--success, #1a7f37);
    --ok-fg: var(--success-foreground, #1a7f37);
    --warn: var(--warning, #9a6700);
    --warn-fg: var(--warning-foreground, #9a6700);
    --bad: var(--destructive, #cf222e);
    --bad-fg: var(--destructive-foreground, #cf222e);
    --info-c: var(--info, #0969da);
    --info-fg: var(--info-foreground, #0969da);
  }
}
* { box-sizing: border-box; }
body {
  margin: 0;
  padding: 16px;
  background: var(--bg);
  color: var(--text);
  font-family: var(--sans);
  font-size: 13px;
  line-height: 1.45;
}
.studio-shell { display: flex; flex-direction: column; gap: 14px; max-width: 1120px; margin: 0 auto; }
.header {
  display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between;
  gap: 10px; padding-bottom: 10px; border-bottom: 1px solid var(--line);
}
.title { margin: 0; font-size: 16px; font-weight: 650; letter-spacing: -0.01em; }
.subtitle { margin: 3px 0 0; font-size: 12px; color: var(--text-muted); }
.toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.btn {
  appearance: none; border: 1px solid var(--line); background: var(--surface); color: var(--text);
  border-radius: 6px; padding: 5px 10px; font-size: 12px; font-weight: 500; cursor: pointer;
  font-family: inherit;
}
.btn:hover { background: var(--surface-muted); }
.btn-primary { background: var(--brand); border-color: var(--brand); color: var(--brand-fg); }
.btn-primary:hover { opacity: 0.92; }
.btn-active { border-color: var(--brand); color: var(--brand); }
.btn-xs { padding: 3px 7px; font-size: 11px; }
.kpi-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 10px; }
.card {
  background: var(--surface); border: 1px solid var(--line); border-radius: 8px; padding: 12px;
}
.kpi-label { font-size: 11px; color: var(--text-muted); text-transform: uppercase; letter-spacing: 0.04em; }
.kpi-value { font-size: 20px; font-weight: 700; margin-top: 4px; font-variant-numeric: tabular-nums; }
.kpi-meta { font-size: 11px; color: var(--text-muted); margin-top: 2px; }
.pill {
  display: inline-flex; align-items: center; gap: 4px; border-radius: 999px;
  padding: 2px 8px; font-size: 11px; font-weight: 600; border: 1px solid var(--line);
  background: var(--surface-muted); color: var(--text);
}
.pill-ok { color: var(--ok-fg); border-color: color-mix(in srgb, var(--ok) 45%, transparent); }
.pill-warn { color: var(--warn-fg); border-color: color-mix(in srgb, var(--warn) 45%, transparent); }
.pill-bad { color: var(--bad-fg); border-color: color-mix(in srgb, var(--bad) 45%, transparent); }
.pill-info { color: var(--info-fg); border-color: color-mix(in srgb, var(--info-c) 45%, transparent); }
.mono { font-family: var(--mono); }
.muted { color: var(--text-muted); }
.section-head {
  display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between;
  gap: 8px; margin-bottom: 10px;
}
.section-title { margin: 0; font-size: 13px; font-weight: 650; }
.table-wrap { overflow-x: auto; }
table { width: 100%; border-collapse: collapse; font-size: 12px; }
th, td { text-align: left; padding: 8px 8px; border-bottom: 1px solid var(--line); vertical-align: middle; }
th { font-size: 11px; color: var(--text-muted); font-weight: 600; text-transform: uppercase; letter-spacing: 0.03em; }
.bar-track { height: 7px; border-radius: 999px; background: var(--surface-muted); overflow: hidden; min-width: 84px; }
.bar-fill { height: 100%; border-radius: 999px; background: var(--brand); }
.bar-fill-ok { background: var(--ok); }
.bar-fill-bad { background: var(--bad); }
.bar-fill-warn { background: var(--warn); }
.input {
  border: 1px solid var(--line); background: var(--bg); color: var(--text); border-radius: 6px;
  padding: 5px 8px; font-size: 12px; font-family: inherit;
}
.empty { padding: 20px; text-align: center; color: var(--text-muted); font-size: 12px; }
`;

const ML_EXPERIMENT_SAMPLE_JSON = JSON.stringify(
  {
    experimentName: "Q4 Reasoning & Long-Context Ablations",
    baselineId: "run-base-01",
    primaryMetric: {
      name: "Pass@1",
      unit: "%",
      higherIsBetter: true,
    },
    cluster: {
      name: "h100-east-01",
      gpusInUse: 48,
      gpusTotal: 64,
      queueDepth: 2,
    },
    runs: [
      {
        id: "run-base-01",
        name: "Baseline Dense 8B",
        variant: "baseline",
        status: "completed",
        metricValue: 64.2,
        baselineDelta: 0.0,
        loss: 1.482,
        step: 50000,
        totalSteps: 50000,
        etaMinutes: 0,
        gpuCluster: "h100-east-01",
        gpus: 16,
      },
      {
        id: "run-ablate-02",
        name: "RoPE-128k + Cosine Warmup",
        variant: "candidate",
        status: "completed",
        metricValue: 67.8,
        baselineDelta: 3.6,
        loss: 1.411,
        step: 50000,
        totalSteps: 50000,
        etaMinutes: 0,
        gpuCluster: "h100-east-01",
        gpus: 16,
      },
      {
        id: "run-ablate-03",
        name: "Curriculum Mix v3 + Muon",
        variant: "candidate",
        status: "running",
        metricValue: 69.1,
        baselineDelta: 4.9,
        loss: 1.374,
        step: 38500,
        totalSteps: 50000,
        etaMinutes: 42,
        gpuCluster: "h100-east-01",
        gpus: 32,
      },
      {
        id: "run-ablate-04",
        name: "Sparse MoE Aux-Free",
        variant: "ablation",
        status: "failed",
        metricValue: 61.9,
        baselineDelta: -2.3,
        loss: 1.605,
        step: 14200,
        totalSteps: 50000,
        etaMinutes: 0,
        gpuCluster: "h100-east-01",
        gpus: 16,
      },
    ],
  },
  null,
  2,
);

const ML_EXPERIMENT_TRACKER_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="t3-studio-sources" content="ml-experiments-data">
  <!-- t3-studio-sources: ml-experiments-data -->
  <title>ML Experiment &amp; Ablation Tracker</title>
  <style>${SHARED_STUDIO_CSS}
    .uplift-row { display: grid; grid-template-columns: 180px 1fr 78px; align-items: center; gap: 10px; margin-bottom: 8px; }
    .uplift-name { font-size: 12px; font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .uplift-delta { text-align: right; font-variant-numeric: tabular-nums; font-weight: 650; font-size: 12px; }
  </style>
</head>
<body>
  <div class="studio-shell">
    <div class="header">
      <div>
        <h1 class="title" id="exp-title">ML Experiment &amp; Ablation Tracker</h1>
        <p class="subtitle" id="exp-subtitle">Waiting for live Project Hub data...</p>
      </div>
      <div class="toolbar">
        <span class="pill mono" id="rev-pill">r0</span>
        <button class="btn" id="btn-refresh" type="button">Refresh Data</button>
        <button class="btn btn-primary" id="btn-propose-ablation" type="button">Propose Ablation Task</button>
      </div>
    </div>

    <div class="kpi-grid" id="kpi-grid"></div>

    <div class="card">
      <div class="section-head">
        <h2 class="section-title">Baseline vs. Candidate Uplift</h2>
        <div class="toolbar" id="filter-bar">
          <button class="btn btn-xs btn-active" data-filter="all" type="button">All</button>
          <button class="btn btn-xs" data-filter="running" type="button">Running</button>
          <button class="btn btn-xs" data-filter="completed" type="button">Completed</button>
          <button class="btn btn-xs" data-filter="improved" type="button">Positive Uplift</button>
        </div>
      </div>
      <div id="uplift-chart"></div>
    </div>

    <div class="card">
      <div class="section-head">
        <h2 class="section-title">Experiment Runs &amp; Cluster Jobs</h2>
        <span class="muted" id="cluster-meta"></span>
      </div>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Run</th>
              <th>Status</th>
              <th>Metric</th>
              <th>Uplift</th>
              <th>Loss</th>
              <th>Step Progress &amp; ETA</th>
              <th>GPUs</th>
              <th>Action</th>
            </tr>
          </thead>
          <tbody id="runs-body"></tbody>
        </table>
      </div>
    </div>
  </div>

  <script>
    (function () {
      var activeFilter = "all";
      var currentData = window.__T3_ARTIFACT_DATA__ || null;

      function el(tag, className, text) {
        var node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined && text !== null) node.textContent = String(text);
        return node;
      }

      function clear(node) {
        while (node.firstChild) node.removeChild(node.firstChild);
      }

      function statusPillClass(status) {
        if (status === "completed") return "pill pill-ok";
        if (status === "running") return "pill pill-info";
        if (status === "failed") return "pill pill-bad";
        return "pill pill-warn";
      }

      function postIntent(action, payload) {
        if (window.__T3_ARTIFACT_STUDIO__) {
          window.__T3_ARTIFACT_STUDIO__.sendIntent(action, payload);
        } else if (window.parent && window.parent !== window) {
          window.parent.postMessage({ type: "t3:artifact-intent", action: action, payload: payload }, "*");
        }
      }

      function render(data) {
        currentData = data;
        if (!data) return;

        var dataset = data.datasets && data.datasets["ml-experiments-data"];
        var runs = dataset && Array.isArray(dataset.runs) ? dataset.runs : [];
        var metric = (dataset && dataset.primaryMetric) || { name: "Score", unit: "%", higherIsBetter: true };
        var cluster = (dataset && dataset.cluster) || null;
        var tasks = (data.board && Array.isArray(data.board.tasks)) ? data.board.tasks : [];

        document.getElementById("exp-title").textContent =
          (dataset && dataset.experimentName) || "ML Experiment & Ablation Tracker";
        document.getElementById("exp-subtitle").textContent =
          (data.project && data.project.goal) || "Live-bound to ml-experiments-data & Project Hub Board";
        document.getElementById("rev-pill").textContent = "rev " + String(data.revision || 0);

        var claimedThreadIds = tasks
          .map(function (t) { return t.claimedByThreadId; })
          .filter(function (id) { return typeof id === "string" && id.length > 0; });

        var bestDelta = runs.reduce(function (best, r) {
          var d = typeof r.baselineDelta === "number" ? r.baselineDelta : 0;
          return d > best ? d : best;
        }, 0);
        var activeRuns = runs.filter(function (r) { return r.status === "running"; }).length;

        var kpiGrid = document.getElementById("kpi-grid");
        clear(kpiGrid);
        var kpis = [
          {
            label: "Best Uplift",
            value: (bestDelta >= 0 ? "+" : "") + bestDelta.toFixed(1) + (metric.unit || ""),
            meta: metric.name || "Primary metric"
          },
          {
            label: "Active Runs",
            value: String(activeRuns) + " / " + String(runs.length),
            meta: "Tracked experiments"
          },
          {
            label: "GPU Allocation",
            value: cluster ? String(cluster.gpusInUse || 0) + " / " + String(cluster.gpusTotal || 0) : "n/a",
            meta: cluster ? (cluster.name + " · queue " + String(cluster.queueDepth || 0)) : "No cluster metadata"
          },
          {
            label: "Hub Board Tasks",
            value: String((data.board && data.board.summary && data.board.summary.claimed) || 0) + " active",
            meta: String((data.board && data.board.summary && data.board.summary.total) || 0) + " total tasks"
          }
        ];
        kpis.forEach(function (item) {
          var card = el("div", "card");
          card.appendChild(el("div", "kpi-label", item.label));
          card.appendChild(el("div", "kpi-value", item.value));
          card.appendChild(el("div", "kpi-meta", item.meta));
          kpiGrid.appendChild(card);
        });

        var filtered = runs.filter(function (run) {
          if (activeFilter === "running") return run.status === "running";
          if (activeFilter === "completed") return run.status === "completed";
          if (activeFilter === "improved") return typeof run.baselineDelta === "number" && run.baselineDelta > 0;
          return true;
        });

        var chart = document.getElementById("uplift-chart");
        clear(chart);
        if (filtered.length === 0) {
          chart.appendChild(el("div", "empty", "No experiment runs match this filter. Publish JSON to ml-experiments-data to populate."));
        } else {
          var maxMetric = Math.max.apply(null, filtered.map(function (r) { return Number(r.metricValue) || 0; }).concat([1]));
          filtered.forEach(function (run) {
            var row = el("div", "uplift-row");
            row.appendChild(el("div", "uplift-name", run.name || run.id));
            var track = el("div", "bar-track");
            var pct = Math.max(4, Math.min(100, ((Number(run.metricValue) || 0) / maxMetric) * 100));
            var delta = Number(run.baselineDelta) || 0;
            var fillClass = delta > 0 ? "bar-fill bar-fill-ok" : delta < 0 ? "bar-fill bar-fill-bad" : "bar-fill";
            var fill = el("div", fillClass);
            fill.style.width = pct.toFixed(1) + "%";
            track.appendChild(fill);
            row.appendChild(track);
            var deltaText = (delta > 0 ? "+" : "") + delta.toFixed(1) + (metric.unit || "");
            var deltaNode = el("div", "uplift-delta", deltaText);
            deltaNode.style.color = delta > 0 ? "var(--ok-fg)" : delta < 0 ? "var(--bad-fg)" : "var(--text-muted)";
            row.appendChild(deltaNode);
            chart.appendChild(row);
          });
        }

        document.getElementById("cluster-meta").textContent =
          cluster ? ("Cluster: " + cluster.name) : "Bind ml-experiments-data JSON artifact";

        var tbody = document.getElementById("runs-body");
        clear(tbody);
        if (filtered.length === 0) {
          var emptyRow = document.createElement("tr");
          var td = el("td", "empty", "No runs available.");
          td.colSpan = 8;
          emptyRow.appendChild(td);
          tbody.appendChild(emptyRow);
          return;
        }

        filtered.forEach(function (run, idx) {
          var tr = document.createElement("tr");
          var nameTd = document.createElement("td");
          nameTd.appendChild(el("div", "", run.name || run.id));
          nameTd.appendChild(el("div", "muted mono", (run.id || "") + " · " + (run.variant || "run")));
          tr.appendChild(nameTd);

          var statusTd = document.createElement("td");
          statusTd.appendChild(el("span", statusPillClass(run.status), run.status || "unknown"));
          tr.appendChild(statusTd);

          tr.appendChild(el("td", "mono", (Number(run.metricValue) || 0).toFixed(1) + (metric.unit || "")));

          var delta = Number(run.baselineDelta) || 0;
          var deltaTd = el("td", "mono", (delta > 0 ? "+" : "") + delta.toFixed(1) + (metric.unit || ""));
          deltaTd.style.color = delta > 0 ? "var(--ok-fg)" : delta < 0 ? "var(--bad-fg)" : "var(--text-muted)";
          tr.appendChild(deltaTd);

          tr.appendChild(el("td", "mono", typeof run.loss === "number" ? run.loss.toFixed(3) : "-"));

          var stepTd = document.createElement("td");
          var totalSteps = Math.max(1, Number(run.totalSteps) || 1);
          var step = Math.max(0, Number(run.step) || 0);
          var progressPct = Math.min(100, Math.round((step / totalSteps) * 100));
          var progTrack = el("div", "bar-track");
          var progFill = el("div", run.status === "failed" ? "bar-fill bar-fill-bad" : "bar-fill");
          progFill.style.width = progressPct + "%";
          progTrack.appendChild(progFill);
          stepTd.appendChild(progTrack);
          var etaLabel = run.status === "running" && run.etaMinutes ? (" · ETA " + run.etaMinutes + "m") : "";
          stepTd.appendChild(el("div", "muted mono", step.toLocaleString() + " / " + totalSteps.toLocaleString() + etaLabel));
          tr.appendChild(stepTd);

          tr.appendChild(el("td", "mono", run.gpus ? (String(run.gpus) + " GPU") : "-"));

          var actionTd = document.createElement("td");
          var targetThreadId = run.threadId || claimedThreadIds[idx] || (data.project && data.project.coordinatorThreadId) || null;
          if (targetThreadId) {
            var openBtn = el("button", "btn btn-xs", "Open Thread");
            openBtn.type = "button";
            openBtn.addEventListener("click", function () {
              postIntent("open_thread", { threadId: targetThreadId });
            });
            actionTd.appendChild(openBtn);
          } else {
            actionTd.appendChild(el("span", "muted", "-"));
          }
          tr.appendChild(actionTd);
          tbody.appendChild(tr);
        });
      }

      document.getElementById("filter-bar").addEventListener("click", function (event) {
        var btn = event.target.closest("button[data-filter]");
        if (!btn) return;
        activeFilter = btn.getAttribute("data-filter") || "all";
        var buttons = document.querySelectorAll("#filter-bar button[data-filter]");
        for (var i = 0; i < buttons.length; i++) {
          buttons[i].classList.toggle("btn-active", buttons[i] === btn);
        }
        render(currentData);
      });

      document.getElementById("btn-refresh").addEventListener("click", function () {
        postIntent("trigger_refresh", { slugs: ["ml-experiments-data"] });
      });

      document.getElementById("btn-propose-ablation").addEventListener("click", function () {
        var dataset = currentData && currentData.datasets && currentData.datasets["ml-experiments-data"];
        var expName = (dataset && dataset.experimentName) || "Experiment Suite";
        postIntent("create_task", {
          title: "Run follow-up ablation for " + expName,
          description: "Compare top candidate hyperparameters against baseline and update ml-experiments-data JSON artifact.",
          labels: ["ml-ablation", "artifact-studio"],
          priority: 80
        });
      });

      if (window.__T3_ARTIFACT_STUDIO__) {
        window.__T3_ARTIFACT_STUDIO__.onData(render);
      }
      window.addEventListener("message", function (event) {
        if (event.data && event.data.type === "t3:artifact-data") {
          render(event.data.data);
        }
      });

      render(currentData);
    })();
  </script>
</body>
</html>`;

/* oxlint-disable t3code/no-untranslated-copy -- Starter template HTML/JSON payloads and default published artifact metadata stay in English. */
const RELEASE_READINESS_SAMPLE_JSON = JSON.stringify(
  {
    releaseVersion: "v0.9.0-rc1",
    targetDate: "2026-12-04",
    owner: "Release Engineering",
    gates: [
      {
        id: "gate-typecheck",
        name: "Workspace Typecheck",
        category: "Quality",
        status: "pass",
        detail: "effect-tsgo zero errors across server, web, mobile",
        command: "vp run typecheck",
      },
      {
        id: "gate-unit",
        name: "Unit & Integration Suite",
        category: "Tests",
        status: "pass",
        detail: "All changed package suites green",
        command: "vp run check:changed",
      },
      {
        id: "gate-i18n",
        name: "10-Locale i18n Parity",
        category: "Localization",
        status: "warn",
        detail: "Verify new dashboard copy across all locales",
        command: "vp run i18n:check",
      },
      {
        id: "gate-remote",
        name: "Tailscale & T3 Connect Smoke",
        category: "Remote",
        status: "pending",
        detail: "Confirm remote pairing and websocket reconnect",
        command: "vp run scenarios:prove",
      },
    ],
  },
  null,
  2,
);

const RELEASE_READINESS_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="t3-studio-sources" content="release-readiness-data">
  <!-- t3-studio-sources: release-readiness-data -->
  <title>Release &amp; Test Readiness Dashboard</title>
  <style>${SHARED_STUDIO_CSS}
    .split { display: grid; grid-template-columns: repeat(auto-fit, minmax(290px, 1fr)); gap: 12px; }
    .gate-item {
      display: flex; align-items: flex-start; justify-content: space-between; gap: 10px;
      padding: 8px 0; border-bottom: 1px solid var(--line);
    }
    .gate-item:last-child { border-bottom: none; }
    .stack { display: flex; flex-direction: column; gap: 8px; }
    .form-row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
    .grow { flex: 1; min-width: 180px; }
  </style>
</head>
<body>
  <div class="studio-shell">
    <div class="header">
      <div>
        <h1 class="title" id="rel-title">Release &amp; Test Readiness Dashboard</h1>
        <p class="subtitle" id="rel-subtitle">Live Board task breakdown &amp; verification gates</p>
      </div>
      <div class="toolbar">
        <span class="pill mono" id="rev-pill">r0</span>
        <button class="btn" id="btn-refresh" type="button">Refresh Data</button>
      </div>
    </div>

    <div class="kpi-grid" id="kpi-grid"></div>

    <div class="card">
      <div class="section-head">
        <h2 class="section-title">Board Completion Progress</h2>
        <span class="mono muted" id="progress-label">0%</span>
      </div>
      <div class="bar-track" style="height: 10px;">
        <div class="bar-fill bar-fill-ok" id="progress-bar" style="width: 0%;"></div>
      </div>
    </div>

    <div class="split">
      <div class="card">
        <div class="section-head">
          <h2 class="section-title">Verification Checklist</h2>
          <span class="muted" id="gates-summary"></span>
        </div>
        <div id="gates-list"></div>
      </div>

      <div class="card">
        <div class="section-head">
          <h2 class="section-title">Active Blockers &amp; Attention Tasks</h2>
          <span class="muted" id="blockers-count"></span>
        </div>
        <div id="blockers-list"></div>
      </div>
    </div>

    <div class="card">
      <div class="section-head">
        <h2 class="section-title">Create Follow-Up Release Task (Host-Confirmed)</h2>
        <span class="muted">Requires explicit user confirmation in T3 Code</span>
      </div>
      <form id="create-task-form" class="stack">
        <div class="form-row">
          <input class="input grow" id="task-title-input" type="text" placeholder="e.g. Verify iOS TestFlight release smoke test" required />
          <input class="input" id="task-label-input" type="text" placeholder="label (release-blocker)" value="release-readiness" />
          <button class="btn btn-primary" type="submit">Create Task</button>
        </div>
        <input class="input" id="task-desc-input" type="text" placeholder="Optional acceptance criteria or verification command..." />
      </form>
    </div>
  </div>

  <script>
    (function () {
      var currentData = window.__T3_ARTIFACT_DATA__ || null;

      function el(tag, className, text) {
        var node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined && text !== null) node.textContent = String(text);
        return node;
      }

      function clear(node) {
        while (node.firstChild) node.removeChild(node.firstChild);
      }

      function postIntent(action, payload) {
        if (window.__T3_ARTIFACT_STUDIO__) {
          window.__T3_ARTIFACT_STUDIO__.sendIntent(action, payload);
        } else if (window.parent && window.parent !== window) {
          window.parent.postMessage({ type: "t3:artifact-intent", action: action, payload: payload }, "*");
        }
      }

      function gatePillClass(status) {
        if (status === "pass") return "pill pill-ok";
        if (status === "warn") return "pill pill-warn";
        if (status === "fail") return "pill pill-bad";
        return "pill pill-info";
      }

      function render(data) {
        currentData = data;
        if (!data) return;

        var dataset = data.datasets && data.datasets["release-readiness-data"];
        var summary = (data.board && data.board.summary) || { total: 0, completed: 0, claimed: 0, ready: 0, blocked: 0, failed: 0, waiting: 0, canceled: 0 };
        var tasks = (data.board && Array.isArray(data.board.tasks)) ? data.board.tasks : [];
        var gates = (dataset && Array.isArray(dataset.gates)) ? dataset.gates : [];

        var releaseLabel = (dataset && dataset.releaseVersion) ? ("Release " + dataset.releaseVersion) : "Release & Test Readiness";
        document.getElementById("rel-title").textContent = releaseLabel;
        document.getElementById("rel-subtitle").textContent =
          (dataset && dataset.targetDate ? ("Target " + dataset.targetDate + " · ") : "") +
          ((data.project && data.project.goal) || "Live Project Hub readiness monitor");
        document.getElementById("rev-pill").textContent = "rev " + String(data.revision || 0);

        var activeTotal = Math.max(0, summary.total - summary.canceled);
        var pct = activeTotal > 0 ? Math.round((summary.completed / activeTotal) * 100) : 0;
        document.getElementById("progress-label").textContent = summary.completed + " / " + activeTotal + " (" + pct + "%)";
        document.getElementById("progress-bar").style.width = pct + "%";

        var kpiGrid = document.getElementById("kpi-grid");
        clear(kpiGrid);
        [
          { label: "Completed", value: summary.completed, meta: pct + "% of active scope" },
          { label: "In Progress", value: summary.claimed, meta: summary.ready + " ready in queue" },
          { label: "Blocked / Failed", value: summary.blocked + summary.failed, meta: summary.waiting + " waiting on deps" },
          { label: "Gates Passing", value: gates.filter(function (g) { return g.status === "pass"; }).length + " / " + gates.length, meta: "From release-readiness-data" }
        ].forEach(function (item) {
          var card = el("div", "card");
          card.appendChild(el("div", "kpi-label", item.label));
          card.appendChild(el("div", "kpi-value", item.value));
          card.appendChild(el("div", "kpi-meta", item.meta));
          kpiGrid.appendChild(card);
        });

        var gatesList = document.getElementById("gates-list");
        clear(gatesList);
        document.getElementById("gates-summary").textContent = gates.length + " checks";
        if (gates.length === 0) {
          gatesList.appendChild(el("div", "empty", "No verification gates found in release-readiness-data."));
        } else {
          gates.forEach(function (gate) {
            var item = el("div", "gate-item");
            var left = document.createElement("div");
            left.appendChild(el("div", "", gate.name || gate.id));
            if (gate.detail) left.appendChild(el("div", "muted", gate.detail));
            if (gate.command) left.appendChild(el("div", "muted mono", gate.command));
            item.appendChild(left);
            item.appendChild(el("span", gatePillClass(gate.status), gate.status || "pending"));
            gatesList.appendChild(item);
          });
        }

        var attentionTasks = tasks.filter(function (t) {
          return t.status === "blocked" || t.status === "failed" || t.status === "claimed";
        });
        document.getElementById("blockers-count").textContent = attentionTasks.length + " items";
        var blockersList = document.getElementById("blockers-list");
        clear(blockersList);
        if (attentionTasks.length === 0) {
          blockersList.appendChild(el("div", "empty", "No blocked, failed, or active claimed tasks right now."));
        } else {
          attentionTasks.slice(0, 12).forEach(function (task) {
            var row = el("div", "gate-item");
            var left = document.createElement("div");
            left.appendChild(el("div", "", "#" + task.seq + " " + task.title));
            if (task.linkedBranch) left.appendChild(el("div", "muted mono", task.linkedBranch));
            row.appendChild(left);

            var right = el("div", "toolbar");
            var pillCls = task.status === "claimed" ? "pill pill-warn" : "pill pill-bad";
            right.appendChild(el("span", pillCls, task.review ? "in_review" : task.status));
            if (task.claimedByThreadId) {
              var openBtn = el("button", "btn btn-xs", "Open Thread");
              openBtn.type = "button";
              openBtn.addEventListener("click", function () {
                postIntent("open_thread", { threadId: task.claimedByThreadId });
              });
              right.appendChild(openBtn);
            }
            row.appendChild(right);
            blockersList.appendChild(row);
          });
        }
      }

      document.getElementById("btn-refresh").addEventListener("click", function () {
        postIntent("trigger_refresh", { slugs: ["release-readiness-data"] });
      });

      document.getElementById("create-task-form").addEventListener("submit", function (event) {
        event.preventDefault();
        var titleInput = document.getElementById("task-title-input");
        var descInput = document.getElementById("task-desc-input");
        var labelInput = document.getElementById("task-label-input");
        var title = titleInput.value.trim();
        if (!title) return;
        var labels = labelInput.value
          .split(",")
          .map(function (s) { return s.trim(); })
          .filter(Boolean);
        postIntent("create_task", {
          title: title,
          description: descInput.value.trim(),
          labels: labels.length > 0 ? labels : ["release-readiness"],
          priority: 85
        });
      });

      if (window.__T3_ARTIFACT_STUDIO__) {
        window.__T3_ARTIFACT_STUDIO__.onData(render);
      }
      window.addEventListener("message", function (event) {
        if (event.data && event.data.type === "t3:artifact-data") {
          render(event.data.data);
        }
      });

      render(currentData);
    })();
  </script>
</body>
</html>`;

const ARCHITECTURE_LANES_SAMPLE_JSON = JSON.stringify(
  {
    architectureTitle: "Project Execution DAG & Wave Lanes",
    laneNotes: {
      "0": "Root foundations (no upstream dependencies)",
      "1": "Core implementation dependent on Wave 0",
      "2": "Integration, verification, and release sign-off",
    },
  },
  null,
  2,
);

const TASK_DAG_EXPLORER_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="t3-studio-sources" content="architecture-lanes-data">
  <!-- t3-studio-sources: architecture-lanes-data -->
  <title>Architecture &amp; Task DAG Explorer</title>
  <style>${SHARED_STUDIO_CSS}
    .lanes { display: grid; grid-template-columns: repeat(auto-fit, minmax(230px, 1fr)); gap: 12px; align-items: start; }
    .lane { background: var(--surface); border: 1px solid var(--line); border-radius: 8px; padding: 10px; display: flex; flex-direction: column; gap: 8px; }
    .lane-head { display: flex; align-items: center; justify-content: space-between; gap: 6px; padding-bottom: 6px; border-bottom: 1px solid var(--line); }
    .node-btn {
      width: 100%; text-align: left; background: var(--bg); color: var(--text); border: 1px solid var(--line);
      border-radius: 7px; padding: 8px; cursor: pointer; font-family: inherit; display: flex; flex-direction: column; gap: 5px;
    }
    .node-btn:hover { border-color: var(--brand); }
    .node-selected { border-color: var(--brand); box-shadow: 0 0 0 1px var(--brand); }
    .node-top { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
    .node-title { font-size: 12px; font-weight: 600; }
    .dep-row { display: flex; flex-wrap: wrap; gap: 4px; }
    .inspector { display: flex; flex-direction: column; gap: 8px; }
  </style>
</head>
<body>
  <div class="studio-shell">
    <div class="header">
      <div>
        <h1 class="title" id="dag-title">Architecture &amp; Task DAG Explorer</h1>
        <p class="subtitle" id="dag-subtitle">Live dependency waves computed from Project Hub Board tasks</p>
      </div>
      <div class="toolbar">
        <span class="pill mono" id="rev-pill">r0</span>
        <input class="input" id="search-input" type="search" placeholder="Filter tasks..." />
        <button class="btn" id="btn-refresh" type="button">Refresh</button>
      </div>
    </div>

    <div class="toolbar" id="status-bar">
      <button class="btn btn-xs btn-active" data-status="all" type="button">All</button>
      <button class="btn btn-xs" data-status="ready" type="button">Ready</button>
      <button class="btn btn-xs" data-status="claimed" type="button">Claimed</button>
      <button class="btn btn-xs" data-status="blocked" type="button">Blocked</button>
      <button class="btn btn-xs" data-status="waiting" type="button">Waiting</button>
      <button class="btn btn-xs" data-status="in_review" type="button">In review</button>
      <button class="btn btn-xs" data-status="completed" type="button">Completed</button>
    </div>

    <div class="lanes" id="lanes-grid"></div>

    <div class="card inspector" id="inspector-card">
      <div class="section-head">
        <h2 class="section-title">Task Inspector</h2>
        <div class="toolbar" id="inspector-actions"></div>
      </div>
      <div id="inspector-body" class="muted">Select any task node in the dependency lanes to inspect upstream dependencies and worker links.</div>
    </div>
  </div>

  <script>
    (function () {
      var currentData = window.__T3_ARTIFACT_DATA__ || null;
      var statusFilter = "all";
      var searchText = "";
      var selectedTaskId = null;

      function el(tag, className, text) {
        var node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined && text !== null) node.textContent = String(text);
        return node;
      }

      function clear(node) {
        while (node.firstChild) node.removeChild(node.firstChild);
      }

      function postIntent(action, payload) {
        if (window.__T3_ARTIFACT_STUDIO__) {
          window.__T3_ARTIFACT_STUDIO__.sendIntent(action, payload);
        } else if (window.parent && window.parent !== window) {
          window.parent.postMessage({ type: "t3:artifact-intent", action: action, payload: payload }, "*");
        }
      }

      function statusPillClass(status) {
        if (status === "completed") return "pill pill-ok";
        if (status === "ready") return "pill pill-info";
        if (status === "claimed" || status === "in_review") return "pill pill-warn";
        if (status === "blocked" || status === "failed") return "pill pill-bad";
        return "pill";
      }

      function taskStatus(task) {
        return task.review ? "in_review" : task.status;
      }

      function computeWaves(tasks) {
        var byId = {};
        tasks.forEach(function (t) { byId[t.id] = t; });
        var memo = {};
        function depth(id, visiting) {
          if (memo[id] !== undefined) return memo[id];
          if (visiting[id]) return 0;
          visiting[id] = true;
          var task = byId[id];
          if (!task || !Array.isArray(task.dependsOn) || task.dependsOn.length === 0) {
            memo[id] = 0;
            return 0;
          }
          var maxParent = 0;
          task.dependsOn.forEach(function (depId) {
            if (byId[depId]) {
              var d = depth(depId, visiting) + 1;
              if (d > maxParent) maxParent = d;
            }
          });
          memo[id] = maxParent;
          return maxParent;
        }
        var waves = {};
        tasks.forEach(function (t) {
          var w = depth(t.id, {});
          if (!waves[w]) waves[w] = [];
          waves[w].push(t);
        });
        return { byId: byId, waves: waves };
      }

      function renderInspector(task, byId, allTasks) {
        var body = document.getElementById("inspector-body");
        var actions = document.getElementById("inspector-actions");
        clear(body);
        clear(actions);

        if (!task) {
          body.textContent = "Select any task node in the dependency lanes to inspect upstream dependencies and worker links.";
          return;
        }

        if (task.claimedByThreadId) {
          var openBtn = el("button", "btn btn-xs btn-primary", "Open Worker Thread");
          openBtn.type = "button";
          openBtn.addEventListener("click", function () {
            postIntent("open_thread", { threadId: task.claimedByThreadId });
          });
          actions.appendChild(openBtn);
        }

        var followBtn = el("button", "btn btn-xs", "Create Follow-Up Task");
        followBtn.type = "button";
        followBtn.addEventListener("click", function () {
          postIntent("create_task", {
            title: "Follow-up after #" + task.seq + ": " + task.title,
            description: "Downstream verification/follow-up work for task #" + task.seq + ".",
            labels: ["dag-followup"],
            priority: Math.max(10, Number(task.priority) || 50)
          });
        });
        actions.appendChild(followBtn);

        var titleLine = el("div", "toolbar");
        titleLine.appendChild(el("span", "mono", "#" + task.seq));
        titleLine.appendChild(el("strong", "", task.title));
        titleLine.appendChild(el("span", statusPillClass(taskStatus(task)), taskStatus(task)));
        body.appendChild(titleLine);

        if (task.description) {
          body.appendChild(el("p", "subtitle", task.description));
        }

        var upstream = (task.dependsOn || []).map(function (depId) {
          var parent = byId[depId];
          return parent ? ("#" + parent.seq + " (" + taskStatus(parent) + ")") : depId;
        });
        var downstream = allTasks
          .filter(function (candidate) { return (candidate.dependsOn || []).indexOf(task.id) >= 0; })
          .map(function (child) { return "#" + child.seq + " (" + taskStatus(child) + ")"; });

        body.appendChild(el("div", "muted mono", "Upstream deps: " + (upstream.length > 0 ? upstream.join(", ") : "none")));
        body.appendChild(el("div", "muted mono", "Downstream dependents: " + (downstream.length > 0 ? downstream.join(", ") : "none")));
        if (task.linkedBranch) {
          body.appendChild(el("div", "muted mono", "Branch: " + task.linkedBranch));
        }
      }

      function render(data) {
        currentData = data;
        if (!data) return;

        var dataset = data.datasets && data.datasets["architecture-lanes-data"];
        var laneNotes = (dataset && dataset.laneNotes) || {};
        var allTasks = (data.board && Array.isArray(data.board.tasks)) ? data.board.tasks : [];

        document.getElementById("dag-title").textContent =
          (dataset && dataset.architectureTitle) || "Architecture & Task DAG Explorer";
        document.getElementById("dag-subtitle").textContent =
          (data.project && data.project.goal) || "Live dependency graph bound to Board tasks";
        document.getElementById("rev-pill").textContent = "rev " + String(data.revision || 0);

        var query = searchText.trim().toLowerCase();
        var filtered = allTasks.filter(function (task) {
          if (statusFilter !== "all" && taskStatus(task) !== statusFilter) return false;
          if (!query) return true;
          return (
            String(task.seq).indexOf(query) >= 0 ||
            (task.title || "").toLowerCase().indexOf(query) >= 0 ||
            (task.labels || []).some(function (l) { return l.toLowerCase().indexOf(query) >= 0; })
          );
        });

        var computed = computeWaves(allTasks);
        var byId = computed.byId;
        var filteredSet = {};
        filtered.forEach(function (t) { filteredSet[t.id] = true; });

        var lanesGrid = document.getElementById("lanes-grid");
        clear(lanesGrid);

        var waveKeys = Object.keys(computed.waves)
          .map(function (k) { return Number(k); })
          .sort(function (a, b) { return a - b; });

        var renderedCount = 0;
        waveKeys.forEach(function (waveIndex) {
          var waveTasks = computed.waves[waveIndex].filter(function (t) { return filteredSet[t.id]; });
          if (waveTasks.length === 0) return;
          renderedCount += waveTasks.length;

          var lane = el("div", "lane");
          var head = el("div", "lane-head");
          head.appendChild(el("strong", "", "Wave " + waveIndex));
          head.appendChild(el("span", "pill mono", waveTasks.length + " tasks"));
          lane.appendChild(head);

          if (laneNotes[String(waveIndex)]) {
            lane.appendChild(el("div", "muted", laneNotes[String(waveIndex)]));
          }

          waveTasks.forEach(function (task) {
            var btn = el("button", "node-btn" + (selectedTaskId === task.id ? " node-selected" : ""));
            btn.type = "button";
            var top = el("div", "node-top");
            top.appendChild(el("span", "mono muted", "#" + task.seq));
            top.appendChild(el("span", statusPillClass(taskStatus(task)), taskStatus(task)));
            btn.appendChild(top);
            btn.appendChild(el("div", "node-title", task.title));

            if (Array.isArray(task.dependsOn) && task.dependsOn.length > 0) {
              var deps = el("div", "dep-row");
              task.dependsOn.forEach(function (depId) {
                var parent = byId[depId];
                deps.appendChild(el("span", "pill mono", "<- #" + (parent ? parent.seq : depId.slice(0, 6))));
              });
              btn.appendChild(deps);
            }

            btn.addEventListener("click", function () {
              selectedTaskId = task.id;
              render(currentData);
            });
            lane.appendChild(btn);
          });

          lanesGrid.appendChild(lane);
        });

        if (renderedCount === 0) {
          lanesGrid.appendChild(el("div", "card empty", "No Board tasks match the current filter."));
        }

        renderInspector(selectedTaskId ? byId[selectedTaskId] : null, byId, allTasks);
      }

      document.getElementById("status-bar").addEventListener("click", function (event) {
        var btn = event.target.closest("button[data-status]");
        if (!btn) return;
        statusFilter = btn.getAttribute("data-status") || "all";
        var buttons = document.querySelectorAll("#status-bar button[data-status]");
        for (var i = 0; i < buttons.length; i++) {
          buttons[i].classList.toggle("btn-active", buttons[i] === btn);
        }
        render(currentData);
      });

      document.getElementById("search-input").addEventListener("input", function (event) {
        searchText = event.target.value || "";
        render(currentData);
      });

      document.getElementById("btn-refresh").addEventListener("click", function () {
        postIntent("trigger_refresh", { slugs: ["architecture-lanes-data"] });
      });

      if (window.__T3_ARTIFACT_STUDIO__) {
        window.__T3_ARTIFACT_STUDIO__.onData(render);
      }
      window.addEventListener("message", function (event) {
        if (event.data && event.data.type === "t3:artifact-data") {
          render(event.data.data);
        }
      });

      render(currentData);
    })();
  </script>
</body>
</html>`;

export const ARTIFACT_STUDIO_TEMPLATES: ReadonlyArray<ArtifactStudioTemplate> = [
  {
    id: "ml-experiment-tracker",
    slug: "ml-experiment-tracker",
    title: "ML Experiment & Ablation Tracker",
    label: msg("ML Experiment & Ablation Tracker"),
    description: msg(
      "Compare baseline vs. candidate uplift deltas, cluster GPU jobs, step progress, and ETAs with one-click thread navigation.",
    ),
    categoryLabel: msg("ML & Evals"),
    summary: "Interactive baseline vs. candidate ablation tracker bound to ml-experiments-data.",
    tags: ["studio", "dashboard", "ml-experiments"],
    html: ML_EXPERIMENT_TRACKER_HTML,
    sampleDataset: {
      slug: "ml-experiments-data",
      title: "ML Experiments Dataset",
      summary: "Sample experiment runs and cluster telemetry for the ML Experiment Tracker.",
      tags: ["studio-data", "ml-experiments"],
      content: ML_EXPERIMENT_SAMPLE_JSON,
    },
  },
  {
    id: "release-readiness",
    slug: "release-readiness-dashboard",
    title: "Release & Test Readiness Dashboard",
    label: msg("Release & Test Readiness Dashboard"),
    description: msg(
      "Track live Board milestone completion, verification checklists, active blockers, and host-confirmed follow-up task creation.",
    ),
    categoryLabel: msg("Release"),
    summary:
      "Live release readiness dashboard bound to Board tasks and release-readiness-data verification gates.",
    tags: ["studio", "dashboard", "release"],
    html: RELEASE_READINESS_HTML,
    sampleDataset: {
      slug: "release-readiness-data",
      title: "Release Readiness Gates",
      summary: "Verification checklist and target metadata for the Release Readiness Dashboard.",
      tags: ["studio-data", "release"],
      content: RELEASE_READINESS_SAMPLE_JSON,
    },
  },
  {
    id: "task-dag-explorer",
    slug: "task-dag-explorer",
    title: "Architecture & Task DAG Explorer",
    label: msg("Architecture & Task DAG Explorer"),
    description: msg(
      "Explore live Board tasks grouped into topological dependency waves with upstream/downstream inspection and worker links.",
    ),
    categoryLabel: msg("Board DAG"),
    summary: "Interactive dependency wave explorer bound live to Project Hub Board tasks.",
    tags: ["studio", "dashboard", "dag"],
    html: TASK_DAG_EXPLORER_HTML,
    sampleDataset: {
      slug: "architecture-lanes-data",
      title: "Architecture Wave Notes",
      summary: "Optional lane titles and descriptions for the Architecture & Task DAG Explorer.",
      tags: ["studio-data", "dag"],
      content: ARCHITECTURE_LANES_SAMPLE_JSON,
    },
  },
];
/* oxlint-enable t3code/no-untranslated-copy */
