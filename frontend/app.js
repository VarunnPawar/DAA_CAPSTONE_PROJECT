(() => {
  "use strict";

  const state = {
    dataset: "small",
    parcels: [],
    edges: [],
    nodes: [],
    capacity: 20,
    depot: 0,
    plan: null,
    benchmark: null,
    activeTab: "graph",
    graphViewMode: "full", // "full" | "route"
    selectedLegIndex: null, // null = full tour
    activeScaleChart: "knapsack", // "knapsack" | "dijkstra" | "tsp"
    positions: new Map(), // nodeId -> { x, y }
    camera: { x: 0, y: 0, scale: 1 },
    hoverNode: null,
    hoverEdge: null,
    dragNode: null,
    panning: false,
    panStart: { x: 0, y: 0, camX: 0, camY: 0 },
    playback: {
      playing: false,
      legIndex: 0,
      progress: 0,
      speed: 1,
      rafId: null,
      lastTs: 0,
    },
    csvModalMode: null, // "parcels" | "edges"
  };

  // DOM helpers
  const $ = (id) => document.getElementById(id);

  function showAlert(msg) {
    $("alertText").textContent = msg;
    $("alertBanner").classList.remove("hidden");
  }

  function hideAlert() {
    $("alertBanner").classList.add("hidden");
  }

  // ---------------------------------------------------------------------------
  // API Calls (supports same-origin Python server AND Live Server / file://)
  // ---------------------------------------------------------------------------
  let resolvedApiBase = window.location.protocol === "file:" ? "http://127.0.0.1:8000" : "";

  async function apiFetch(path, options) {
    const candidates = resolvedApiBase === "" ? ["", "http://127.0.0.1:8000"] : [resolvedApiBase];
    let lastError = null;
    for (const base of candidates) {
      try {
        const res = await fetch(base + path, options);
        const text = await res.text();
        let data = {};
        try {
          data = text ? JSON.parse(text) : {};
        } catch {
          // Non-JSON response (e.g., Live Server 404 HTML page) -> try next base
          if (base === "" && candidates.length > 1) continue;
          throw new Error(`Unexpected response from ${base || "origin"} (${res.status})`);
        }
        if (!res.ok) {
          throw new Error(data.error || `Request failed (${res.status})`);
        }
        resolvedApiBase = base;
        return data;
      } catch (err) {
        lastError = err;
        // Only fall back on network/404-HTML errors, not domain validation 400s
        if (err && err.message && !err.message.includes("Failed to fetch") && !err.message.includes("Unexpected response")) {
          throw err;
        }
      }
    }
    throw new Error(
      `Cannot reach Courier Planner API (${lastError ? lastError.message : "offline"}). Start the server with: python courier/server.py`
    );
  }

  async function apiGet(url) {
    return apiFetch(url);
  }

  async function apiPost(url, payload) {
    return apiFetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  }

  async function loadDataset(name) {
    hideAlert();
    stopPlayback();
    state.selectedLegIndex = null;
    try {
      const ds = await apiGet(`/api/dataset/${name}`);
      state.dataset = name;
      state.parcels = ds.parcels;
      state.edges = ds.edges;
      state.nodes = ds.nodes;
      state.capacity = ds.defaultCapacity;
      state.depot = ds.depot;

      $("inputCapacity").value = state.capacity;
      $("inputDepot").value = state.depot;

      // Default to Route Subgraph for large 500-node graph so route is immediately legible
      state.graphViewMode = ds.nodeCount > 100 ? "route" : "full";
      $("chkEdgeWeights").checked = ds.nodeCount <= 40;
      $("chkNodeLabels").checked = ds.nodeCount <= 80;

      updateDatasetButtons();
      updateViewModeButtons();
      renderEditorTables();
      await runPlanner();
    } catch (err) {
      showAlert(err.message);
    }
  }

  async function runPlanner() {
    hideAlert();
    stopPlayback();
    state.selectedLegIndex = null;
    const capVal = parseInt($("inputCapacity").value, 10);
    const depotVal = parseInt($("inputDepot").value, 10);
    if (!Number.isFinite(capVal) || capVal < 1) {
      showAlert("Capacity must be a positive integer.");
      return;
    }
    if (!Number.isFinite(depotVal) || depotVal < 0) {
      showAlert("Depot node must be a non-negative integer.");
      return;
    }
    state.capacity = capVal;
    state.depot = depotVal;

    try {
      const plan = await apiPost("/api/plan", {
        parcels: state.parcels,
        edges: state.edges,
        capacity: state.capacity,
        depot: state.depot,
      });
      state.plan = plan;
      state.nodes = plan.nodes;
      state.edges = plan.edges;

      updateKpis();
      renderRouteSidebar();
      renderParcelsTable();
      renderDpTable();
      computeGraphLayout(true);
      drawGraph();
      if (state.activeTab === "analytics") {
        renderAllCharts();
      }
    } catch (err) {
      showAlert(err.message);
    }
  }

  async function loadBenchmarks() {
    try {
      state.benchmark = await apiGet("/api/benchmark");
      renderCorrectnessChecks();
      if (state.activeTab === "analytics") {
        renderAllCharts();
      }
    } catch (err) {
      console.warn("Benchmark load failed:", err);
    }
  }

  // ---------------------------------------------------------------------------
  // UI Updates: Header, KPIs, Sidebar
  // ---------------------------------------------------------------------------
  function updateDatasetButtons() {
    document.querySelectorAll("[data-dataset]").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.dataset === state.dataset);
    });
  }

  function updateViewModeButtons() {
    $("btnViewFull").classList.toggle("active", state.graphViewMode === "full");
    $("btnViewRoute").classList.toggle("active", state.graphViewMode === "route");
  }

  function updateKpis() {
    if (!state.plan) return;
    const s = state.plan.summary;
    const t = state.plan.timingsMs;
    $("kpiLoaded").textContent = `${s.loadedCount} / ${s.totalParcels}`;
    $("kpiLoadedSub").textContent = `${s.leftCount} left for next trip`;

    $("kpiWeight").textContent = `${s.totalWeight} / ${s.capacity} kg`;
    $("kpiUtilBar").style.width = `${Math.min(100, s.utilizationPct)}%`;
    $("kpiWeightSub").textContent = `${s.utilizationPct}% capacity used`;

    $("kpiScore").textContent = `${s.bestScore}`;
    $("kpiScoreSub").textContent = `Optimal 0/1 Knapsack value`;

    $("kpiDistance").textContent = `${formatDist(s.totalDistance)} km`;
    $("kpiDistanceSub").textContent = `${s.stopCount} stops \u2022 ${t.total.toFixed(2)} ms total`;
  }

  function formatDist(val) {
    return Number.isInteger(val) ? String(val) : val.toFixed(1);
  }

  function renderPathPills(container, nodes, depot) {
    container.innerHTML = "";
    const maxDisplay = 40;
    const truncated = nodes.length > maxDisplay;
    const list = truncated ? nodes.slice(0, 18).concat(["..."], nodes.slice(-10)) : nodes;

    list.forEach((n, idx) => {
      if (idx > 0) {
        const arr = document.createElement("span");
        arr.className = "path-arrow";
        arr.textContent = "\u2192";
        container.appendChild(arr);
      }
      const pill = document.createElement("span");
      pill.className = "node-pill" + (n === depot ? " depot" : "");
      pill.textContent = n === "..." ? "..." : String(n);
      container.appendChild(pill);
    });
  }

  function renderRouteSidebar() {
    if (!state.plan) return;
    const { route, timingsMs, chosenParcels, leftParcels, summary } = state.plan;

    $("timingBadge").textContent = `${timingsMs.total.toFixed(2)} ms`;
    renderPathPills($("stopOrderPills"), route.order, summary.depot);
    renderPathPills($("fullPathPills"), route.fullPath, summary.depot);

    $("stageTimingsBar").innerHTML = `
      <span>Sort: <strong>${timingsMs.sort.toFixed(2)} ms</strong></span>
      <span>Knapsack: <strong>${timingsMs.knapsack.toFixed(2)} ms</strong></span>
      <span>Dijkstra+NN: <strong>${timingsMs.route.toFixed(2)} ms</strong></span>
    `;

    // Delivery legs
    const legsList = $("legsList");
    legsList.innerHTML = "";
    if (!route.legs.length) {
      legsList.innerHTML = `<div class="mini-label">No delivery legs (0 parcels fit within ${summary.capacity} kg).</div>`;
    } else {
      route.legs.forEach((leg, idx) => {
        const card = document.createElement("div");
        card.className = "leg-item-card" + (state.selectedLegIndex === idx ? " active" : "");
        const delivered = leg.deliveredParcels.map((p) => p.id).join(", ");
        const subBadge = leg.isReturn
          ? "Return to Depot"
          : `Drop ${leg.deliveredParcels.length} parcel(s): ${delivered}`;

        card.innerHTML = `
          <div class="leg-top">
            <span>Leg ${leg.legIndex}: Node ${leg.from} &rarr; Node ${leg.to}</span>
            <span class="pill-mono">${formatDist(leg.distance)} km</span>
          </div>
          <div class="leg-path-sub">${subBadge} &bull; Road: ${leg.roadPath.join(" \u2192 ")}</div>
        `;
        card.addEventListener("click", () => {
          stopPlayback();
          state.selectedLegIndex = state.selectedLegIndex === idx ? null : idx;
          renderRouteSidebar();
          updatePlaybackStatusText();
          drawGraph();
        });
        legsList.appendChild(card);
      });
    }

    // Cargo split chips
    $("cargoSplitCount").textContent = `${chosenParcels.length} loaded / ${leftParcels.length} left`;
    const loadedEl = $("loadedChips");
    const leftEl = $("leftChips");
    loadedEl.innerHTML = "";
    leftEl.innerHTML = "";

    chosenParcels.slice(0, 80).forEach((p) => {
      const chip = document.createElement("span");
      chip.className = "chip loaded";
      chip.textContent = `${p.id} (${p.weight}kg \u2192 N${p.dest})`;
      loadedEl.appendChild(chip);
    });
    if (chosenParcels.length > 80) {
      const more = document.createElement("span");
      more.className = "chip loaded";
      more.textContent = `+${chosenParcels.length - 80} more`;
      loadedEl.appendChild(more);
    }

    leftParcels.slice(0, 60).forEach((p) => {
      const chip = document.createElement("span");
      chip.className = "chip";
      chip.textContent = `${p.id} (${p.weight}kg)`;
      leftEl.appendChild(chip);
    });
    if (leftParcels.length > 60) {
      const more = document.createElement("span");
      more.className = "chip";
      more.textContent = `+${leftParcels.length - 60} more`;
      leftEl.appendChild(more);
    }

    updatePlaybackStatusText();
  }

  // ---------------------------------------------------------------------------
  // Interactive Road Network Graph (Canvas + Force Layout + Route Playback)
  // ---------------------------------------------------------------------------
  function getVisibleGraphElements() {
    if (!state.plan || state.graphViewMode === "full") {
      return {
        nodeSet: new Set(state.nodes),
        edges: state.edges,
      };
    }
    // Route Subgraph: nodes on fullPath + direct 1-hop neighbors for context (capped if huge)
    const routeNodes = new Set(state.plan.route.fullPath);
    const visibleNodes = new Set(routeNodes);
    const addNeighbors = routeNodes.size <= 120;
    if (addNeighbors) {
      for (const e of state.edges) {
        if (routeNodes.has(e.u)) visibleNodes.add(e.v);
        if (routeNodes.has(e.v)) visibleNodes.add(e.u);
      }
    }
    const visibleEdges = state.edges.filter((e) => visibleNodes.has(e.u) && visibleNodes.has(e.v));
    return { nodeSet: visibleNodes, edges: visibleEdges };
  }

  function computeGraphLayout(resetPositions = true) {
    const { nodeSet, edges } = getVisibleGraphElements();
    const nodes = Array.from(nodeSet).sort((a, b) => a - b);
    const n = nodes.length;
    if (n === 0) return;

    const canvas = $("graphCanvas");
    const rect = canvas.getBoundingClientRect();
    const width = Math.max(rect.width || 800, 500);
    const height = Math.max(rect.height || 600, 460);

    // Build adjacency for connected layout
    const adj = new Map();
    nodes.forEach((id) => adj.set(id, []));
    edges.forEach((e) => {
      if (adj.has(e.u) && adj.has(e.v)) {
        adj.get(e.u).push(e.v);
        adj.get(e.v).push(e.u);
      }
    });

    if (resetPositions) {
      state.positions.clear();
    }

    // Seed positions deterministically using BFS radial rings from depot
    const pos = new Map();
    const distFromDepot = new Map();
    const startNode = nodeSet.has(state.depot) ? state.depot : nodes[0];
    const queue = [startNode];
    distFromDepot.set(startNode, 0);
    while (queue.length) {
      const cur = queue.shift();
      const d = distFromDepot.get(cur);
      for (const nxt of adj.get(cur) || []) {
        if (!distFromDepot.has(nxt)) {
          distFromDepot.set(nxt, d + 1);
          queue.push(nxt);
        }
      }
    }

    const spread = n <= 20 ? 220 : Math.min(900, Math.sqrt(n) * 46);
    nodes.forEach((id, idx) => {
      if (!resetPositions && state.positions.has(id)) {
        pos.set(id, { ...state.positions.get(id), vx: 0, vy: 0 });
        return;
      }
      if (id === startNode) {
        pos.set(id, { x: 0, y: 0, vx: 0, vy: 0 });
      } else {
        const ring = distFromDepot.get(id) || 2;
        const angle = idx * 2.399963229728653; // golden angle
        const r = (ring * spread) / Math.max(3, Math.sqrt(n) * 0.45);
        pos.set(id, {
          x: Math.cos(angle) * r,
          y: Math.sin(angle) * r,
          vx: 0,
          vy: 0,
        });
      }
    });

    // Force-directed iterations (fast & capped for large graphs)
    const area = (spread * 2) * (spread * 2);
    const k = Math.sqrt(area / Math.max(1, n));
    const iters = n <= 30 ? 220 : n <= 120 ? 120 : 45;
    let temp = spread * 0.25;

    for (let iter = 0; iter < iters; iter++) {
      // Repulsion
      if (n <= 180) {
        for (let i = 0; i < n; i++) {
          const u = pos.get(nodes[i]);
          for (let j = i + 1; j < n; j++) {
            const v = pos.get(nodes[j]);
            let dx = u.x - v.x;
            let dy = u.y - v.y;
            let d2 = dx * dx + dy * dy;
            if (d2 < 0.01) { dx = 0.5; dy = 0.5; d2 = 0.5; }
            const d = Math.sqrt(d2);
            const force = (k * k) / d;
            const fx = (dx / d) * force;
            const fy = (dy / d) * force;
            u.vx += fx; u.vy += fy;
            v.vx -= fx; v.vy -= fy;
          }
        }
      } else {
        // Sampled repulsion for 500+ node networks so layout completes in <50ms
        const sampleCount = 32;
        for (let i = 0; i < n; i++) {
          const u = pos.get(nodes[i]);
          for (let s = 1; s <= sampleCount; s++) {
            const j = (i + s * 17) % n;
            if (j === i) continue;
            const v = pos.get(nodes[j]);
            let dx = u.x - v.x;
            let dy = u.y - v.y;
            let d2 = dx * dx + dy * dy;
            if (d2 < 1) { dx = 1; dy = 1; d2 = 2; }
            const d = Math.sqrt(d2);
            const force = ((k * k) / d) * (n / sampleCount) * 0.25;
            u.vx += (dx / d) * force;
            u.vy += (dy / d) * force;
          }
        }
      }

      // Edge attraction
      for (const e of edges) {
        const u = pos.get(e.u);
        const v = pos.get(e.v);
        if (!u || !v) continue;
        const dx = v.x - u.x;
        const dy = v.y - u.y;
        const d = Math.max(0.1, Math.sqrt(dx * dx + dy * dy));
        const ideal = n <= 30 ? k * (0.65 + e.distance * 0.08) : k;
        const force = (d * d) / ideal;
        const fx = (dx / d) * force;
        const fy = (dy / d) * force;
        u.vx += fx; u.vy += fy;
        v.vx -= fx; v.vy -= fy;
      }

      // Gravity toward center + temperature clamping
      for (const id of nodes) {
        const u = pos.get(id);
        u.vx -= u.x * 0.03;
        u.vy -= u.y * 0.03;
        const disp = Math.sqrt(u.vx * u.vx + u.vy * u.vy);
        if (disp > 0) {
          const capped = Math.min(disp, temp);
          u.x += (u.vx / disp) * capped;
          u.y += (u.vy / disp) * capped;
        }
        u.vx = 0;
        u.vy = 0;
      }
      temp *= 0.96;
    }

    nodes.forEach((id) => {
      const p = pos.get(id);
      state.positions.set(id, { x: p.x, y: p.y });
    });

    fitGraphToView(width, height);
  }

  function fitGraphToView(optW, optH) {
    const { nodeSet } = getVisibleGraphElements();
    if (nodeSet.size === 0) return;

    const canvas = $("graphCanvas");
    const rect = canvas.getBoundingClientRect();
    const width = optW || Math.max(rect.width || 800, 400);
    const height = optH || Math.max(rect.height || 600, 350);

    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    nodeSet.forEach((id) => {
      const p = state.positions.get(id);
      if (!p) return;
      minX = Math.min(minX, p.x);
      maxX = Math.max(maxX, p.x);
      minY = Math.min(minY, p.y);
      maxY = Math.max(maxY, p.y);
    });

    const spanX = Math.max(40, maxX - minX);
    const spanY = Math.max(40, maxY - minY);
    const padX = 140;
    const padY = 140;
    const scale = Math.min((width - padX) / spanX, (height - padY) / spanY, 2.2);

    state.camera.scale = Math.max(0.15, scale);
    state.camera.x = width / 2 - ((minX + maxX) / 2) * state.camera.scale;
    state.camera.y = height / 2 - ((minY + maxY) / 2) * state.camera.scale;
  }

  function worldToScreen(wx, wy) {
    return {
      x: wx * state.camera.scale + state.camera.x,
      y: wy * state.camera.scale + state.camera.y,
    };
  }

  function screenToWorld(sx, sy) {
    return {
      x: (sx - state.camera.x) / state.camera.scale,
      y: (sy - state.camera.y) / state.camera.scale,
    };
  }

  function drawArrowHead(ctx, x1, y1, x2, y2, color, size = 7) {
    const angle = Math.atan2(y2 - y1, x2 - x1);
    const mx = x1 + (x2 - x1) * 0.56;
    const my = y1 + (y2 - y1) * 0.56;
    ctx.save();
    ctx.translate(mx, my);
    ctx.rotate(angle);
    ctx.beginPath();
    ctx.moveTo(size, 0);
    ctx.lineTo(-size * 0.8, size * 0.55);
    ctx.lineTo(-size * 0.8, -size * 0.55);
    ctx.closePath();
    ctx.fillStyle = color;
    ctx.fill();
    ctx.restore();
  }

  function drawGraph() {
    const canvas = $("graphCanvas");
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return;

    const dpr = window.devicePixelRatio || 1;
    const w = Math.round(rect.width * dpr);
    const h = Math.round(rect.height * dpr);
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }

    const ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, rect.width, rect.height);

    const { nodeSet, edges } = getVisibleGraphElements();
    const showWeights = $("chkEdgeWeights").checked;
    const showLabels = $("chkNodeLabels").checked;
    const isDense = nodeSet.size > 100;

    // Classify node roles
    const stopOrderMap = new Map(); // nodeId -> [1, 2, ...]
    const transitSet = new Set();
    if (state.plan) {
      const order = state.plan.route.order;
      for (let i = 1; i < order.length - 1; i++) {
        stopOrderMap.set(order[i], i);
      }
      state.plan.route.fullPath.forEach((n) => {
        if (n !== state.depot && !stopOrderMap.has(n)) {
          transitSet.add(n);
        }
      });
    }

    // 1. Draw base road edges
    ctx.lineWidth = isDense ? 0.9 : 1.6;
    ctx.strokeStyle = isDense ? "#e2e8f0" : "#cbd5e1";
    edges.forEach((e) => {
      const p1 = state.positions.get(e.u);
      const p2 = state.positions.get(e.v);
      if (!p1 || !p2) return;
      const s1 = worldToScreen(p1.x, p1.y);
      const s2 = worldToScreen(p2.x, p2.y);

      const isHovered = state.hoverEdge && state.hoverEdge.u === e.u && state.hoverEdge.v === e.v;
      if (isHovered) {
        ctx.save();
        ctx.strokeStyle = "#f59e0b";
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.moveTo(s1.x, s1.y);
        ctx.lineTo(s2.x, s2.y);
        ctx.stroke();
        ctx.restore();
      } else {
        ctx.beginPath();
        ctx.moveTo(s1.x, s1.y);
        ctx.lineTo(s2.x, s2.y);
        ctx.stroke();
      }
    });

    // Edge weight pills (drawn for small/medium graphs or route edges)
    if (showWeights && edges.length <= 160) {
      ctx.font = "600 10.5px JetBrains Mono, Consolas, monospace";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      edges.forEach((e) => {
        const p1 = state.positions.get(e.u);
        const p2 = state.positions.get(e.v);
        if (!p1 || !p2) return;
        const s1 = worldToScreen(p1.x, p1.y);
        const s2 = worldToScreen(p2.x, p2.y);
        const mx = (s1.x + s2.x) / 2;
        const my = (s1.y + s2.y) / 2;
        const label = formatDist(e.distance);
        const tw = ctx.measureText(label).width + 8;
        ctx.fillStyle = "rgba(255,255,255,0.88)";
        ctx.fillRect(mx - tw / 2, my - 8, tw, 16);
        ctx.fillStyle = "#64748b";
        ctx.fillText(label, mx, my);
      });
    }

    // 2. Draw planned route legs
    if (state.plan && state.plan.route.legs.length) {
      const legs = state.plan.route.legs;
      const focusedLegIdx = state.playback.playing ? state.playback.legIndex : state.selectedLegIndex;

      legs.forEach((leg, idx) => {
        const isFocused = focusedLegIdx === null || focusedLegIdx === idx;
        const color = isFocused ? (leg.isReturn ? "#0284c7" : "#4f46e5") : "rgba(79, 70, 229, 0.16)";
        const width = isFocused ? (isDense ? 2.4 : 3.6) : 2.0;

        for (let k = 0; k < leg.roadPath.length - 1; k++) {
          const u = leg.roadPath[k];
          const v = leg.roadPath[k + 1];
          const p1 = state.positions.get(u);
          const p2 = state.positions.get(v);
          if (!p1 || !p2) continue;
          const s1 = worldToScreen(p1.x, p1.y);
          const s2 = worldToScreen(p2.x, p2.y);

          ctx.save();
          ctx.strokeStyle = color;
          ctx.lineWidth = width;
          if (leg.isReturn && isFocused) {
            ctx.setLineDash([7, 5]);
          }
          ctx.beginPath();
          ctx.moveTo(s1.x, s1.y);
          ctx.lineTo(s2.x, s2.y);
          ctx.stroke();
          ctx.restore();

          if (isFocused) {
            drawArrowHead(ctx, s1.x, s1.y, s2.x, s2.y, color, isDense ? 5.5 : 7);
          }
        }
      });
    }

    // 3. Draw nodes
    const baseRadius = isDense ? 4.5 : 14;
    nodeSet.forEach((id) => {
      const p = state.positions.get(id);
      if (!p) return;
      const s = worldToScreen(p.x, p.y);
      const isDepot = id === state.depot;
      const stopIdx = stopOrderMap.get(id);
      const isStop = stopIdx !== undefined;
      const isTransit = transitSet.has(id);
      const isHovered = state.hoverNode === id;

      let r = baseRadius;
      if (isDepot) r = isDense ? 9 : 18;
      else if (isStop) r = isDense ? 7 : 15;
      else if (isTransit) r = isDense ? 5.5 : 12;
      if (isHovered) r += 3;

      let fill = "#e2e8f0";
      let stroke = "#64748b";
      let textCol = "#0f172a";

      if (isDepot) {
        fill = "#f59e0b";
        stroke = "#92400e";
        textCol = "#ffffff";
      } else if (isStop) {
        fill = "#10b981";
        stroke = "#065f46";
        textCol = "#ffffff";
      } else if (isTransit) {
        fill = "#0ea5e9";
        stroke = "#075985";
        textCol = "#ffffff";
      }

      ctx.beginPath();
      ctx.arc(s.x, s.y, r, 0, Math.PI * 2);
      ctx.fillStyle = fill;
      ctx.fill();
      ctx.lineWidth = isHovered ? 3 : 2;
      ctx.strokeStyle = stroke;
      ctx.stroke();

      // Node label
      if (showLabels || isDepot || isStop || isHovered) {
        ctx.font = `700 ${isDense ? 10 : 11.5}px JetBrains Mono, Consolas, monospace`;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        if (isDense && !isHovered) {
          if (isDepot || isStop) {
            ctx.fillStyle = "#0f172a";
            ctx.fillText(String(id), s.x, s.y - r - 7);
          }
        } else {
          ctx.fillStyle = textCol;
          ctx.fillText(String(id), s.x, s.y);
        }
      }

      // Stop order badge (#1, #2...)
      if (isStop && (!isDense || isHovered)) {
        const bx = s.x + r * 0.78;
        const by = s.y - r * 0.78;
        ctx.beginPath();
        ctx.arc(bx, by, 8.5, 0, Math.PI * 2);
        ctx.fillStyle = "#4f46e5";
        ctx.fill();
        ctx.font = "700 9.5px JetBrains Mono, Consolas, monospace";
        ctx.fillStyle = "#ffffff";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(String(stopIdx), bx, by);
      }
    });

    // 4. Draw moving van marker during playback
    if (state.playback.playing && state.plan && state.plan.route.legs.length) {
      const leg = state.plan.route.legs[state.playback.legIndex];
      if (leg && leg.roadPath.length >= 2) {
        const pts = leg.roadPath
          .map((nid) => state.positions.get(nid))
          .filter(Boolean)
          .map((p) => worldToScreen(p.x, p.y));
        if (pts.length >= 2) {
          const posVan = interpolatePolyline(pts, state.playback.progress);
          ctx.save();
          ctx.beginPath();
          ctx.arc(posVan.x, posVan.y, 13, 0, Math.PI * 2);
          ctx.fillStyle = "rgba(79, 70, 229, 0.22)";
          ctx.fill();

          ctx.beginPath();
          ctx.arc(posVan.x, posVan.y, 7.5, 0, Math.PI * 2);
          ctx.fillStyle = "#4f46e5";
          ctx.fill();
          ctx.lineWidth = 2.5;
          ctx.strokeStyle = "#ffffff";
          ctx.stroke();
          ctx.restore();
        }
      }
    }
  }

  function interpolatePolyline(pts, t) {
    const segLens = [];
    let total = 0;
    for (let i = 0; i < pts.length - 1; i++) {
      const len = Math.hypot(pts[i + 1].x - pts[i].x, pts[i + 1].y - pts[i].y);
      segLens.push(len);
      total += len;
    }
    if (total === 0) return pts[0];
    let target = Math.max(0, Math.min(1, t)) * total;
    for (let i = 0; i < segLens.length; i++) {
      if (target <= segLens[i] || i === segLens.length - 1) {
        const ratio = segLens[i] === 0 ? 0 : target / segLens[i];
        return {
          x: pts[i].x + (pts[i + 1].x - pts[i].x) * ratio,
          y: pts[i].y + (pts[i + 1].y - pts[i].y) * ratio,
        };
      }
      target -= segLens[i];
    }
    return pts[pts.length - 1];
  }

  // Canvas mouse interaction (hover, drag node, pan, wheel zoom)
  function initGraphEvents() {
    const canvas = $("graphCanvas");

    function hitTestNode(sx, sy) {
      const { nodeSet } = getVisibleGraphElements();
      const hitRadius = nodeSet.size > 100 ? 10 : 18;
      let best = null;
      let bestDist = hitRadius;
      nodeSet.forEach((id) => {
        const p = state.positions.get(id);
        if (!p) return;
        const s = worldToScreen(p.x, p.y);
        const d = Math.hypot(sx - s.x, sy - s.y);
        if (d < bestDist) {
          bestDist = d;
          best = id;
        }
      });
      return best;
    }

    function hitTestEdge(sx, sy) {
      const { edges } = getVisibleGraphElements();
      if (edges.length > 400) return null;
      let best = null;
      let bestDist = 7;
      for (const e of edges) {
        const p1 = state.positions.get(e.u);
        const p2 = state.positions.get(e.v);
        if (!p1 || !p2) continue;
        const s1 = worldToScreen(p1.x, p1.y);
        const s2 = worldToScreen(p2.x, p2.y);
        const d = pointToSegmentDist(sx, sy, s1.x, s1.y, s2.x, s2.y);
        if (d < bestDist) {
          bestDist = d;
          best = e;
        }
      }
      return best;
    }

    canvas.addEventListener("mousedown", (ev) => {
      const rect = canvas.getBoundingClientRect();
      const sx = ev.clientX - rect.left;
      const sy = ev.clientY - rect.top;
      const hit = hitTestNode(sx, sy);
      if (hit !== null) {
        state.dragNode = hit;
      } else {
        state.panning = true;
        state.panStart = { x: ev.clientX, y: ev.clientY, camX: state.camera.x, camY: state.camera.y };
      }
    });

    window.addEventListener("mousemove", (ev) => {
      const rect = canvas.getBoundingClientRect();
      const sx = ev.clientX - rect.left;
      const sy = ev.clientY - rect.top;

      if (state.dragNode !== null) {
        const w = screenToWorld(sx, sy);
        state.positions.set(state.dragNode, { x: w.x, y: w.y });
        drawGraph();
        return;
      }
      if (state.panning) {
        state.camera.x = state.panStart.camX + (ev.clientX - state.panStart.x);
        state.camera.y = state.panStart.camY + (ev.clientY - state.panStart.y);
        drawGraph();
        return;
      }

      if (ev.target !== canvas) {
        $("graphTooltip").classList.add("hidden");
        return;
      }

      const nodeHit = hitTestNode(sx, sy);
      const edgeHit = nodeHit === null ? hitTestEdge(sx, sy) : null;
      const changed = nodeHit !== state.hoverNode || edgeHit !== state.hoverEdge;
      state.hoverNode = nodeHit;
      state.hoverEdge = edgeHit;
      if (changed) drawGraph();

      updateGraphTooltip(sx, sy, nodeHit, edgeHit);
    });

    window.addEventListener("mouseup", () => {
      state.dragNode = null;
      state.panning = false;
    });

    canvas.addEventListener("mouseleave", () => {
      if (state.hoverNode !== null || state.hoverEdge !== null) {
        state.hoverNode = null;
        state.hoverEdge = null;
        $("graphTooltip").classList.add("hidden");
        drawGraph();
      }
    });

    canvas.addEventListener("wheel", (ev) => {
      ev.preventDefault();
      const rect = canvas.getBoundingClientRect();
      const sx = ev.clientX - rect.left;
      const sy = ev.clientY - rect.top;
      const factor = ev.deltaY < 0 ? 1.12 : 0.89;
      zoomAt(sx, sy, factor);
    }, { passive: false });
  }

  function zoomAt(sx, sy, factor) {
    const newScale = Math.max(0.12, Math.min(6, state.camera.scale * factor));
    const ratio = newScale / state.camera.scale;
    state.camera.x = sx - (sx - state.camera.x) * ratio;
    state.camera.y = sy - (sy - state.camera.y) * ratio;
    state.camera.scale = newScale;
    drawGraph();
  }

  function pointToSegmentDist(px, py, x1, y1, x2, y2) {
    const dx = x2 - x1;
    const dy = y2 - y1;
    const len2 = dx * dx + dy * dy;
    if (len2 === 0) return Math.hypot(px - x1, py - y1);
    const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / len2));
    return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
  }

  function updateGraphTooltip(sx, sy, nodeId, edge) {
    const tip = $("graphTooltip");
    if (nodeId === null && !edge) {
      tip.classList.add("hidden");
      return;
    }

    if (nodeId !== null) {
      const parcelsAtNode = state.plan
        ? state.plan.sortedParcels.filter((p) => p.dest === nodeId)
        : state.parcels.filter((p) => p.dest === nodeId);
      const loadedHere = parcelsAtNode.filter((p) => p.selected);
      const leftHere = parcelsAtNode.filter((p) => !p.selected);

      let role = "Road Node";
      if (nodeId === state.depot) role = "Depot (Start / End)";
      else if (loadedHere.length > 0) role = "Delivery Stop";

      let html = `<strong>Node ${nodeId}</strong> &middot; ${role}`;
      if (loadedHere.length) {
        html += `<br/>Loaded: ${loadedHere.map((p) => `${p.id} (${p.weight}kg, sc=${p.score})`).join(", ")}`;
      }
      if (leftHere.length) {
        html += `<br/>Deferred: ${leftHere.map((p) => p.id).join(", ")}`;
      }
      tip.innerHTML = html;
    } else if (edge) {
      tip.innerHTML = `<strong>Road ${edge.u} &harr; ${edge.v}</strong><br/>Distance: ${formatDist(edge.distance)} km`;
    }

    tip.style.left = `${Math.min(sx + 14, $("graphCanvas").clientWidth - 220)}px`;
    tip.style.top = `${Math.max(12, sy - 10)}px`;
    tip.classList.remove("hidden");
  }

  // Playback Controls
  function updatePlaybackStatusText() {
    const el = $("playbackStatus");
    if (!state.plan || !state.plan.route.legs.length) {
      el.textContent = "No active delivery legs";
      return;
    }
    const legs = state.plan.route.legs;
    if (state.playback.playing) {
      const leg = legs[state.playback.legIndex];
      el.textContent = `Playing Leg ${leg.legIndex}/${legs.length}: ${leg.from} \u2192 ${leg.to} (${formatDist(leg.distance)} km)`;
    } else if (state.selectedLegIndex !== null) {
      const leg = legs[state.selectedLegIndex];
      el.textContent = `Leg ${leg.legIndex}/${legs.length}: Node ${leg.from} \u2192 Node ${leg.to} (${formatDist(leg.distance)} km)`;
    } else {
      el.textContent = `Full tour (${legs.length} legs, ${formatDist(state.plan.route.totalDistance)} km)`;
    }
  }

  function startPlayback() {
    if (!state.plan || !state.plan.route.legs.length) return;
    state.playback.playing = true;
    state.playback.legIndex = state.selectedLegIndex !== null ? state.selectedLegIndex : 0;
    state.playback.progress = 0;
    state.playback.lastTs = performance.now();
    $("btnPlayPause").textContent = "Pause";

    const step = (ts) => {
      if (!state.playback.playing) return;
      const dt = Math.min(0.1, (ts - state.playback.lastTs) / 1000);
      state.playback.lastTs = ts;
      state.playback.progress += dt * 0.65 * state.playback.speed;
      if (state.playback.progress >= 1) {
        state.playback.progress = 0;
        state.playback.legIndex += 1;
        if (state.playback.legIndex >= state.plan.route.legs.length) {
          stopPlayback();
          return;
        }
        renderRouteSidebar();
      }
      updatePlaybackStatusText();
      drawGraph();
      state.playback.rafId = requestAnimationFrame(step);
    };
    state.playback.rafId = requestAnimationFrame(step);
  }

  function stopPlayback() {
    state.playback.playing = false;
    if (state.playback.rafId) {
      cancelAnimationFrame(state.playback.rafId);
      state.playback.rafId = null;
    }
    $("btnPlayPause").textContent = "Play Route";
    updatePlaybackStatusText();
    drawGraph();
  }

  // ---------------------------------------------------------------------------
  // Tab 2: Merge-Sorted Parcels Table & 0/1 Knapsack DP Heatmap
  // ---------------------------------------------------------------------------
  function renderParcelsTable() {
    if (!state.plan) return;
    const query = $("parcelSearch").value.trim().toLowerCase();
    const statusFilter = $("parcelStatusFilter").value;
    const tbody = $("parcelsTableBody");
    tbody.innerHTML = "";

    const rows = state.plan.sortedParcels.filter((p) => {
      if (statusFilter === "selected" && !p.selected) return false;
      if (statusFilter === "left" && p.selected) return false;
      if (query) {
        const matchId = p.id.toLowerCase().includes(query);
        const matchNode = String(p.dest).includes(query);
        if (!matchId && !matchNode) return false;
      }
      return true;
    });

    const displayLimit = 250;
    rows.slice(0, displayLimit).forEach((p) => {
      const tr = document.createElement("tr");
      if (p.selected) tr.className = "row-loaded";
      tr.innerHTML = `
        <td>${p.rank}</td>
        <td><strong>${p.id}</strong></td>
        <td>${p.weight} kg</td>
        <td>${p.priority}</td>
        <td>${p.deadline} h</td>
        <td title="${p.priority} + ${p.urgencyBonus} urgency">${p.score} <span style="color:#64748b">(${p.priority}+${p.urgencyBonus})</span></td>
        <td>Node ${p.dest}</td>
        <td><span class="badge ${p.selected ? "badge-pass" : "badge-skip"}">${p.selected ? "Loaded" : "Left"}</span></td>
      `;
      tbody.appendChild(tr);
    });

    if (rows.length > displayLimit) {
      const tr = document.createElement("tr");
      tr.innerHTML = `<td colspan="8" style="text-align:center;color:#64748b;">Showing first ${displayLimit} of ${rows.length} matching parcels.</td>`;
      tbody.appendChild(tr);
    }
  }

  function renderDpTable() {
    const container = $("dpContainer");
    const inspector = $("dpInspector");
    if (!state.plan || !state.plan.dpTable) return;

    const dpInfo = state.plan.dpTable;
    if (!dpInfo.included) {
      container.innerHTML = `<div class="dp-empty-note">${dpInfo.reason}</div>`;
      inspector.textContent = "DP table hidden for large matrix";
      return;
    }

    const rows = dpInfo.rows;
    const maxVal = Math.max(1, state.plan.summary.bestScore);
    const traceMap = new Map();
    dpInfo.trace.forEach((t) => traceMap.set(`${t.i}:${t.w}`, t.decision));

    const cap = rows[0].values.length - 1;
    const table = document.createElement("table");
    table.className = "dp-table";

    const thead = document.createElement("thead");
    const headRow = document.createElement("tr");
    headRow.innerHTML = `<th class="row-hdr">Parcel \\ W</th>`;
    for (let w = 0; w <= cap; w++) {
      const th = document.createElement("th");
      th.textContent = String(w);
      headRow.appendChild(th);
    }
    thead.appendChild(headRow);
    table.appendChild(thead);

    const tbody = document.createElement("tbody");
    rows.forEach((row) => {
      const tr = document.createElement("tr");
      const rh = document.createElement("th");
      rh.className = "row-hdr";
      rh.textContent = row.label;
      tr.appendChild(rh);

      row.values.forEach((val, w) => {
        const td = document.createElement("td");
        td.textContent = String(val);
        const alpha = (val / maxVal) * 0.28;
        if (val > 0) td.style.backgroundColor = `rgba(79, 70, 229, ${alpha.toFixed(3)})`;

        const decision = traceMap.get(`${row.i}:${w}`);
        if (decision) {
          td.classList.add("dp-trace");
          if (decision === "take") td.classList.add("dp-take");
        }

        td.addEventListener("mouseenter", () => {
          if (row.i === 0) {
            inspector.textContent = `dp[0][${w}] = 0 (base case: no parcels considered)`;
            return;
          }
          const prevSkip = rows[row.i - 1].values[w];
          if (row.weight <= w) {
            const prevTake = rows[row.i - 1].values[w - row.weight];
            const takeTotal = prevTake + row.score;
            const picked = takeTotal > prevSkip ? "TAKE" : "SKIP";
            inspector.textContent =
              `dp[${row.label}][${w}] = ${val} = max(skip=${prevSkip}, take=${prevTake}+${row.score}=${takeTotal}) -> ${picked}`;
          } else {
            inspector.textContent =
              `dp[${row.label}][${w}] = ${val} = skip=${prevSkip} (weight ${row.weight}kg > ${w}kg)`;
          }
        });

        tr.appendChild(td);
      });
      tbody.appendChild(tr);
    });
    table.appendChild(tbody);
    container.innerHTML = "";
    container.appendChild(table);
  }

  // ---------------------------------------------------------------------------
  // Tab 3: Analytics & Benchmark Charts (Crisp HiDPI Canvas Charts)
  // ---------------------------------------------------------------------------
  function setupChartCanvas(canvasId) {
    const canvas = $(canvasId);
    const rect = canvas.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const width = Math.max(rect.width || 480, 320);
    const height = Math.max(rect.height || 260, 220);
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    const ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    return { ctx, width, height };
  }

  function renderAllCharts() {
    renderParcelScoresChart();
    renderStageRuntimeChart();
    renderSortingScaleChart();
    renderAlgoScaleChart();
  }

  function renderParcelScoresChart() {
    if (!state.plan) return;
    const { ctx, width, height } = setupChartCanvas("chartParcelScores");
    const items = state.plan.sortedParcels.slice(0, 24);
    const pad = { top: 28, right: 16, bottom: 42, left: 42 };
    const cw = width - pad.left - pad.right;
    const ch = height - pad.top - pad.bottom;
    const maxScore = Math.max(10, ...items.map((p) => p.score));

    // Gridlines
    ctx.strokeStyle = "#e2e8f0";
    ctx.fillStyle = "#64748b";
    ctx.font = "11px JetBrains Mono, monospace";
    ctx.textAlign = "right";
    ctx.textBaseline = "middle";
    for (let g = 0; g <= 4; g++) {
      const y = pad.top + ch - (ch * g) / 4;
      const val = Math.round((maxScore * g) / 4);
      ctx.beginPath();
      ctx.moveTo(pad.left, y);
      ctx.lineTo(pad.left + cw, y);
      ctx.stroke();
      ctx.fillText(String(val), pad.left - 6, y);
    }

    const slotW = cw / Math.max(1, items.length);
    const barW = Math.max(6, Math.min(26, slotW * 0.68));
    items.forEach((p, idx) => {
      const x = pad.left + idx * slotW + (slotW - barW) / 2;
      const prioH = (p.priority / maxScore) * ch;
      const urgH = (p.urgencyBonus / maxScore) * ch;
      const yBase = pad.top + ch;

      ctx.fillStyle = p.selected ? "#059669" : "#94a3b8";
      ctx.fillRect(x, yBase - prioH, barW, prioH);

      ctx.fillStyle = p.selected ? "#34d399" : "#cbd5e1";
      ctx.fillRect(x, yBase - prioH - urgH, barW, urgH);

      ctx.fillStyle = "#475569";
      ctx.font = "10px JetBrains Mono, monospace";
      ctx.textAlign = "center";
      ctx.fillText(p.id, x + barW / 2, yBase + 13);
    });

    // Legend
    ctx.font = "11px Inter, sans-serif";
    ctx.textAlign = "left";
    ctx.fillStyle = "#059669"; ctx.fillRect(pad.left, 8, 10, 10);
    ctx.fillStyle = "#0f172a"; ctx.fillText("Loaded (Priority + Urgency)", pad.left + 14, 13);
    ctx.fillStyle = "#94a3b8"; ctx.fillRect(pad.left + 195, 8, 10, 10);
    ctx.fillStyle = "#0f172a"; ctx.fillText("Left Behind", pad.left + 209, 13);
  }

  function renderStageRuntimeChart() {
    const { ctx, width, height } = setupChartCanvas("chartStageRuntime");
    const pad = { top: 30, right: 16, bottom: 38, left: 48 };
    const cw = width - pad.left - pad.right;
    const ch = height - pad.top - pad.bottom;

    const series = [];
    if (state.plan) {
      series.push({
        label: "Current Run",
        color: "#4f46e5",
        vals: [state.plan.timingsMs.sort, state.plan.timingsMs.knapsack, state.plan.timingsMs.route],
      });
    }
    if (state.benchmark && state.benchmark.available && state.benchmark.pipeline.length) {
      const cols = ["#10b981", "#f59e0b"];
      state.benchmark.pipeline.forEach((p, idx) => {
        series.push({
          label: idx === 0 ? "Small Bench" : "Large Bench",
          color: cols[idx % cols.length],
          vals: [p.sortMs, p.knapsackMs, p.routeMs],
        });
      });
    }

    const stages = ["Merge Sort", "Knapsack DP", "Dijkstra + NN"];
    const maxVal = Math.max(0.1, ...series.flatMap((s) => s.vals));
    const logMax = Math.log10(maxVal + 1);

    ctx.strokeStyle = "#e2e8f0";
    ctx.fillStyle = "#64748b";
    ctx.font = "10.5px JetBrains Mono, monospace";
    ctx.textAlign = "right";
    ctx.textBaseline = "middle";
    for (let g = 0; g <= 4; g++) {
      const y = pad.top + ch - (ch * g) / 4;
      const v = Math.pow(10, (logMax * g) / 4) - 1;
      ctx.beginPath(); ctx.moveTo(pad.left, y); ctx.lineTo(pad.left + cw, y); ctx.stroke();
      ctx.fillText(`${v < 1 ? v.toFixed(2) : v.toFixed(0)}ms`, pad.left - 5, y);
    }

    const groupW = cw / 3;
    const barW = Math.min(26, (groupW * 0.7) / Math.max(1, series.length));
    stages.forEach((st, sIdx) => {
      const gx = pad.left + sIdx * groupW + groupW / 2;
      const totalBarSpan = series.length * barW + (series.length - 1) * 4;
      series.forEach((ser, serIdx) => {
        const val = ser.vals[sIdx];
        const barH = (Math.log10(val + 1) / Math.max(0.01, logMax)) * ch;
        const x = gx - totalBarSpan / 2 + serIdx * (barW + 4);
        const y = pad.top + ch - barH;
        ctx.fillStyle = ser.color;
        ctx.fillRect(x, y, barW, barH);
      });
      ctx.fillStyle = "#334155";
      ctx.font = "600 11.5px Inter, sans-serif";
      ctx.textAlign = "center";
      ctx.fillText(st, gx, pad.top + ch + 18);
    });

    // Legend
    ctx.font = "11px Inter, sans-serif";
    ctx.textAlign = "left";
    let lx = pad.left;
    series.forEach((ser) => {
      ctx.fillStyle = ser.color;
      ctx.fillRect(lx, 8, 10, 10);
      ctx.fillStyle = "#0f172a";
      ctx.fillText(ser.label, lx + 14, 13);
      lx += ctx.measureText(ser.label).width + 28;
    });
  }

  function drawLineSeriesChart(canvasId, xLabels, datasets, yUnit = "ms") {
    const { ctx, width, height } = setupChartCanvas(canvasId);
    const pad = { top: 30, right: 20, bottom: 38, left: 52 };
    const cw = width - pad.left - pad.right;
    const ch = height - pad.top - pad.bottom;

    const allVals = datasets.flatMap((d) => d.values);
    const maxY = Math.max(1, ...allVals);

    ctx.strokeStyle = "#e2e8f0";
    ctx.fillStyle = "#64748b";
    ctx.font = "10.5px JetBrains Mono, monospace";
    ctx.textAlign = "right";
    ctx.textBaseline = "middle";
    for (let g = 0; g <= 4; g++) {
      const y = pad.top + ch - (ch * g) / 4;
      const v = (maxY * g) / 4;
      ctx.beginPath(); ctx.moveTo(pad.left, y); ctx.lineTo(pad.left + cw, y); ctx.stroke();
      ctx.fillText(`${v >= 100 ? v.toFixed(0) : v.toFixed(1)}${yUnit}`, pad.left - 6, y);
    }

    const n = xLabels.length;
    xLabels.forEach((lbl, idx) => {
      const x = pad.left + (n === 1 ? cw / 2 : (idx / (n - 1)) * cw);
      ctx.fillStyle = "#475569";
      ctx.textAlign = "center";
      ctx.fillText(String(lbl), x, pad.top + ch + 18);
    });

    datasets.forEach((ds) => {
      ctx.strokeStyle = ds.color;
      ctx.lineWidth = 2.4;
      ctx.beginPath();
      ds.values.forEach((v, idx) => {
        const x = pad.left + (n === 1 ? cw / 2 : (idx / (n - 1)) * cw);
        const y = pad.top + ch - (v / maxY) * ch;
        if (idx === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      ctx.stroke();

      ds.values.forEach((v, idx) => {
        const x = pad.left + (n === 1 ? cw / 2 : (idx / (n - 1)) * cw);
        const y = pad.top + ch - (v / maxY) * ch;
        ctx.beginPath();
        ctx.arc(x, y, 4, 0, Math.PI * 2);
        ctx.fillStyle = ds.color;
        ctx.fill();
        ctx.strokeStyle = "#ffffff";
        ctx.lineWidth = 1.5;
        ctx.stroke();
      });
    });

    // Legend
    ctx.font = "11px Inter, sans-serif";
    ctx.textAlign = "left";
    let lx = pad.left;
    datasets.forEach((ds) => {
      ctx.fillStyle = ds.color;
      ctx.fillRect(lx, 8, 12, 4);
      ctx.fillStyle = "#0f172a";
      ctx.fillText(ds.label, lx + 16, 11);
      lx += ctx.measureText(ds.label).width + 30;
    });
  }

  function renderSortingScaleChart() {
    if (!state.benchmark || !state.benchmark.available) return;
    const rows = state.benchmark.sorting;
    if (!rows.length) return;
    drawLineSeriesChart(
      "chartSortingScale",
      rows.map((r) => `n=${r.n}`),
      [
        { label: "Insertion O(n\u00b2)", color: "#e11d48", values: rows.map((r) => r.insertionMs) },
        { label: "Merge O(n log n)", color: "#4f46e5", values: rows.map((r) => r.mergeMs) },
        { label: "Timsort", color: "#059669", values: rows.map((r) => r.builtinMs) },
      ]
    );
  }

  function renderAlgoScaleChart() {
    if (!state.benchmark || !state.benchmark.available) return;
    const mode = state.activeScaleChart;
    if (mode === "knapsack" && state.benchmark.knapsack.length) {
      const rows = state.benchmark.knapsack;
      drawLineSeriesChart(
        "chartAlgoScale",
        rows.map((r) => r.label),
        [{ label: "Knapsack DP O(n\u00b7W)", color: "#d97706", values: rows.map((r) => r.timeMs) }]
      );
    } else if (mode === "dijkstra" && state.benchmark.dijkstra.length) {
      const rows = state.benchmark.dijkstra;
      drawLineSeriesChart(
        "chartAlgoScale",
        rows.map((r) => `V=${r.v}`),
        [{ label: "Dijkstra O((V+E) log V)", color: "#0284c7", values: rows.map((r) => r.timeMs) }]
      );
    } else if (mode === "tsp" && state.benchmark.tsp.length) {
      const rows = state.benchmark.tsp;
      drawLineSeriesChart(
        "chartAlgoScale",
        rows.map((r) => `k=${r.k}`),
        [{ label: "NN-TSP (k+1 Dijkstra)", color: "#059669", values: rows.map((r) => r.timeMs) }]
      );
    }
  }

  function renderCorrectnessChecks() {
    const el = $("correctnessChecks");
    if (!state.benchmark || !state.benchmark.available) {
      el.innerHTML = `<div class="mini-label">Run <code>python benchmark.py</code> to generate correctness results.</div>`;
      return;
    }
    el.innerHTML = "";
    state.benchmark.checks.forEach((c) => {
      const div = document.createElement("div");
      div.className = "check-item";
      div.innerHTML = `
        <span>${c.text.replace(/\s*\.\.+\s*(PASS|FAIL)$/, "")}</span>
        <span class="badge ${c.passed ? "badge-pass" : "badge-skip"}">${c.passed ? "PASS" : "FAIL"}</span>
      `;
      el.appendChild(div);
    });
  }

  // ---------------------------------------------------------------------------
  // Tab 4: Data Editor & CSV Import
  // ---------------------------------------------------------------------------
  function renderEditorTables() {
    $("editorParcelCount").textContent = String(state.parcels.length);
    $("editorEdgeCount").textContent = String(state.edges.length);

    const pBody = $("editorParcelsBody");
    pBody.innerHTML = "";
    state.parcels.slice(0, 150).forEach((p, idx) => {
      const tr = document.createElement("tr");
      tr.innerHTML = `
        <td><strong>${p.id}</strong></td>
        <td>${p.weight} kg</td>
        <td>${p.priority}</td>
        <td>${p.deadline} h</td>
        <td>Node ${p.dest}</td>
        <td><button class="btn-delete-row" title="Delete parcel" data-pidx="${idx}">&times;</button></td>
      `;
      pBody.appendChild(tr);
    });

    const eBody = $("editorEdgesBody");
    eBody.innerHTML = "";
    state.edges.slice(0, 150).forEach((e, idx) => {
      const tr = document.createElement("tr");
      tr.innerHTML = `
        <td>${e.u}</td>
        <td>${e.v}</td>
        <td>${formatDist(e.distance)} km</td>
        <td><button class="btn-delete-row" title="Delete edge" data-eidx="${idx}">&times;</button></td>
      `;
      eBody.appendChild(tr);
    });
  }

  function markCustomDataset() {
    state.dataset = "custom";
    updateDatasetButtons();
  }

  function openCsvModal(mode) {
    state.csvModalMode = mode;
    if (mode === "parcels") {
      $("csvModalTitle").textContent = "Import Parcels CSV";
      $("csvModalHint").textContent = "Format: id,weight,priority,deadline,dest (header optional)";
      $("csvModalText").value =
        "id,weight,priority,deadline,dest\n" +
        state.parcels.slice(0, 50).map((p) => `${p.id},${p.weight},${p.priority},${p.deadline},${p.dest}`).join("\n");
    } else {
      $("csvModalTitle").textContent = "Import Road Edges CSV";
      $("csvModalHint").textContent = "Format: u,v,distance (header optional)";
      $("csvModalText").value =
        "u,v,distance\n" +
        state.edges.slice(0, 50).map((e) => `${e.u},${e.v},${e.distance}`).join("\n");
    }
    $("csvModal").classList.remove("hidden");
  }

  function closeCsvModal() {
    $("csvModal").classList.add("hidden");
    state.csvModalMode = null;
  }

  function applyCsvImport() {
    const raw = $("csvModalText").value.trim();
    if (!raw) {
      closeCsvModal();
      return;
    }
    const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (state.csvModalMode === "parcels") {
      const parsed = [];
      lines.forEach((line, idx) => {
        if (idx === 0 && line.toLowerCase().startsWith("id,")) return;
        const parts = line.split(",").map((s) => s.trim());
        if (parts.length < 5) return;
        parsed.push({
          id: parts[0],
          weight: parseInt(parts[1], 10),
          priority: parseInt(parts[2], 10),
          deadline: parseInt(parts[3], 10),
          dest: parseInt(parts[4], 10),
        });
      });
      if (!parsed.length) {
        showAlert("No valid parcel rows found in CSV.");
        return;
      }
      state.parcels = parsed;
    } else if (state.csvModalMode === "edges") {
      const parsed = [];
      lines.forEach((line, idx) => {
        if (idx === 0 && line.toLowerCase().startsWith("u,")) return;
        const parts = line.split(",").map((s) => s.trim());
        if (parts.length < 3) return;
        parsed.push({
          u: parseInt(parts[0], 10),
          v: parseInt(parts[1], 10),
          distance: parseFloat(parts[2]),
        });
      });
      if (!parsed.length) {
        showAlert("No valid road edge rows found in CSV.");
        return;
      }
      state.edges = parsed;
    }

    markCustomDataset();
    renderEditorTables();
    closeCsvModal();
    runPlanner();
  }

  // ---------------------------------------------------------------------------
  // Wire Events & Init
  // ---------------------------------------------------------------------------
  function initUiEvents() {
    $("btnCloseAlert").addEventListener("click", hideAlert);

    $("btnDatasetSmall").addEventListener("click", () => loadDataset("small"));
    $("btnDatasetLarge").addEventListener("click", () => loadDataset("large"));
    $("btnDatasetCustom").addEventListener("click", () => {
      markCustomDataset();
      switchTab("editor");
    });

    $("btnRunPlanner").addEventListener("click", runPlanner);
    $("inputCapacity").addEventListener("keydown", (e) => {
      if (e.key === "Enter") runPlanner();
    });
    $("inputDepot").addEventListener("keydown", (e) => {
      if (e.key === "Enter") runPlanner();
    });

    // Tabs
    document.querySelectorAll(".tab-btn").forEach((btn) => {
      btn.addEventListener("click", () => switchTab(btn.dataset.tab));
    });

    // Graph Toolbar
    $("btnViewFull").addEventListener("click", () => {
      state.graphViewMode = "full";
      updateViewModeButtons();
      computeGraphLayout(true);
      drawGraph();
    });
    $("btnViewRoute").addEventListener("click", () => {
      state.graphViewMode = "route";
      updateViewModeButtons();
      computeGraphLayout(true);
      drawGraph();
    });
    $("chkEdgeWeights").addEventListener("change", drawGraph);
    $("chkNodeLabels").addEventListener("change", drawGraph);
    $("btnRelayout").addEventListener("click", () => {
      computeGraphLayout(true);
      drawGraph();
    });
    $("btnFitView").addEventListener("click", () => {
      fitGraphToView();
      drawGraph();
    });
    $("btnZoomIn").addEventListener("click", () => {
      const c = $("graphCanvas");
      zoomAt(c.clientWidth / 2, c.clientHeight / 2, 1.25);
    });
    $("btnZoomOut").addEventListener("click", () => {
      const c = $("graphCanvas");
      zoomAt(c.clientWidth / 2, c.clientHeight / 2, 0.8);
    });

    // Playback
    $("btnPlayPause").addEventListener("click", () => {
      if (state.playback.playing) stopPlayback();
      else startPlayback();
    });
    $("btnPrevLeg").addEventListener("click", () => {
      if (!state.plan || !state.plan.route.legs.length) return;
      stopPlayback();
      const total = state.plan.route.legs.length;
      state.selectedLegIndex = state.selectedLegIndex === null ? total - 1 : (state.selectedLegIndex - 1 + total) % total;
      renderRouteSidebar();
      drawGraph();
    });
    $("btnNextLeg").addEventListener("click", () => {
      if (!state.plan || !state.plan.route.legs.length) return;
      stopPlayback();
      const total = state.plan.route.legs.length;
      state.selectedLegIndex = state.selectedLegIndex === null ? 0 : (state.selectedLegIndex + 1) % total;
      renderRouteSidebar();
      drawGraph();
    });
    $("btnResetLeg").addEventListener("click", () => {
      stopPlayback();
      state.selectedLegIndex = null;
      renderRouteSidebar();
      drawGraph();
    });
    $("btnSpeedToggle").addEventListener("click", () => {
      state.playback.speed = state.playback.speed === 1 ? 2 : state.playback.speed === 2 ? 4 : 1;
      $("btnSpeedToggle").textContent = `${state.playback.speed}x`;
    });

    // Tab 2 Filters
    $("parcelSearch").addEventListener("input", renderParcelsTable);
    $("parcelStatusFilter").addEventListener("change", renderParcelsTable);

    // Tab 3 Scale switcher
    document.querySelectorAll("[data-scale]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.activeScaleChart = btn.dataset.scale;
        document.querySelectorAll("[data-scale]").forEach((b) => b.classList.toggle("active", b === btn));
        renderAlgoScaleChart();
      });
    });

    // Tab 4 Editor
    $("addParcelForm").addEventListener("submit", (e) => {
      e.preventDefault();
      state.parcels.push({
        id: $("newParcelId").value.trim(),
        weight: parseInt($("newParcelWeight").value, 10),
        priority: parseInt($("newParcelPriority").value, 10),
        deadline: parseInt($("newParcelDeadline").value, 10),
        dest: parseInt($("newParcelDest").value, 10),
      });
      $("addParcelForm").reset();
      markCustomDataset();
      renderEditorTables();
    });

    $("addEdgeForm").addEventListener("submit", (e) => {
      e.preventDefault();
      state.edges.push({
        u: parseInt($("newEdgeU").value, 10),
        v: parseInt($("newEdgeV").value, 10),
        distance: parseFloat($("newEdgeDist").value),
      });
      $("addEdgeForm").reset();
      markCustomDataset();
      renderEditorTables();
    });

    $("editorParcelsBody").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-pidx]");
      if (!btn) return;
      state.parcels.splice(parseInt(btn.dataset.pidx, 10), 1);
      markCustomDataset();
      renderEditorTables();
    });

    $("editorEdgesBody").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-eidx]");
      if (!btn) return;
      state.edges.splice(parseInt(btn.dataset.eidx, 10), 1);
      markCustomDataset();
      renderEditorTables();
    });

    $("btnResetCustom").addEventListener("click", () => loadDataset("small"));
    $("btnApplyAndRun").addEventListener("click", async () => {
      await runPlanner();
      if ($("alertBanner").classList.contains("hidden")) {
        switchTab("graph");
      }
    });

    $("btnImportParcelsCsv").addEventListener("click", () => openCsvModal("parcels"));
    $("btnImportEdgesCsv").addEventListener("click", () => openCsvModal("edges"));
    $("btnCloseCsvModal").addEventListener("click", closeCsvModal);
    $("btnCancelCsvModal").addEventListener("click", closeCsvModal);
    $("btnConfirmCsvModal").addEventListener("click", applyCsvImport);

    window.addEventListener("resize", () => {
      if (state.activeTab === "graph") drawGraph();
      if (state.activeTab === "analytics") renderAllCharts();
    });
  }

  function switchTab(tabName) {
    state.activeTab = tabName;
    document.querySelectorAll(".tab-btn").forEach((b) => {
      const active = b.dataset.tab === tabName;
      b.classList.toggle("active", active);
      b.setAttribute("aria-selected", String(active));
    });
    document.querySelectorAll(".tab-panel").forEach((p) => {
      p.classList.toggle("active", p.id === `tab-${tabName}`);
    });
    if (tabName === "graph") {
      requestAnimationFrame(() => {
        fitGraphToView();
        drawGraph();
      });
    } else if (tabName === "analytics") {
      requestAnimationFrame(renderAllCharts);
    }
  }

  // Boot
  initUiEvents();
  initGraphEvents();
  loadBenchmarks();
  loadDataset("small");
})();
