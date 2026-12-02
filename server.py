"""
Web server and JSON API for the Mini-Courier Planner frontend.

Run:
    python server.py
    # Opens on http://127.0.0.1:8000 (or set PORT env var)
"""

import json
import math
import mimetypes
import os
import re
import sys
import threading
import time
import webbrowser
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

from courier_planner import (  # noqa: E402
    DEPOT,
    INF,
    URGENCY_CAP,
    URGENCY_WEIGHT,
    Parcel,
    build_path,
    dijkstra,
    knapsack,
    load_graph,
    load_parcels,
    merge_sort,
    nearest_neighbour_route,
)

DATA_DIR = os.path.join(HERE, "data")
OUTPUT_DIR = os.path.join(HERE, "outputs")
FRONTEND_DIR = os.path.join(HERE, "frontend")

EXPLICIT_MIME_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
}


def serialize_parcel(p):
    """Convert a Parcel object into a JSON-serializable dict."""
    urgency_bonus = max(0, p.score - p.priority)
    return {
        "id": str(p.id),
        "weight": int(p.weight),
        "priority": int(p.priority),
        "deadline": int(p.deadline),
        "dest": int(p.dest),
        "score": int(p.score),
        "urgencyBonus": int(urgency_bonus),
    }


def graph_to_edges(graph):
    """Extract unique undirected edges [{u, v, distance}] from adjacency dict."""
    edges = []
    seen = set()
    for u, nbrs in graph.items():
        for v, w in nbrs:
            key = (min(u, v), max(u, v))
            if key not in seen:
                seen.add(key)
                edges.append({"u": int(key[0]), "v": int(key[1]), "distance": float(w)})
    edges.sort(key=lambda e: (e["u"], e["v"]))
    return edges


def build_graph_from_payload(edges_payload, parcels_payload=None, depot=DEPOT):
    """Build adjacency list {node: [(nbr, dist)]} and unique edge list from JSON."""
    graph = {int(depot): []}
    seen = {}
    for idx, item in enumerate(edges_payload):
        try:
            u = int(item["u"])
            v = int(item["v"])
            dist = float(item["distance"])
        except (KeyError, TypeError, ValueError) as exc:
            raise ValueError(f"Invalid edge at row {idx + 1}: {exc}") from exc
        if u == v:
            raise ValueError(f"Self-loop on node {u} is not allowed.")
        if not math.isfinite(dist) or dist <= 0:
            raise ValueError(f"Edge {u}–{v} distance must be positive (got {dist}).")
        key = (min(u, v), max(u, v))
        # Keep shortest distance if duplicate undirected edge is provided
        if key not in seen or dist < seen[key]:
            seen[key] = dist
        graph.setdefault(u, [])
        graph.setdefault(v, [])

    for (u, v), dist in seen.items():
        graph[u].append((v, dist))
        graph[v].append((u, dist))

    if parcels_payload:
        for p in parcels_payload:
            graph.setdefault(int(p["dest"]), [])

    edges = [{"u": u, "v": v, "distance": dist} for (u, v), dist in sorted(seen.items())]
    return graph, edges


def build_parcels_from_payload(parcels_payload, urgency_cap=URGENCY_CAP, urgency_weight=URGENCY_WEIGHT):
    """Construct Parcel objects from JSON list, validating integer fields."""
    parcels = []
    seen_ids = set()
    for idx, item in enumerate(parcels_payload):
        try:
            pid = str(item["id"]).strip()
            weight = int(item["weight"])
            priority = int(item["priority"])
            deadline = int(item["deadline"])
            dest = int(item["dest"])
        except (KeyError, TypeError, ValueError) as exc:
            raise ValueError(f"Invalid parcel at row {idx + 1}: {exc}") from exc

        if not pid:
            raise ValueError(f"Parcel at row {idx + 1} is missing an ID.")
        if pid in seen_ids:
            raise ValueError(f"Duplicate parcel ID '{pid}'.")
        seen_ids.add(pid)
        if weight <= 0:
            raise ValueError(f"Parcel '{pid}' weight must be a positive integer.")
        if priority < 1:
            raise ValueError(f"Parcel '{pid}' priority must be at least 1.")
        if deadline < 0:
            raise ValueError(f"Parcel '{pid}' deadline cannot be negative.")

        p = Parcel(pid, weight, priority, deadline, dest)
        p.score = p.priority + int(urgency_weight) * max(0, int(urgency_cap) - p.deadline)
        parcels.append(p)
    return parcels


