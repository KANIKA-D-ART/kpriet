(() => {
  "use strict";

  const canvas = document.getElementById("game");
  const ctx = canvas.getContext("2d");

  const W = canvas.width;  // 960
  const H = canvas.height; // 540
  const TILE = 30;
  const COLS = W / TILE;   // 32
  const ROWS = H / TILE;   // 18

  // UI elements
  const hudTime = document.getElementById("hud-time");
  const hudSpotted = document.getElementById("hud-spotted");
  const hudGuards = document.getElementById("hud-guards");
  const overlayStart = document.getElementById("overlay-start");
  const overlayEnd = document.getElementById("overlay-end");
  const endEyebrow = document.getElementById("end-eyebrow");
  const endTitle = document.getElementById("end-title");
  const endDesc = document.getElementById("end-desc");
  const endTime = document.getElementById("end-time");
  const endSpotted = document.getElementById("end-spotted");
  const btnStart = document.getElementById("btn-start");
  const btnRestart = document.getElementById("btn-restart");

  const STATE_COLORS = {
    PATROL: "#38bdf8",
    ALERT: "#ef4444",
    INVESTIGATE: "#f59e0b",
    SEARCH: "#a78bfa",
    RETURN: "#60a5fa",
  };

  // Single-screen level layout (tile coordinates are crisp and easy to pathfind)
  const WALL_RECTS = [
    // Outer perimeter
    [0, 0, W, 18],
    [0, H - 18, W, 18],
    [0, 0, 18, H],
    [W - 18, 0, 18, H],

    // Interior cover & corridors
    [150, 90, 30, 180],
    [150, 330, 30, 120],
    [270, 90, 180, 30],
    [270, 210, 90, 90],
    [270, 390, 180, 30],

    [510, 90, 30, 150],
    [510, 300, 30, 150],

    [630, 90, 180, 30],
    [630, 210, 90, 90],
    [630, 390, 150, 30],
    [780, 240, 30, 150],
  ].map(([x, y, w, h]) => ({ x, y, w, h }));

  const SPAWN = { x: 75, y: 270 };
  const EXIT = { x: 870, y: 210, w: 60, h: 120 };

  const GUARD_CONFIGS = [
    {
      name: "G-01",
      waypoints: [
        { x: 225, y: 60 },
        { x: 465, y: 60 },
        { x: 465, y: 480 },
        { x: 225, y: 480 },
      ],
      visionRange: 205,
      visionFov: (Math.PI / 180) * 62,
      patrolSpeed: 76,
    },
    {
      name: "G-02",
      waypoints: [
        { x: 585, y: 480 },
        { x: 585, y: 150 },
        { x: 840, y: 150 },
        { x: 840, y: 480 },
      ],
      visionRange: 215,
      visionFov: (Math.PI / 180) * 64,
      patrolSpeed: 82,
    },
  ];

  // Build blocked tile grid for BFS pathfinding
  const grid = Array.from({ length: ROWS }, () => Array(COLS).fill(false));
  for (let r = 0; r < ROWS; r++) {
    for (let c = 0; c < COLS; c++) {
      const cx = c * TILE + TILE / 2;
      const cy = r * TILE + TILE / 2;
      const pad = 10;
      for (const w of WALL_RECTS) {
        if (
          cx + pad > w.x &&
          cx - pad < w.x + w.w &&
          cy + pad > w.y &&
          cy - pad < w.y + w.h
        ) {
          grid[r][c] = true;
          break;
        }
      }
    }
  }

  // Game state
  let mode = "start"; // "start" | "playing" | "won" | "caught"
  let elapsed = 0;
  let spottedCount = 0;
  let keys = new Set();

  let player = createPlayer();
  let guards = GUARD_CONFIGS.map(createGuard);

  function createPlayer() {
    return {
      x: SPAWN.x,
      y: SPAWN.y,
      r: 11,
      speed: 148,
      sneakSpeed: 82,
      sneaking: false,
      angle: 0,
    };
  }

  function createGuard(cfg, idx) {
    const start = cfg.waypoints[0];
    return {
      id: idx,
      name: cfg.name,
      x: start.x,
      y: start.y,
      r: 13,
      angle: 0,
      waypoints: cfg.waypoints,
      wpIndex: 1 % cfg.waypoints.length,
      state: "PATROL", // PATROL | ALERT | INVESTIGATE | SEARCH | RETURN
      visionRange: cfg.visionRange,
      visionFov: cfg.visionFov,
      patrolSpeed: cfg.patrolSpeed,
      chaseSpeed: cfg.patrolSpeed + 46,
      investigateSpeed: cfg.patrolSpeed + 20,
      awareness: 0, // 0..1
      lastKnown: null, // { x, y, time }
      path: [],
      searchPoints: [],
      searchIndex: 0,
      searchWait: 0,
      searchSweepBase: 0,
      stateTimer: 0,
      hasCountedSpot: false,
    };
  }

  function resetGame(nextMode = "playing") {
    mode = nextMode;
    elapsed = 0;
    spottedCount = 0;
    player = createPlayer();
    guards = GUARD_CONFIGS.map(createGuard);
    overlayStart.classList.toggle("hidden", mode !== "start");
    overlayEnd.classList.add("hidden");
    updateHud();
  }

  function endGame(result) {
    mode = result;
    if (result === "won") {
      endEyebrow.textContent = "EXTRACTION COMPLETE";
      endEyebrow.style.color = "#34d399";
      endTitle.textContent = "ESCAPED";
      endDesc.textContent = "You bypassed the guards and reached the exit.";
    } else {
      endEyebrow.textContent = "SECURITY BREACH";
      endEyebrow.style.color = "#ef4444";
      endTitle.textContent = "CAUGHT";
      endDesc.textContent = "A guard intercepted you. Use cover to break line of sight and let them search your last known position.";
    }
    endTime.textContent = `${elapsed.toFixed(1)}s`;
    endSpotted.textContent = String(spottedCount);
    overlayEnd.classList.remove("hidden");
  }

  // Geometry helpers
  function clamp(v, min, max) {
    return Math.max(min, Math.min(max, v));
  }

  function dist(ax, ay, bx, by) {
    return Math.hypot(bx - ax, by - ay);
  }

  function normalizeAngle(a) {
    while (a > Math.PI) a -= Math.PI * 2;
    while (a < -Math.PI) a += Math.PI * 2;
    return a;
  }

  function lerpAngle(current, target, t) {
    return current + normalizeAngle(target - current) * clamp(t, 0, 1);
  }

  function circleIntersectsRect(cx, cy, r, rect) {
    const nx = clamp(cx, rect.x, rect.x + rect.w);
    const ny = clamp(cy, rect.y, rect.y + rect.h);
    return dist(cx, cy, nx, ny) < r;
  }

  function resolveWallCollision(entity) {
    for (const w of WALL_RECTS) {
      const nx = clamp(entity.x, w.x, w.x + w.w);
      const ny = clamp(entity.y, w.y, w.y + w.h);
      const dx = entity.x - nx;
      const dy = entity.y - ny;
      const d2 = dx * dx + dy * dy;
      if (d2 < entity.r * entity.r) {
        const d = Math.sqrt(d2);
        if (d > 0.0001) {
          const push = entity.r - d;
          entity.x += (dx / d) * push;
          entity.y += (dy / d) * push;
        } else {
          // Inside rect fallback
          entity.x = w.x - entity.r;
        }
      }
    }
  }

  function segmentIntersectsRect(x1, y1, x2, y2, rect) {
    // Liang-Barsky slab test
    let t0 = 0;
    let t1 = 1;
    const dx = x2 - x1;
    const dy = y2 - y1;
    const checks = [
      [-dx, x1 - rect.x],
      [dx, rect.x + rect.w - x1],
      [-dy, y1 - rect.y],
      [dy, rect.y + rect.h - y1],
    ];
    for (const [p, q] of checks) {
      if (Math.abs(p) < 1e-8) {
        if (q < 0) return false;
      } else {
        const t = q / p;
        if (p < 0) {
          if (t > t1) return false;
          if (t > t0) t0 = t;
        } else {
          if (t < t0) return false;
          if (t < t1) t1 = t;
        }
      }
    }
    return t0 <= t1;
  }

  function hasLineOfSight(ax, ay, bx, by) {
    for (const w of WALL_RECTS) {
      if (segmentIntersectsRect(ax, ay, bx, by, w)) return false;
    }
    return true;
  }

  function castRay(ox, oy, angle, maxDist) {
    const step = 4;
    const dx = Math.cos(angle);
    const dy = Math.sin(angle);
    for (let d = step; d <= maxDist; d += step) {
      const px = ox + dx * d;
      const py = oy + dy * d;
      for (const w of WALL_RECTS) {
        if (px >= w.x && px <= w.x + w.w && py >= w.y && py <= w.y + w.h) {
          return { x: px, y: py, d };
        }
      }
    }
    return { x: ox + dx * maxDist, y: oy + dy * maxDist, d: maxDist };
  }

  function isWalkablePoint(x, y, pad = 10) {
    for (const w of WALL_RECTS) {
      if (
        x + pad > w.x &&
        x - pad < w.x + w.w &&
        y + pad > w.y &&
        y - pad < w.y + w.h
      ) {
        return false;
      }
    }
    return x > 20 && x < W - 20 && y > 20 && y < H - 20;
  }

  function worldToTile(x, y) {
    return {
      c: clamp(Math.floor(x / TILE), 0, COLS - 1),
      r: clamp(Math.floor(y / TILE), 0, ROWS - 1),
    };
  }

  function findNearestOpenTile(c, r) {
    if (!grid[r][c]) return { c, r };
    for (let rad = 1; rad <= 4; rad++) {
      for (let dr = -rad; dr <= rad; dr++) {
        for (let dc = -rad; dc <= rad; dc++) {
          const nc = c + dc;
          const nr = r + dr;
          if (nc >= 0 && nc < COLS && nr >= 0 && nr < ROWS && !grid[nr][nc]) {
            return { c: nc, r: nr };
          }
        }
      }
    }
    return { c, r };
  }

  // BFS pathfinding on tile grid
  function computePath(sx, sy, tx, ty) {
    const startRaw = worldToTile(sx, sy);
    const goalRaw = worldToTile(tx, ty);
    const start = findNearestOpenTile(startRaw.c, startRaw.r);
    const goal = findNearestOpenTile(goalRaw.c, goalRaw.r);

    if (start.c === goal.c && start.r === goal.r) {
      return [{ x: tx, y: ty }];
    }

    const q = [start];
    const visited = new Set([`${start.c},${start.r}`]);
    const parent = new Map();
    const dirs = [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ];

    let found = false;
    while (q.length > 0) {
      const cur = q.shift();
      if (cur.c === goal.c && cur.r === goal.r) {
        found = true;
        break;
      }
      for (const [dc, dr] of dirs) {
        const nc = cur.c + dc;
        const nr = cur.r + dr;
        if (nc < 0 || nc >= COLS || nr < 0 || nr >= ROWS) continue;
        if (grid[nr][nc]) continue;
        const key = `${nc},${nr}`;
        if (visited.has(key)) continue;
        visited.add(key);
        parent.set(key, cur);
        q.push({ c: nc, r: nr });
      }
    }

    if (!found) return [{ x: tx, y: ty }];

    const path = [];
    let cur = goal;
    while (!(cur.c === start.c && cur.r === start.r)) {
      path.push({ x: cur.c * TILE + TILE / 2, y: cur.r * TILE + TILE / 2 });
      cur = parent.get(`${cur.c},${cur.r}`);
    }
    path.reverse();
    path.push({ x: tx, y: ty });
    return path;
  }

  function buildSearchPoints(originX, originY) {
    const offsets = [
      [70, 0],
      [-70, 0],
      [0, 70],
      [0, -70],
      [55, 55],
      [-55, -55],
      [55, -55],
      [-55, 55],
    ];
    const points = [];
    for (const [ox, oy] of offsets) {
      const px = clamp(originX + ox, 40, W - 40);
      const py = clamp(originY + oy, 40, H - 40);
      if (isWalkablePoint(px, py, 12)) {
        points.push({ x: px, y: py });
      }
      if (points.length >= 3) break;
    }
    return points;
  }

  function followPath(g, speed, dt) {
    if (g.path.length === 0) return true;
    const target = g.path[0];
    const dx = target.x - g.x;
    const dy = target.y - g.y;
    const d = Math.hypot(dx, dy);
    if (d < 8) {
      g.path.shift();
      return g.path.length === 0;
    }
    const vx = (dx / d) * speed;
    const vy = (dy / d) * speed;
    g.x += vx * dt;
    g.y += vy * dt;
    g.angle = lerpAngle(g.angle, Math.atan2(dy, dx), dt * 8);
    resolveWallCollision(g);
    return false;
  }

  function canGuardSeePlayer(g) {
    const dx = player.x - g.x;
    const dy = player.y - g.y;
    const d = Math.hypot(dx, dy);
    const effectiveRange = player.sneaking ? g.visionRange * 0.85 : g.visionRange;
    if (d > effectiveRange) return { visible: false, d };
    const angleToPlayer = Math.atan2(dy, dx);
    const diff = Math.abs(normalizeAngle(angleToPlayer - g.angle));
    if (diff > g.visionFov * 0.5) return { visible: false, d };
    if (!hasLineOfSight(g.x, g.y, player.x, player.y)) return { visible: false, d };
    return { visible: true, d };
  }

  function updateGuard(g, dt) {
    const sight = mode === "playing" ? canGuardSeePlayer(g) : { visible: false, d: 9999 };
    const catchDist = g.r + player.r + 6;

    // Awareness meter
    if (sight.visible) {
      const proximityBoost = 1 + clamp(1 - sight.d / g.visionRange, 0, 1) * 1.4;
      g.awareness = clamp(g.awareness + dt * 1.6 * proximityBoost, 0, 1);

      // Instant alert if very close or awareness full
      if (g.awareness >= 1 || sight.d < 68) {
        if (g.state !== "ALERT" && !g.hasCountedSpot) {
          spottedCount++;
          g.hasCountedSpot = true;
        }
        g.state = "ALERT";
        g.lastKnown = { x: player.x, y: player.y, time: elapsed };
        g.stateTimer = 0;
        g.path = [];
      } else if (g.state === "PATROL" || g.state === "RETURN") {
        // Suspicious glimpse updates memory immediately
        g.lastKnown = { x: player.x, y: player.y, time: elapsed };
      }
    } else {
      g.awareness = clamp(g.awareness - dt * 0.45, 0, 1);
    }

    // Check catch condition
    if (
      mode === "playing" &&
      (g.state === "ALERT" || g.state === "INVESTIGATE") &&
      dist(g.x, g.y, player.x, player.y) < catchDist
    ) {
      endGame("caught");
      return;
    }

    // State machine
    switch (g.state) {
      case "PATROL": {
        const wp = g.waypoints[g.wpIndex];
        const dx = wp.x - g.x;
        const dy = wp.y - g.y;
        const d = Math.hypot(dx, dy);
        if (d < 8) {
          g.wpIndex = (g.wpIndex + 1) % g.waypoints.length;
        } else {
          g.x += (dx / d) * g.patrolSpeed * dt;
          g.y += (dy / d) * g.patrolSpeed * dt;
          g.angle = lerpAngle(g.angle, Math.atan2(dy, dx), dt * 6);
          resolveWallCollision(g);
        }
        break;
      }

      case "ALERT": {
        if (sight.visible) {
          // Actively chase player & refresh remembered position
          g.lastKnown = { x: player.x, y: player.y, time: elapsed };
          const dx = player.x - g.x;
          const dy = player.y - g.y;
          const d = Math.hypot(dx, dy);
          if (d > 1) {
            g.x += (dx / d) * g.chaseSpeed * dt;
            g.y += (dy / d) * g.chaseSpeed * dt;
            g.angle = lerpAngle(g.angle, Math.atan2(dy, dx), dt * 12);
            resolveWallCollision(g);
          }
        } else if (g.lastKnown) {
          // Lost line of sight -> investigate remembered last known position
          g.state = "INVESTIGATE";
          g.path = computePath(g.x, g.y, g.lastKnown.x, g.lastKnown.y);
          g.stateTimer = 0;
        } else {
          g.state = "RETURN";
          const wp = g.waypoints[g.wpIndex];
          g.path = computePath(g.x, g.y, wp.x, wp.y);
        }
        break;
      }

      case "INVESTIGATE": {
        const arrived = followPath(g, g.investigateSpeed, dt);
        g.stateTimer += dt;
        if (arrived || g.stateTimer > 12) {
          g.state = "SEARCH";
          g.stateTimer = 0;
          g.searchWait = 1.25;
          g.searchSweepBase = g.angle;
          g.searchPoints = g.lastKnown
            ? buildSearchPoints(g.lastKnown.x, g.lastKnown.y)
            : [];
          g.searchIndex = 0;
          g.path = [];
        }
        break;
      }

      case "SEARCH": {
        g.stateTimer += dt;
        if (g.path.length > 0) {
          const arrived = followPath(g, g.patrolSpeed * 0.92, dt);
          if (arrived) {
            g.searchWait = 1.15;
            g.searchSweepBase = g.angle;
          }
        } else {
          // Sweep vision cone left & right
          g.searchWait -= dt;
          const sweep = Math.sin(g.stateTimer * 3.1) * 0.95;
          g.angle = lerpAngle(g.angle, g.searchSweepBase + sweep, dt * 5);

          if (g.searchWait <= 0) {
            if (g.searchIndex < g.searchPoints.length) {
              const pt = g.searchPoints[g.searchIndex++];
              g.path = computePath(g.x, g.y, pt.x, pt.y);
            } else {
              // Done searching -> forget LKP & return to patrol
              g.lastKnown = null;
              g.hasCountedSpot = false;
              g.state = "RETURN";
              // Return to nearest patrol waypoint
              let bestIdx = 0;
              let bestDist = Infinity;
              g.waypoints.forEach((wp, i) => {
                const d = dist(g.x, g.y, wp.x, wp.y);
                if (d < bestDist) {
                  bestDist = d;
                  bestIdx = i;
                }
              });
              g.wpIndex = bestIdx;
              const wp = g.waypoints[g.wpIndex];
              g.path = computePath(g.x, g.y, wp.x, wp.y);
            }
          }
        }
        break;
      }

      case "RETURN": {
        const arrived = followPath(g, g.patrolSpeed, dt);
        if (arrived) {
          g.state = "PATROL";
          g.wpIndex = (g.wpIndex + 1) % g.waypoints.length;
        }
        break;
      }
    }
  }

  function updatePlayer(dt) {
    let ix = 0;
    let iy = 0;
    if (keys.has("KeyW") || keys.has("ArrowUp")) iy -= 1;
    if (keys.has("KeyS") || keys.has("ArrowDown")) iy += 1;
    if (keys.has("KeyA") || keys.has("ArrowLeft")) ix -= 1;
    if (keys.has("KeyD") || keys.has("ArrowRight")) ix += 1;

    player.sneaking = keys.has("ShiftLeft") || keys.has("ShiftRight");

    if (ix !== 0 || iy !== 0) {
      const len = Math.hypot(ix, iy);
      ix /= len;
      iy /= len;
      const spd = player.sneaking ? player.sneakSpeed : player.speed;
      player.x += ix * spd * dt;
      player.y += iy * spd * dt;
      player.angle = lerpAngle(player.angle, Math.atan2(iy, ix), dt * 14);
      resolveWallCollision(player);
    }

    if (circleIntersectsRect(player.x, player.y, player.r, EXIT)) {
      endGame("won");
    }
  }

  function updateHud() {
    hudTime.textContent = `${elapsed.toFixed(1)}s`;
    hudSpotted.textContent = String(spottedCount);

    const priority = ["ALERT", "INVESTIGATE", "SEARCH", "RETURN", "PATROL"];
    let highest = "PATROL";
    for (const p of priority) {
      if (guards.some((g) => g.state === p)) {
        highest = p;
        break;
      }
    }
    hudGuards.textContent = highest;
    hudGuards.style.color = STATE_COLORS[highest];
  }

  // Rendering
  function drawFloor() {
    ctx.fillStyle = "#0e151f";
    ctx.fillRect(0, 0, W, H);

    // Subtle tactical grid
    ctx.strokeStyle = "rgba(148, 163, 184, 0.055)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let x = 0; x <= W; x += TILE) {
      ctx.moveTo(x + 0.5, 0);
      ctx.lineTo(x + 0.5, H);
    }
    for (let y = 0; y <= H; y += TILE) {
      ctx.moveTo(0, y + 0.5);
      ctx.lineTo(W, y + 0.5);
    }
    ctx.stroke();

    // Patrol routes (subtle dashed hints)
    ctx.save();
    ctx.setLineDash([4, 6]);
    ctx.strokeStyle = "rgba(56, 189, 248, 0.14)";
    ctx.lineWidth = 1.5;
    for (const g of guards) {
      ctx.beginPath();
      g.waypoints.forEach((wp, i) => {
        if (i === 0) ctx.moveTo(wp.x, wp.y);
        else ctx.lineTo(wp.x, wp.y);
      });
      ctx.closePath();
      ctx.stroke();
    }
    ctx.restore();
  }

  function drawExit() {
    const pulse = 0.65 + 0.35 * Math.sin(performance.now() * 0.005);
    ctx.save();
    ctx.fillStyle = `rgba(52, 211, 153, ${0.14 + pulse * 0.1})`;
    ctx.strokeStyle = `rgba(52, 211, 153, ${0.65 + pulse * 0.3})`;
    ctx.lineWidth = 2;
    ctx.fillRect(EXIT.x, EXIT.y, EXIT.w, EXIT.h);
    ctx.strokeRect(EXIT.x, EXIT.y, EXIT.w, EXIT.h);

    ctx.fillStyle = "#34d399";
    ctx.font = "800 12px ui-monospace, SFMono-Regular, Menlo, monospace";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText("EXIT", EXIT.x + EXIT.w / 2, EXIT.y + EXIT.h / 2);
    ctx.restore();
  }

  function drawWalls() {
    for (const w of WALL_RECTS) {
      ctx.fillStyle = "#1b2735";
      ctx.fillRect(w.x, w.y, w.w, w.h);
      ctx.strokeStyle = "#33475e";
      ctx.lineWidth = 1.5;
      ctx.strokeRect(w.x + 0.5, w.y + 0.5, w.w - 1, w.h - 1);
    }
  }

  function drawVisionCone(g) {
    const rays = 36;
    const halfFov = g.visionFov * 0.5;
    const color = STATE_COLORS[g.state];

    ctx.save();
    ctx.beginPath();
    ctx.moveTo(g.x, g.y);
    for (let i = 0; i <= rays; i++) {
      const a = g.angle - halfFov + (g.visionFov * i) / rays;
      const hit = castRay(g.x, g.y, a, g.visionRange);
      ctx.lineTo(hit.x, hit.y);
    }
    ctx.closePath();

    const grad = ctx.createRadialGradient(g.x, g.y, 10, g.x, g.y, g.visionRange);
    grad.addColorStop(0, `${color}48`);
    grad.addColorStop(1, `${color}08`);
    ctx.fillStyle = grad;
    ctx.fill();

    ctx.strokeStyle = `${color}55`;
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.restore();
  }

  function drawMemoryMarker(g) {
    if (!g.lastKnown) return;
    const { x, y } = g.lastKnown;
    const color = g.state === "ALERT" ? "#ef4444" : "#f59e0b";
    const pulse = 1 + 0.16 * Math.sin(performance.now() * 0.008);

    ctx.save();
    // Dashed tether from guard to remembered position
    ctx.setLineDash([5, 5]);
    ctx.strokeStyle = `${color}80`;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(g.x, g.y);
    ctx.lineTo(x, y);
    ctx.stroke();
    ctx.setLineDash([]);

    // Ghost reticle at last known position
    ctx.strokeStyle = color;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(x, y, 12 * pulse, 0, Math.PI * 2);
    ctx.stroke();

    ctx.fillStyle = `${color}30`;
    ctx.beginPath();
    ctx.arc(x, y, 5, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = color;
    ctx.font = "700 9px ui-monospace, SFMono-Regular, Menlo, monospace";
    ctx.textAlign = "center";
    ctx.fillText("LKP", x, y - 16);
    ctx.restore();
  }

  function drawPlayer() {
    ctx.save();
    ctx.translate(player.x, player.y);

    // Subtle sneak ring
    if (player.sneaking) {
      ctx.strokeStyle = "rgba(56, 189, 248, 0.35)";
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(0, 0, player.r + 6, 0, Math.PI * 2);
      ctx.stroke();
    }

    ctx.rotate(player.angle);
    ctx.fillStyle = "#e2f1ff";
    ctx.strokeStyle = "#38bdf8";
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(0, 0, player.r, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    // Forward indicator
    ctx.fillStyle = "#0ea5e9";
    ctx.beginPath();
    ctx.arc(player.r * 0.55, 0, 2.8, 0, Math.PI * 2);
    ctx.fill();

    ctx.restore();
  }

  function drawGuard(g) {
    const color = STATE_COLORS[g.state];

    ctx.save();
    ctx.translate(g.x, g.y);

    // Awareness ring
    if (g.awareness > 0.02) {
      ctx.strokeStyle = g.state === "ALERT" ? "#ef4444" : "#f59e0b";
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.arc(0, 0, g.r + 6, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * g.awareness);
      ctx.stroke();
    }

    ctx.rotate(g.angle);
    ctx.fillStyle = "#111827";
    ctx.strokeStyle = color;
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    ctx.arc(0, 0, g.r, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    // Visor / facing indicator
    ctx.fillStyle = color;
    ctx.fillRect(g.r * 0.25, -4, g.r * 0.65, 8);
    ctx.restore();

    // State label above guard
    ctx.save();
    ctx.fillStyle = color;
    ctx.font = "700 9px ui-monospace, SFMono-Regular, Menlo, monospace";
    ctx.textAlign = "center";
    ctx.fillText(g.state, g.x, g.y - g.r - 10);
    ctx.restore();
  }

  function render() {
    drawFloor();
    drawExit();
    for (const g of guards) drawVisionCone(g);
    drawWalls();
    for (const g of guards) drawMemoryMarker(g);
    drawPlayer();
    for (const g of guards) drawGuard(g);
  }

  // Main loop
  let lastTime = performance.now();
  function loop(now) {
    const dt = Math.min((now - lastTime) / 1000, 0.05);
    lastTime = now;

    if (mode === "playing") {
      elapsed += dt;
      updatePlayer(dt);
      for (const g of guards) updateGuard(g, dt);
      updateHud();
    } else if (mode === "start") {
      // Animate patrolling facility behind start overlay
      for (const g of guards) updateGuard(g, dt);
    }

    render();
    requestAnimationFrame(loop);
  }

  // Input handlers
  window.addEventListener("keydown", (e) => {
    if (["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Space"].includes(e.code)) {
      e.preventDefault();
    }
    keys.add(e.code);

    if (e.code === "KeyR" && mode !== "start") {
      resetGame("playing");
    } else if ((e.code === "Enter" || e.code === "Space") && mode === "start") {
      resetGame("playing");
    } else if ((e.code === "Enter" || e.code === "Space") && (mode === "won" || mode === "caught")) {
      resetGame("playing");
    }
  });

  window.addEventListener("keyup", (e) => {
    keys.delete(e.code);
  });

  btnStart.addEventListener("click", () => resetGame("playing"));
  btnRestart.addEventListener("click", () => resetGame("playing"));

  requestAnimationFrame(loop);
})();
