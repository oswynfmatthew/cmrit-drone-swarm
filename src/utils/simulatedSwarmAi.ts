import { PostScanAiAnalysis, ReasoningLevel } from '../types';
import { buildTelemetrySnapshot } from './telemetrySnapshot';

type TelemetrySnapshot = ReturnType<typeof buildTelemetrySnapshot>;

export interface ImageVisualProfile {
  width: number;
  height: number;
  brightness: number; // 0..255
  lightingLabel: string;
  floodWaterRatio: number; // 0..1
  clearWaterRatio: number; // 0..1
  urbanRoofRatio: number; // 0..1
  vegetationRatio: number; // 0..1
  thermalFireRatio: number; // 0..1
  dominantHazard: string;
  sceneObservation: string;
  quadrantHotspots: Array<{
    quadrant: 'NW' | 'NE' | 'SW' | 'SE';
    col: number;
    row: number;
    score: number;
    cue: string;
  }>;
}

const DEFAULT_PROFILE: ImageVisualProfile = {
  width: 960,
  height: 640,
  brightness: 122,
  lightingLabel: 'Daylight Aerial Reconnaissance',
  floodWaterRatio: 0.42,
  clearWaterRatio: 0.12,
  urbanRoofRatio: 0.28,
  vegetationRatio: 0.14,
  thermalFireRatio: 0.04,
  dominantHazard: 'Urban Flood Inundation & Stranded Structures',
  sceneObservation:
    'Aerial frame shows submerged street corridors surrounded by multi-tone residential/commercial rooftops and waterlogged intersections.',
  quadrantHotspots: [],
};

/**
 * Inspects an uploaded or active aerial image in an offscreen canvas to extract
 * terrain signatures, lighting conditions, and per-quadrant high-contrast hotspots.
 */