def load_named_dataset(name):
    """Load small or large CSV dataset from courier/data/."""
    if name not in ("small", "large"):
        raise ValueError(f"Unknown dataset '{name}'.")
    parcels_path = os.path.join(DATA_DIR, f"parcels_{name}.csv")
    graph_path = os.path.join(DATA_DIR, f"graph_{name}.csv")
    parcels = load_parcels(parcels_path)
    graph = load_graph(graph_path)
    edges = graph_to_edges(graph)
    nodes = sorted(graph.keys())
    default_capacity = 20 if name == "small" else 150
    return {
        "name": name,
        "defaultCapacity": default_capacity,
        "depot": DEPOT,
        "nodes": nodes,
        "nodeCount": len(nodes),
        "edgeCount": len(edges),
        "parcelCount": len(parcels),
        "parcels": [serialize_parcel(p) for p in parcels],
        "edges": edges,
    }


def compute_dp_trace(sorted_parcels, dp, capacity):
    """Reconstruct backtracking cells (i, w, decision) for the DP heatmap."""
    n = len(sorted_parcels)
    w = capacity
    trace = []
    for i in range(n, 0, -1):
        took = dp[i][w] != dp[i - 1][w]
        trace.append({"i": i, "w": w, "decision": "take" if took else "skip"})
        if took:
            w -= sorted_parcels[i - 1].weight
    trace.append({"i": 0, "w": w, "decision": "start"})
    trace.reverse()
    return trace


def run_planning_pipeline(parcels, graph, capacity, depot=DEPOT):
    """Run Merge Sort -> 0/1 Knapsack DP -> Dijkstra + NN-TSP with detailed metrics."""
    if capacity < 0:
        raise ValueError("Van capacity cannot be negative.")
    if depot not in graph:
        raise ValueError(f"Depot node {depot} does not exist in the road graph.")

    # Phase 2a: Merge Sort
    t0 = time.perf_counter()
    sorted_parcels = merge_sort(parcels)
    t_sort_ms = (time.perf_counter() - t0) * 1000.0

    # Phase 2b: 0/1 Knapsack DP
    t1 = time.perf_counter()
    best_score, chosen, dp = knapsack(sorted_parcels, capacity)
    t_knapsack_ms = (time.perf_counter() - t1) * 1000.0

    chosen_ids = {p.id for p in chosen}
    left_parcels = [p for p in sorted_parcels if p.id not in chosen_ids]
    stops = sorted({p.dest for p in chosen})

    # Verify reachability of chosen stops from depot before routing
    depot_dist, _ = dijkstra(graph, depot)
    unreachable = [s for s in stops if depot_dist.get(s, INF) == INF]
    if unreachable:
        raise ValueError(
            f"Destination node(s) {unreachable} cannot be reached from Depot {depot}. "
            "Add connecting road edges or lower capacity."
        )

    # Phase 3a & 3b: Dijkstra + Nearest-Neighbour TSP
    t2 = time.perf_counter()
    if stops and set(stops) - {depot}:
        order, total_distance, full_path = nearest_neighbour_route(graph, stops, depot=depot)
    else:
        order = [depot]
        total_distance = 0.0
        full_path = [depot]
    t_route_ms = (time.perf_counter() - t2) * 1000.0

    # Build leg-by-leg breakdown for interactive visualization
    parcels_by_dest = {}
    for p in chosen:
        parcels_by_dest.setdefault(p.dest, []).append(serialize_parcel(p))

    legs = []
    if len(order) >= 2:
        unique_nodes = set(order)
        sp_cache = {u: dijkstra(graph, u) for u in unique_nodes}
        for idx in range(len(order) - 1):
            src, dst = order[idx], order[idx + 1]
            dist_map, prev_map = sp_cache[src]
            leg_dist = float(dist_map[dst])
            road_path = build_path(prev_map, dst)
            legs.append({
                "legIndex": idx + 1,
                "from": int(src),
                "to": int(dst),
                "distance": round(leg_dist, 4),
                "roadPath": [int(n) for n in road_path],
                "isReturn": idx == len(order) - 2,
                "deliveredParcels": [] if idx == len(order) - 2 else parcels_by_dest.get(dst, []),
            })

    # Include DP table when small enough for smooth UI heatmap inspection
    include_dp = len(sorted_parcels) <= 35 and capacity <= 60
    dp_payload = None
    if include_dp:
        dp_payload = {
            "included": True,
            "rows": [
                {
                    "i": i,
                    "label": "none" if i == 0 else sorted_parcels[i - 1].id,
                    "weight": 0 if i == 0 else sorted_parcels[i - 1].weight,
                    "score": 0 if i == 0 else sorted_parcels[i - 1].score,
                    "values": dp[i],
                }
                for i in range(len(dp))
            ],
            "trace": compute_dp_trace(sorted_parcels, dp, capacity),
        }
    else:
        dp_payload = {
            "included": False,
            "reason": (
                f"DP table has {(len(sorted_parcels) + 1) * (capacity + 1):,} cells "
                f"({len(sorted_parcels)} parcels × {capacity} kg). "
                "Interactive heatmap is shown for up to 35 parcels and 60 kg capacity."
            ),
        }

    total_weight = sum(p.weight for p in chosen)
    return {
        "summary": {
            "capacity": int(capacity),
            "depot": int(depot),
            "totalParcels": len(parcels),
            "loadedCount": len(chosen),
            "leftCount": len(left_parcels),
            "totalWeight": int(total_weight),
            "utilizationPct": round((total_weight / capacity * 100.0) if capacity > 0 else 0.0, 1),
            "bestScore": int(best_score),
            "stopCount": len(set(stops) - {depot}),
            "totalDistance": round(float(total_distance), 4),
            "nodeCount": len(graph),
            "edgeCount": sum(len(v) for v in graph.values()) // 2,
        },
        "timingsMs": {
            "sort": round(t_sort_ms, 4),
            "knapsack": round(t_knapsack_ms, 4),
            "route": round(t_route_ms, 4),
            "total": round(t_sort_ms + t_knapsack_ms + t_route_ms, 4),
        },
        "sortedParcels": [
            {**serialize_parcel(p), "rank": idx + 1, "selected": p.id in chosen_ids}
            for idx, p in enumerate(sorted_parcels)
        ],
        "chosenParcels": [serialize_parcel(p) for p in chosen],
        "leftParcels": [serialize_parcel(p) for p in left_parcels],
        "route": {
            "stops": [int(s) for s in stops],
            "order": [int(n) for n in order],
            "fullPath": [int(n) for n in full_path],
            "totalDistance": round(float(total_distance), 4),
            "legs": legs,
        },
        "dpTable": dp_payload,
    }