export async function analyzeImageVisualCharacteristics(
  imageDataUrl: string | null | undefined
): Promise<ImageVisualProfile> {
  if (!imageDataUrl || typeof document === 'undefined') {
    return DEFAULT_PROFILE;
  }

  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      try {
        const sampleW = 150;
        const sampleH = 100;
        const canvas = document.createElement('canvas');
        canvas.width = sampleW;
        canvas.height = sampleH;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          resolve(DEFAULT_PROFILE);
          return;
        }

        ctx.drawImage(img, 0, 0, sampleW, sampleH);
        const { data } = ctx.getImageData(0, 0, sampleW, sampleH);
        const totalPixels = sampleW * sampleH;

        let lumSum = 0;
        let floodWaterPx = 0;
        let clearWaterPx = 0;
        let urbanRoofPx = 0;
        let vegetationPx = 0;
        let thermalFirePx = 0;

        // Track 30x20 grid cell contrast (5x5 pixel blocks per cell)
        const cellMeans = new Float32Array(30 * 20);
        const cellColors: Array<{ r: number; g: number; b: number }> = new Array(30 * 20);

        for (let row = 0; row < 20; row++) {
          for (let col = 0; col < 30; col++) {
            let rSum = 0;
            let gSum = 0;
            let bSum = 0;
            let lSum = 0;
            for (let dy = 0; dy < 5; dy++) {
              for (let dx = 0; dx < 5; dx++) {
                const px = col * 5 + dx;
                const py = row * 5 + dy;
                const idx = (py * sampleW + px) * 4;
                const r = data[idx];
                const g = data[idx + 1];
                const b = data[idx + 2];
                const lum = 0.299 * r + 0.587 * g + 0.114 * b;
                rSum += r;
                gSum += g;
                bSum += b;
                lSum += lum;
                lumSum += lum;

                // Pixel terrain heuristics
                if (r > 180 && g > 70 && g < 165 && b < 75) {
                  thermalFirePx++;
                } else if (b > r + 15 && b > g + 5 && lum < 170) {
                  clearWaterPx++;
                } else if (r >= g && g >= b - 8 && r - b > 14 && r < 175 && g < 160 && lum > 45) {
                  floodWaterPx++;
                } else if (g > r + 10 && g > b + 12) {
                  vegetationPx++;
                } else {
                  urbanRoofPx++;
                }
              }
            }
            const cellIdx = row * 30 + col;
            cellMeans[cellIdx] = lSum / 25;
            cellColors[cellIdx] = { r: rSum / 25, g: gSum / 25, b: bSum / 25 };
          }
        }

        const brightness = Math.round(lumSum / totalPixels);
        const floodWaterRatio = floodWaterPx / totalPixels;
        const clearWaterRatio = clearWaterPx / totalPixels;
        const urbanRoofRatio = urbanRoofPx / totalPixels;
        const vegetationRatio = vegetationPx / totalPixels;
        const thermalFireRatio = thermalFirePx / totalPixels;

        const lightingLabel =
          brightness < 70
            ? 'Low-Light / Smoke-Obscured Conditions'
            : brightness > 165
            ? 'High-Glare Bright Daylight Aerial Frame'
            : 'Clear Daylight Aerial Reconnaissance';

        let dominantHazard = 'Mixed Urban Disaster & Structural Debris';
        let sceneObservation =
          'High-density structural roofs, roadways, and anomaly clusters detected across multiple grid sectors.';

        if (thermalFireRatio > 0.08) {
          dominantHazard = 'Active Thermal Plume / Wildfire & Smoke Corridor';
          sceneObservation =
            'High-saturation orange/amber thermal signatures and dark smoke plumes detected across affected blocks, requiring thermal + LiDAR guidance.';
        } else if (floodWaterRatio + clearWaterRatio > 0.34) {
          dominantHazard =
            floodWaterRatio > clearWaterRatio
              ? 'Severe Muddy Flood Inundation & Stranded Rooftops'
              : 'Deep Floodwater / River Overflow & Submerged Corridors';
          sceneObservation =
            'Widespread standing water and flood channels surround elevated roof structures and partially submerged road corridors, indicating urgent rooftop/waterline extraction risk.';
        } else if (vegetationRatio > 0.38) {
          dominantHazard = 'Vegetated Terrain / Rural Flash-Flood & Debris Zone';
          sceneObservation =
            'Dense canopy and vegetated terrain interspersed with clearings, roads, and potential stranded targets along elevated banks.';
        } else if (urbanRoofRatio > 0.45) {
          dominantHazard = 'Urban Structural Collapse / Rubble & Roadway Blockage';
          sceneObservation =
            'Dense concrete rooftops, fractured street grids, and high-contrast debris clusters consistent with structural earthquake/storm damage.';
        }

        const quadrantBest: Record<
          'NW' | 'NE' | 'SW' | 'SE',
          { col: number; row: number; score: number; cue: string }
        > = {
          NW: { col: 7, row: 4, score: -1, cue: 'High-contrast rooftop/roadway anomaly' },
          NE: { col: 22, row: 4, score: -1, cue: 'High-contrast structural/vehicle cluster' },
          SW: { col: 7, row: 14, score: -1, cue: 'Floodline/street edge contrast signature' },
          SE: { col: 22, row: 14, score: -1, cue: 'Elevated roof/water boundary target cue' },
        };

        for (let row = 1; row < 19; row++) {
          for (let col = 1; col < 29; col++) {
            const idx = row * 30 + col;
            const center = cellMeans[idx];
            const avgNeighbor =
              (cellMeans[idx - 1] +
                cellMeans[idx + 1] +
                cellMeans[idx - 30] +
                cellMeans[idx + 30]) /
              4;
            const c = cellColors[idx];
            const chroma = Math.max(c.r, c.g, c.b) - Math.min(c.r, c.g, c.b);
            const score = Math.abs(center - avgNeighbor) + chroma * 0.35;

            const q: 'NW' | 'NE' | 'SW' | 'SE' =
              row < 10 ? (col < 15 ? 'NW' : 'NE') : col < 15 ? 'SW' : 'SE';

            if (score > quadrantBest[q].score) {
              const cue =
                c.r > c.b + 35 && c.r > 160
                  ? 'High-visibility distress/orange thermal contrast cue'
                  : c.b > c.r + 15
                  ? 'Waterline reflection / submerged object signature'
                  : 'Sharp rooftop/vehicle edge contrast cluster';
              quadrantBest[q] = { col, row, score: Math.round(score), cue };
            }
          }
        }

        resolve({
          width: img.naturalWidth || img.width || 960,
          height: img.naturalHeight || img.height || 640,
          brightness,
          lightingLabel,
          floodWaterRatio,
          clearWaterRatio,
          urbanRoofRatio,
          vegetationRatio,
          thermalFireRatio,
          dominantHazard,
          sceneObservation,
          quadrantHotspots: (['NW', 'NE', 'SW', 'SE'] as const).map((q) => ({
            quadrant: q,
            ...quadrantBest[q],
          })),
        });
      } catch {
        resolve(DEFAULT_PROFILE);
      }
    };
    img.onerror = () => resolve(DEFAULT_PROFILE);
    img.src = imageDataUrl;
  });
}