def parse_benchmark_results():
    """Parse outputs/benchmark_results.txt into structured arrays for UI charts."""
    path = os.path.join(OUTPUT_DIR, "benchmark_results.txt")
    if not os.path.exists(path):
        return {"available": False}

    with open(path, "r", encoding="utf-8", errors="replace") as f:
        text = f.read()

    checks = []
    sort_rows = []
    knapsack_rows = []
    dijkstra_rows = []
    tsp_rows = []
    pipeline_rows = []

    section = None
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        if line.startswith("["):
            checks.append({
                "text": line,
                "passed": line.endswith("PASS"),
            })
            continue
        if line.startswith("Sorting parcels"):
            section = "sort"
            continue
        if line.startswith("Knapsack DP"):
            section = "knapsack"
            continue
        if line.startswith("Dijkstra (single source)"):
            section = "dijkstra"
            continue
        if line.startswith("NN-TSP on"):
            section = "tsp"
            continue
        if line.startswith("FULL PIPELINE"):
            section = "pipeline"
            continue

        nums = re.findall(r"\d+(?:\.\d+)?", line)
        if section == "sort" and len(nums) == 4:
            sort_rows.append({
                "n": int(nums[0]),
                "mergeMs": float(nums[1]),
                "insertionMs": float(nums[2]),
                "builtinMs": float(nums[3]),
            })
        elif section == "knapsack" and len(nums) == 4:
            knapsack_rows.append({
                "n": int(nums[0]),
                "w": int(nums[1]),
                "label": f"{nums[0]}×{nums[1]}",
                "cells": int(nums[2]),
                "timeMs": float(nums[3]),
            })
        elif section == "dijkstra" and len(nums) == 2:
            dijkstra_rows.append({
                "v": int(nums[0]),
                "timeMs": float(nums[1]),
            })
        elif section == "tsp" and len(nums) == 2:
            tsp_rows.append({
                "k": int(nums[0]),
                "timeMs": float(nums[1]),
            })

    # Parse small/large pipeline stage lines
    small_match = re.search(
        r"small:.*?loaded\s+(\d+)\s+parcels\s+\((\d+)\s+kg,\s+score\s+(\d+)\).*?(\d+)\s+stops,\s+route\s+(\d+)\s+km"
        r"\s+sort\s+([\d.]+)\s+ms\s+\|\s+knapsack\s+([\d.]+)\s+ms\s+\|\s+route.*?([\d.]+)\s+ms",
        text,
        re.S,
    )
    large_match = re.search(
        r"large:.*?loaded\s+(\d+)\s+parcels\s+\((\d+)\s+kg,\s+score\s+(\d+)\).*?(\d+)\s+stops,\s+route\s+(\d+)\s+km"
        r"\s+sort\s+([\d.]+)\s+ms\s+\|\s+knapsack\s+([\d.]+)\s+ms\s+\|\s+route.*?([\d.]+)\s+ms",
        text,
        re.S,
    )
    for label, m in (("Small (10 parcels, 10 nodes)", small_match), ("Large (1000 parcels, 500 nodes)", large_match)):
        if m:
            pipeline_rows.append({
                "label": label,
                "loaded": int(m.group(1)),
                "weight": int(m.group(2)),
                "score": int(m.group(3)),
                "stops": int(m.group(4)),
                "distanceKm": int(m.group(5)),
                "sortMs": float(m.group(6)),
                "knapsackMs": float(m.group(7)),
                "routeMs": float(m.group(8)),
            })

    return {
        "available": True,
        "rawText": text,
        "checks": checks,
        "sorting": sort_rows,
        "knapsack": knapsack_rows,
        "dijkstra": dijkstra_rows,
        "tsp": tsp_rows,
        "pipeline": pipeline_rows,
    }


class CourierRequestHandler(BaseHTTPRequestHandler):
    """HTTP handler serving the Courier Planner frontend and REST endpoints."""

    server_version = "CourierPlannerHTTP/1.0"

    def log_message(self, format, *args):  # noqa: A002
        # Concise request logging
        sys.stdout.write(f"[{self.log_date_time_string()}] {format % args}\n")
        sys.stdout.flush()

    def _send_cors_headers(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")

    def do_OPTIONS(self):
        self.send_response(HTTPStatus.NO_CONTENT)
        self._send_cors_headers()
        self.end_headers()

    def _send_json(self, status, payload):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self._send_cors_headers()
        self.end_headers()
        self.wfile.write(body)

    def _send_file(self, file_path):
        if not os.path.isfile(file_path):
            self.send_error(HTTPStatus.NOT_FOUND, "File not found")
            return
        ext = os.path.splitext(file_path)[1].lower()
        content_type = EXPLICIT_MIME_TYPES.get(ext)
        if not content_type:
            mime_type, _ = mimetypes.guess_type(file_path)
            if not mime_type:
                mime_type = "application/octet-stream"
            content_type = (
                f"{mime_type}; charset=utf-8"
                if mime_type.startswith("text/") or mime_type == "application/javascript"
                else mime_type
            )
        with open(file_path, "rb") as f:
            data = f.read()
        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self._send_cors_headers()
        self.end_headers()
        self.wfile.write(data)

    def _read_json_body(self):
        length = int(self.headers.get("Content-Length", "0"))
        if length <= 0:
            return {}
        raw = self.rfile.read(length)
        return json.loads(raw.decode("utf-8"))

    def do_GET(self):
        parsed = urlparse(self.path)
        path = parsed.path

        if path == "/api/health":
            self._send_json(HTTPStatus.OK, {"status": "ok"})
            return

        if path.startswith("/api/dataset/"):
            name = path.split("/api/dataset/", 1)[1].strip("/")
            try:
                dataset = load_named_dataset(name)
                self._send_json(HTTPStatus.OK, dataset)
            except ValueError as exc:
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
            return

        if path == "/api/benchmark":
            self._send_json(HTTPStatus.OK, parse_benchmark_results())
            return

        if path.startswith("/outputs/"):
            rel = path[len("/outputs/"):]
            target = os.path.abspath(os.path.join(OUTPUT_DIR, rel))
            if not target.startswith(os.path.abspath(OUTPUT_DIR) + os.sep):
                self.send_error(HTTPStatus.FORBIDDEN, "Forbidden")
                return
            self._send_file(target)
            return

        # Serve frontend static files
        rel_path = "index.html" if path in ("/", "") else path.lstrip("/")
        target = os.path.abspath(os.path.join(FRONTEND_DIR, rel_path))
        frontend_root = os.path.abspath(FRONTEND_DIR)
        if target != frontend_root and not target.startswith(frontend_root + os.sep):
            self.send_error(HTTPStatus.FORBIDDEN, "Forbidden")
            return
        self._send_file(target)

    def do_POST(self):
        parsed = urlparse(self.path)
        if parsed.path != "/api/plan":
            self._send_json(HTTPStatus.NOT_FOUND, {"error": "Unknown API endpoint"})
            return

        try:
            body = self._read_json_body()
            dataset_name = body.get("dataset")
            depot = int(body.get("depot", DEPOT))
            urgency_cap = int(body.get("urgencyCap", URGENCY_CAP))
            urgency_weight = int(body.get("urgencyWeight", URGENCY_WEIGHT))

            if dataset_name in ("small", "large") and "parcels" not in body and "edges" not in body:
                ds = load_named_dataset(dataset_name)
                parcels_payload = ds["parcels"]
                edges_payload = ds["edges"]
                default_cap = ds["defaultCapacity"]
            else:
                parcels_payload = body.get("parcels", [])
                edges_payload = body.get("edges", [])
                default_cap = 20

            capacity = int(body.get("capacity", default_cap))
            if not parcels_payload:
                raise ValueError("At least one parcel is required to plan a trip.")
            if not edges_payload:
                raise ValueError("At least one road edge is required.")

            parcels = build_parcels_from_payload(
                parcels_payload,
                urgency_cap=urgency_cap,
                urgency_weight=urgency_weight,
            )
            graph, clean_edges = build_graph_from_payload(
                edges_payload,
                parcels_payload=parcels_payload,
                depot=depot,
            )
            result = run_planning_pipeline(parcels, graph, capacity, depot=depot)
            result["nodes"] = sorted(graph.keys())
            result["edges"] = clean_edges
            self._send_json(HTTPStatus.OK, result)
        except ValueError as exc:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
        except Exception as exc:  # noqa: BLE001
            self._send_json(HTTPStatus.INTERNAL_SERVER_ERROR, {"error": str(exc)})


def main():
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(line_buffering=True)

    host = os.environ.get("HOST", "127.0.0.1")
    explicit_port = "PORT" in os.environ
    requested_port = int(os.environ.get("PORT", "8000"))
    open_browser = "--no-browser" not in sys.argv and os.environ.get("NO_BROWSER") != "1"

    server = None
    port = requested_port
    candidates = [requested_port] if explicit_port else list(range(requested_port, requested_port + 10))
    for candidate in candidates:
        try:
            server = ThreadingHTTPServer((host, candidate), CourierRequestHandler)
            port = candidate
            break
        except OSError:
            continue

    if server is None:
        raise RuntimeError(f"Could not bind HTTP server on {host}:{requested_port}")

    url = f"http://{host}:{port}"
    print(f"Mini-Courier Planner UI running at {url}", flush=True)
    print("Press Ctrl+C to stop.", flush=True)

    if open_browser:
        threading.Timer(0.4, lambda: webbrowser.open(url)).start()

    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down server.")
        server.server_close()


if __name__ == "__main__":
    main()