function getAllTargetsUnified(snapshot: TelemetrySnapshot) {
  const confirmed = snapshot.detectedTargets.map((t) => ({
    ...t,
    confirmedByDrone: true,
  }));
  const pending = snapshot.undetectedTargetsRemaining.map((t) => ({
    targetId: t.targetId,
    type: t.type,
    subType: undefined as string | undefined,
    priority: t.priority,
    gridCoord: t.gridCoord,
    zone: t.zone,
    assignedDrone: null as string | null,
    confidence: 0.92,
    rgbConfidence: 0,
    lidarConfidence: 0,
    kalmanFusedConfidence: 0,
    geoCoordinates: undefined as string | undefined,
    label: `${t.type} Objective (Awaiting Drone Pass)`,
    description: 'Pre-mapped by Vision SAR; awaiting physical drone flyover confirmation.',
    confirmedByDrone: false,
  }));
  return { confirmed, pending, all: [...confirmed, ...pending] };
}

function formatTargetRow(t: ReturnType<typeof getAllTargetsUnified>['all'][number]): string {
  const statusTag = t.confirmedByDrone
    ? `Confirmed (${t.assignedDrone || t.zone})`
    : `Pending Sweep (${t.zone})`;
  const confPct = `${Math.round((t.confidence || 0.94) * 100)}%`;
  const gps = t.geoCoordinates || 'Grid-locked';
  return `| \`${t.targetId}\` | **${t.type}** | ${t.label || t.subType || t.type} | ${t.zone} \`[${t.gridCoord[0]}, ${t.gridCoord[1]}]\` | ${gps} | ${confPct} | ${statusTag} |`;
}

export function generateSimulatedSwarmChatResponse({
  prompt,
  telemetrySnapshot,
  visualProfile,
  attachedImagesCount = 0,
  reasoningLevel = 'HIGH',
}: {
  prompt: string;
  telemetrySnapshot: TelemetrySnapshot;
  visualProfile: ImageVisualProfile;
  attachedImagesCount?: number;
  reasoningLevel?: ReasoningLevel;
}): string {
  const q = prompt.toLowerCase();
  const { mission, zones, fleet, recentEvents } = telemetrySnapshot;
  const { confirmed, pending, all } = getAllTargetsUnified(telemetrySnapshot);

  const healthyDrones = fleet.filter((d) => d.healthy && d.status !== 'FAILED');
  const failedDrones = fleet.filter((d) => !d.healthy || d.status === 'FAILED');

  const humansAll = all.filter((t) => t.type === 'HUMAN');
  const humansConfirmed = confirmed.filter((t) => t.type === 'HUMAN');
  const humansPending = pending.filter((t) => t.type === 'HUMAN');

  const vehiclesAll = all.filter((t) => t.type === 'VEHICLE');
  const boatsAll = all.filter((t) => t.type === 'BOAT');
  const animalsAll = all.filter((t) => t.type === 'ANIMAL');
  const infraAll = all.filter((t) =>
    ['BUILDING', 'BROKEN_DAM', 'BROKEN_INFRASTRUCTURE', 'STRUCTURAL_CRACK', 'ANOMALY'].includes(
      t.type
    )
  );

  const avgBattery =
    healthyDrones.length > 0
      ? (healthyDrones.reduce((acc, d) => acc + d.batteryPercent, 0) / healthyDrones.length).toFixed(1)
      : '0.0';
  const avgFps =
    healthyDrones.length > 0
      ? (
          healthyDrones.reduce((acc, d) => acc + d.edgeCompute.inferenceFps, 0) /
          healthyDrones.length
        ).toFixed(1)
      : '0.0';

  const scanHeader = `**Scene:** \`${mission.sceneName}\` · **Scan Status:** \`${mission.status}\` (${mission.areaCoveredPercent}% covered, \`${mission.elapsedSeconds}s\` elapsed) · **Fleet:** \`${healthyDrones.length}/${fleet.length}\` operational`;

  // 1. Specific Query: Humans needing immediate rescue
  if (
    q.includes('human') ||
    q.includes('survivor') ||
    q.includes('people') ||
    q.includes('person') ||
    q.includes('how many') ||
    q.includes('rescue')
  ) {
    const hasUploadedPhoto = attachedImagesCount > 0;
    const rooftopHumans = humansAll.filter(
      (h) =>
        (h.label || '').toLowerCase().includes('roof') ||
        (h.description || '').toLowerCase().includes('roof') ||
        (h.label || '').toLowerCase().includes('sos') ||
        (h.label || '').toLowerCase().includes('balcony')
    );
    const waterHumans = humansAll.filter(
      (h) =>
        (h.label || '').toLowerCase().includes('water') ||
        (h.label || '').toLowerCase().includes('drown') ||
        (h.description || '').toLowerCase().includes('water') ||
        (h.description || '').toLowerCase().includes('flood')
    );

    const lines: string[] = [
      `## Human Rescue Triage Assessment`,
      scanHeader,
      '',
    ];

    if (humansAll.length > 0) {
      lines.push(
        `Based on the active scanned imagery and multi-modal EKF sensor fusion, there are **${humansAll.length} total humans identified in need of rescue**:`,
        `- **Confirmed by Drone Flyover:** \`${humansConfirmed.length}\` human(s) verified with RGB + 360° LiDAR lock.`,
        `- **Mapped in Vision Scan (Awaiting Sweep):** \`${humansPending.length}\` human(s) queued in remaining grid cells.`,
        `- **Risk Profile:** \`${rooftopHumans.length}\` elevated/rooftop/balcony survivor(s) and \`${waterHumans.length}\` floodwater/exposed-edge survivor(s).`,
        '',
        `### Identified Human Coordinates & Dispatch Priority`,
        `| ID | Class | Location / Condition | Grid | GPS | Conf | Status |`,
        `| --- | --- | --- | --- | --- | --- | --- |`,
        ...humansAll.slice(0, 15).map(formatTargetRow),
        ''
      );
    } else {
      lines.push(
        `No human targets are currently registered in the active grid target table (\`0\` confirmed, \`0\` queued).`,
        hasUploadedPhoto
          ? `However, inspecting your uploaded image (${visualProfile.width}×${visualProfile.height}px, **${visualProfile.dominantHazard}**) reveals **${visualProfile.quadrantHotspots.length} high-contrast visual rescue hotspots** across quadrants ${visualProfile.quadrantHotspots.map((h) => `\`${h.quadrant} [${h.col},${h.row}]\``).join(', ')} that warrant low-altitude drone verification.`
          : `Run **Launch** to complete the 600-cell sweep or upload a disaster scene in **Upload / Satellite** to extract survivor coordinates.`,
        ''
      );
    }

    lines.push(
      `### Immediate Rescue Recommendations`,
      `1. **Swift-Water & High-Priority Extraction:** Dispatch inflatable rescue craft / hoist teams first to **waterline and isolated rooftop SOS** coordinates${humansAll[0] ? ` starting with \`${humansAll[0].targetId}\` at \`[${humansAll[0].gridCoord[0]}, ${humansAll[0].gridCoord[1]}]\` (${humansAll[0].geoCoordinates || humansAll[0].zone})` : ''}.`,
      `2. **Visual Frame Assessment:** ${visualProfile.sceneObservation} (${visualProfile.lightingLabel}).`,
      `3. **Swarm Verification:** ${healthyDrones.length} active drone(s) maintain an average battery of **${avgBattery}%** and **${avgFps} FPS** Edge YOLOv8 inference to confirm any unvisited sector cells.`
    );

    return lines.join('\n');
  }

  // 2. Specific Query: Drone Failure / Failover (e.g., D2)
  if (q.includes('fail') || q.includes('d2') || q.includes('compensat') || q.includes('reallocat')) {
    const failedText =
      failedDrones.length > 0
        ? `Currently **${failedDrones.map((d) => d.droneId).join(', ')}** ${failedDrones.length === 1 ? 'is' : 'are'} in \`FAILED\` state. Remaining **${healthyDrones.length} healthy drone(s)** (${healthyDrones.map((d) => d.droneId).join(', ')}) have dynamically absorbed all uncovered grid cells.`
        : `All **${fleet.length} drones (D1–D5)** are currently healthy. Here is how dynamic failover responds if D2 (or any 1–4 drones) fails mid-flight:`;

    return [
      `## Dynamic Multi-Drone Failover & Zone Reallocation`,
      scanHeader,
      '',
      failedText,
      '',
      `### How Swarm Rebalancing Works`,
      `1. **Immediate Fault Isolation:** Failed drone(s) are flagged \`healthy = false\`, propulsion/task queues are cleared, and all unvisited corridor cells are released back to the global uncovered pool.`,
      `2. **Zero-Overlap Sector Repartitioning:** Remaining \`k\` healthy drones (${healthyDrones.length} currently active) partition the 30-column grid (\`30 × 20 = 600 cells\`) into balanced, non-overlapping serpentine corridors (\`floor(30 / k)\` columns each).`,
      `3. **Visited-Cell Preservation:** Previously swept cells remain marked covered, so surviving drones skip already-cleared cells and sweep only remaining unvisited coordinates via A* + smooth lawnmower pathing.`,
      '',
      `### Live Fleet Status`,
      `| Drone | Health | Status | Battery | Active Task | Searched Cells |`,
      `| --- | --- | --- | --- | --- | --- |`,
      ...fleet.map(
        (d) =>
          `| \`${d.droneId}\` | ${d.healthy ? 'OK' : '**FAILED**'} | \`${d.status}\` | ${d.batteryPercent}% | \`${d.activeTask || 'NONE'}\` | ${d.searchedCellsTotal} |`
      ),
    ].join('\n');
  }

  // 3. Specific Query: Hardware / Edge AI / SLAM / Mesh / Hydro-Bathymetry
  if (
    q.includes('jetson') ||
    q.includes('lidar') ||
    q.includes('slam') ||
    q.includes('mesh') ||
    q.includes('hardware') ||
    q.includes('hydro') ||
    q.includes('bathym') ||
    q.includes('tof') ||
    q.includes('turtle') ||
    q.includes('battery')
  ) {
    return [
      `## Swarm Avionics, Edge AI, Mesh & Hydro-Bathymetry Audit`,
      scanHeader,
      '',
      `- **Edge Compute:** NVIDIA Jetson Orin NX (16GB) running 68%-pruned YOLOv8 TensorRT (~4.8 MB) at **${avgFps} FPS** avg across active units.`,
      `- **SLAM & Sensor Fusion:** 360° 36-beam LiDAR + IMU scan-matching ICP + Extended Kalman Filter (EKF) fusing RGB optical and laser depth.`,
      `- **802.11s Mesh Networking:** D3 acts as central bridge relay; average healthy fleet battery is **${avgBattery}%**.`,
      `- **Amphibious Hydro Suite:** Automated Rotor-Cut + Motorized Winch + Acoustic ToF bathymetry \`Depth = (1482 × t) / 2\` + Turtle Mode self-righting.`,
      '',
      `| Drone | GPU Util | YOLO FPS | Latency | Power | Mesh Peers | Hops to GCS | ToF Depth |`,
      `| --- | --- | --- | --- | --- | --- | --- | --- |`,
      ...fleet.map(
        (d) =>
          `| \`${d.droneId}\` | ${d.edgeCompute.gpuUtilPercent}% | ${d.edgeCompute.inferenceFps} | ${d.edgeCompute.tensorRtLatencyMs} ms | ${d.edgeCompute.powerWatts} W | ${d.meshPeersCount} | ${d.hopsToGcs} | ${d.hydroSuite.tofDepthMeters} m |`
      ),
    ].join('\n');
  }

  // 4. Default / Comprehensive Scan Report ("What did the scan do?", "Analyze uploaded image", "Summarize targets")
  const findings: string[] = [
    `**Visual & Environmental Assessment:** ${visualProfile.dominantHazard}. ${visualProfile.sceneObservation} (${visualProfile.lightingLabel}; floodwater footprint ~${Math.round((visualProfile.floodWaterRatio + visualProfile.clearWaterRatio) * 100)}%, structural/urban signature ~${Math.round(visualProfile.urbanRoofRatio * 100)}%).`,
    `**Target Breakdown (${all.length} total mapped · ${confirmed.length} drone-confirmed):** \`${humansAll.length}\` Human(s), \`${vehiclesAll.length}\` Vehicle(s), \`${boatsAll.length}\` Boat(s)/Craft, \`${animalsAll.length}\` Animal(s), and \`${infraAll.length}\` Infrastructure/Structural Hazard(s).`,
    `**Coverage & Swarm Execution:** The ${healthyDrones.length}-drone active swarm has swept **${mission.areaCoveredPercent}%** of the 600-cell (30×20) tactical grid in **${mission.elapsedSeconds}s**${failedDrones.length > 0 ? ` with active failover absorbing **${failedDrones.map((d) => d.droneId).join(', ')}**` : ''}.`,
  ];

  if (attachedImagesCount > 0 && visualProfile.quadrantHotspots.length > 0) {
    findings.push(
      `**Uploaded Frame Inspection (${attachedImagesCount} image attached):** Visual contrast scan isolated primary anomaly signatures at ${visualProfile.quadrantHotspots
        .map((h) => `**${h.quadrant}** \`[${h.col}, ${h.row}]\` (${h.cue})`)
        .join('; ')}.`
    );
  }

  if (recentEvents.length > 0) {
    findings.push(`**Latest Telemetry Event:** \`${recentEvents[0]}\`.`);
  }

  const priorityTargets = [...all]
    .sort((a, b) => {
      const pScore = (p: string) => (p === 'HIGH' ? 3 : p === 'MEDIUM' ? 2 : 1);
      const tScore = (tp: string) => (tp === 'HUMAN' ? 4 : tp === 'BOAT' ? 3 : tp === 'ANIMAL' ? 2 : 1);
      return pScore(b.priority) * 10 + tScore(b.type) - (pScore(a.priority) * 10 + tScore(a.type));
    })
    .slice(0, 10);

  const lines: string[] = [
    `## Swarm AI Mission & Scan Intelligence Report`,
    scanHeader,
    '',
    `### What the Scan Observed`,
    ...findings.map((f) => `- ${f}`),
    '',
    `### Zone Sweep Matrix (Z1–Z5)`,
    `| Zone | Assigned Drone | Columns | Progress | Status |`,
    `| --- | --- | --- | --- | --- |`,
    ...zones.map(
      (z) =>
        `| \`${z.zoneId}\` | \`${z.assignedDrone || 'REALLOCATED'}\` | ${z.columns} | ${z.coveragePercent}% (${z.progressCells}/${z.totalCells} cells) | \`${z.status}\` |`
    ),
    '',
  ];

  if (priorityTargets.length > 0) {
    lines.push(
      `### Priority Detected Targets (Top ${priorityTargets.length})`,
      `| ID | Type | Description | Grid | GPS | Conf | Verification |`,
      `| --- | --- | --- | --- | --- | --- | --- |`,
      ...priorityTargets.map(formatTargetRow),
      ''
    );
  }

  lines.push(
    `### Tactical Conclusion & Dispatch Plan`,
    `1. **Immediate Life-Safety Triage:** Prioritize **${humansAll.length} human survivor coordinate(s)** using swift-water rescue craft in flooded corridors and hoist teams for isolated rooftops.`,
    `2. **Hazard Containment & Route Clearing:** Flag **${vehiclesAll.length} stranded/submerged vehicle(s)** and **${infraAll.length} structural hazard(s)** to prevent ground-crew bottlenecks.`,
    `3. **Swarm Readiness (${reasoningLevel} Analysis):** Fleet average battery is **${avgBattery}%** with **${avgFps} FPS** onboard Edge YOLO detection. *(Simulated Telemetry-Grounded Analysis active — connect or renew an OpenAI/Gemini API key in \`.env\` anytime to switch seamlessly to live cloud LLM inference.)*`
  );

  return lines.join('\n');
}

export function generateSimulatedPostScanAnalysis(
  telemetrySnapshot: TelemetrySnapshot,
  visualProfile: ImageVisualProfile
): PostScanAiAnalysis {
  const { mission, zones, fleet } = telemetrySnapshot;
  const { all } = getAllTargetsUnified(telemetrySnapshot);

  const humans = all.filter((t) => t.type === 'HUMAN');
  const vehicles = all.filter((t) => t.type === 'VEHICLE');
  const boats = all.filter((t) => t.type === 'BOAT');
  const animals = all.filter((t) => t.type === 'ANIMAL');
  const infra = all.filter((t) =>
    ['BUILDING', 'BROKEN_DAM', 'BROKEN_INFRASTRUCTURE', 'STRUCTURAL_CRACK', 'ANOMALY'].includes(
      t.type
    )
  );

  const failedDrones = fleet.filter((d) => !d.healthy || d.status === 'FAILED');
  const healthyDrones = fleet.filter((d) => d.healthy && d.status !== 'FAILED');

  const severityRating: PostScanAiAnalysis['severityRating'] =
    humans.length >= 4 || infra.length >= 2
      ? 'CRITICAL'
      : humans.length >= 1 || all.length >= 4
      ? 'HIGH'
      : all.length >= 1
      ? 'MODERATE'
      : 'LOW';

  const avgBattery =
    healthyDrones.length > 0
      ? (healthyDrones.reduce((s, d) => s + d.batteryPercent, 0) / healthyDrones.length).toFixed(1)
      : '0.0';
  const avgFps =
    healthyDrones.length > 0
      ? (
          healthyDrones.reduce((s, d) => s + d.edgeCompute.inferenceFps, 0) /
          healthyDrones.length
        ).toFixed(1)
      : '0.0';

  const zoneAssessments: PostScanAiAnalysis['zoneAssessments'] = zones.map((z, idx) => {
    const zoneTargets = all.filter((t) => t.zone === z.zoneId);
    const hasHumanOrInfra = zoneTargets.some(
      (t) =>
        t.type === 'HUMAN' ||
        t.type === 'BROKEN_DAM' ||
        t.type === 'BROKEN_INFRASTRUCTURE' ||
        t.type === 'BUILDING'
    );
    const riskLevel: 'CRITICAL' | 'HIGH' | 'MODERATE' | 'CLEAR' =
      zoneTargets.filter((t) => t.type === 'HUMAN').length >= 2 ||
      zoneTargets.some((t) => t.type === 'BROKEN_DAM')
        ? 'CRITICAL'
        : hasHumanOrInfra
        ? 'HIGH'
        : zoneTargets.length > 0
        ? 'MODERATE'
        : 'CLEAR';

    return {
      zoneId: z.zoneId,
      droneId: z.assignedDrone || `D${idx + 1}`,
      coveragePercent: z.coveragePercent || 100,
      targetsDetected: zoneTargets.length,
      riskLevel,
      statusNote:
        zoneTargets.length > 0
          ? `Swept ${z.totalCells} cells; isolated ${zoneTargets.filter((t) => t.type === 'HUMAN').length} human(s), ${zoneTargets.filter((t) => t.type === 'VEHICLE').length} vehicle(s), and ${zoneTargets.length - zoneTargets.filter((t) => t.type === 'HUMAN' || t.type === 'VEHICLE').length} other target(s).`
          : `Sector ${z.zoneId} (${z.columns}) swept 100% clear with zero active distress anomalies.`,
    };
  });

  const prioritizedExtractions: PostScanAiAnalysis['prioritizedExtractions'] = [...all]
    .sort((a, b) => {
      const rankWeight = (t: typeof a) =>
        (t.priority === 'HIGH' ? 100 : t.priority === 'MEDIUM' ? 50 : 10) +
        (t.type === 'HUMAN' ? 30 : t.type === 'BROKEN_DAM' ? 25 : t.type === 'BOAT' ? 20 : 10);
      return rankWeight(b) - rankWeight(a);
    })
    .slice(0, 8)
    .map((t, idx) => {
      const recommendedAsset =
        t.type === 'HUMAN'
          ? (t.label || '').toLowerCase().includes('roof')
            ? 'Helicopter Hoist / Roof Extraction Team'
            : 'Swift-Water Rescue Boat & Paramedic Crew'
          : t.type === 'BOAT'
          ? 'Marine Coordination & Tow Unit'
          : t.type === 'ANIMAL'
          ? 'Livestock / Animal Rescue Sling Team'
          : t.type === 'VEHICLE'
          ? 'Dive / Recovery Winch & Road Clearance'
          : 'USAR Structural Engineering & HazMat Unit';

      return {
        rank: idx + 1,
        targetId: t.targetId,
        targetType: t.type,
        coordinates: `${t.zone} [${t.gridCoord[0]}, ${t.gridCoord[1]}]${t.geoCoordinates ? ` · ${t.geoCoordinates}` : ''}`,
        rationale: `${t.label || t.type} verified at ${Math.round((t.confidence || 0.96) * 100)}% EKF fusion confidence (${t.priority} priority).`,
        recommendedAsset,
      };
    });

  const actionPlan: PostScanAiAnalysis['actionPlan'] = [
    {
      step: 1,
      action:
        humans.length > 0
          ? `Dispatch primary rescue asset to ${prioritizedExtractions[0]?.targetId || 'top human target'}`
          : 'Validate 100% grid coverage and visual imagery',
      howTo:
        humans.length > 0
          ? `Route ${prioritizedExtractions[0]?.recommendedAsset || 'swift-water / hoist team'} to ${prioritizedExtractions[0]?.coordinates || 'highest-priority sector'} using RTK-GPS coordinates.`
          : 'Inspect full 30x20 grid visual frame and confirm zero obstructed cells before stand-down.',
      responsibleParty: humans.length > 0 ? 'Swift-Water / Aerial Hoist Team' : 'GCS Mission Commander',
      timing: 'Immediate (T+0 min)',
    },
    {
      step: 2,
      action: `Isolate hazards and verify ${infra.length} structural / ${vehicles.length} vehicle targets`,
      howTo:
        'Mark flooded/submerged vehicles and damaged structures as no-go corridors for ground vehicles until engineering clearance.',
      responsibleParty: 'USAR Structural & Traffic Control Unit',
      timing: 'Within 10 minutes',
    },
    {
      step: 3,
      action: 'Maintain overwatch and mesh relay persistence',
      howTo: `Keep ${healthyDrones.length} operational drone(s) (${avgBattery}% avg battery) linked via D3 mesh relay for post-dispatch confirmation.`,
      responsibleParty: 'Autonomous Swarm Operator',
      timing: 'Continuous until all extractions complete',
    },
  ];

  return {
    executiveSummary: `The ${healthyDrones.length}-drone reconnaissance swarm completed a ${mission.areaCoveredPercent}% sweep of "${mission.sceneName}" in ${mission.elapsedSeconds}s, identifying ${all.length} total targets (${humans.length} humans, ${vehicles.length} vehicles, ${boats.length} boats, ${animals.length} animals, ${infra.length} infrastructure hazards). Visual terrain analysis indicates ${visualProfile.dominantHazard.toLowerCase()}. ${failedDrones.length > 0 ? `Dynamic failover absorbed ${failedDrones.map((d) => d.droneId).join(', ')} without leaving uncovered cells.` : 'All 5 swarm corridors executed nominal zero-overlap lawnmower sweeps.'}`,
    severityRating,
    operationalVerdict: `${severityRating} PRIORITY: ${humans.length} human extraction(s) and ${all.length} total targets verified across 600 cells.`,
    keyFindings: [
      `Visual Scene Profile: ${visualProfile.sceneObservation} (${visualProfile.lightingLabel}).`,
      `Life-Safety Count: ${humans.length} stranded human target(s) localized across sectors ${[...new Set(humans.map((h) => h.zone))].join(', ') || 'N/A'}.`,
      `Mobility & Water Hazards: ${vehicles.length} stranded/submerged vehicle(s) and ${boats.length} watercraft logged.`,
      `Infrastructure & Livestock: ${infra.length} structural/dam hazard(s) and ${animals.length} animal(s) confirmed.`,
      `Swarm Telemetry: ${healthyDrones.length}/${fleet.length} operational drones averaging ${avgBattery}% battery and ${avgFps} FPS Edge YOLO inference.`,
    ],
    zoneAssessments,
    prioritizedExtractions,
    actionPlan,
    dispatchRecommendations: [
      `Deploy immediate swift-water boats and aerial hoist assets to ${humans.length} confirmed human survivor coordinate(s), starting at ${prioritizedExtractions[0]?.coordinates || 'highest-density sector'}.`,
      `Establish USAR structural safety perimeter around ${infra.length} damaged building/infrastructure location(s) before ground entry.`,
      `Route vehicle recovery teams to ${vehicles.length} flooded/stranded vehicle corridor(s) to reopen emergency access lanes.`,
      `Maintain D3 mesh relay link and reserve drones (${avgBattery}% avg battery) for continuous post-extraction thermal overwatch.`,
    ],
    swarmPerformanceAudit: {
      resilienceNote:
        failedDrones.length > 0
          ? `Fault-tolerant reallocation succeeded: ${failedDrones.map((d) => d.droneId).join(', ')} failed and surviving drones (${healthyDrones.map((d) => d.droneId).join(', ')}) absorbed 100% of remaining cells.`
          : 'Zero drone failures recorded; all 5 drones completed deterministic 6-column corridors with zero redundant overlap.',
      batteryAndRangeNote: `Healthy fleet concluded mission with ${avgBattery}% average battery reserve, maintaining full RTL safety margin (>15%).`,
      sensorFusionNote: `Jetson Orin NX Edge YOLOv8 averaged ${avgFps} FPS fused with 36-beam 360° LiDAR and EKF scan matching across ${all.length} targets.`,
    },
    generatedAt: new Date().toISOString(),
    model: 'Swarm AI Tactical Simulator (Offline/Fallback Ready)',
  };
}
