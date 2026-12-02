import express from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';

if (fs.existsSync('.env') && typeof (process as any).loadEnvFile === 'function') {
  try {
    (process as any).loadEnvFile('.env');
  } catch {
    // Ignore optional .env load failure
  }
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 3000;

// Support large image payloads
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));

const OPENAI_MODEL = process.env.OPENAI_MODEL || 'gpt-6-luna';
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-4-hydrogen';

function getGeminiClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) return null;
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

function normalizeJsonSchema(schema: any): any {
  const typeMap: Record<string, string> = {
    OBJECT: 'object',
    ARRAY: 'array',
    STRING: 'string',
    NUMBER: 'number',
    INTEGER: 'integer',
    BOOLEAN: 'boolean',
  };
  const normalized = { ...schema };
  if (typeof normalized.type === 'string') {
    normalized.type = typeMap[normalized.type] || normalized.type;
  }
  if (normalized.properties) {
    normalized.properties = Object.fromEntries(
      Object.entries(normalized.properties).map(([key, value]) => [key, normalizeJsonSchema(value)])
    );
    normalized.required = Object.keys(normalized.properties);
    normalized.additionalProperties = false;
  }
  if (normalized.items) normalized.items = normalizeJsonSchema(normalized.items);
  return normalized;
}

function inputImagePart(part: { inlineData: { mimeType: string; data: string } }) {
  return {
    type: 'input_image',
    image_url: `data:${part.inlineData.mimeType};base64,${part.inlineData.data}`,
    detail: 'high',
  };
}

function responseText(response: any): string {
  const text = response?.output
    ?.flatMap((item: any) => item.content || [])
    ?.find((content: any) => content.type === 'output_text')?.text;
  if (typeof text !== 'string' || !text.trim()) {
    throw new Error(response?.incomplete_details?.reason === 'max_output_tokens'
      ? 'The AI response was too long. Please try again.'
      : 'The AI returned an empty response. Please try again.');
  }
  return text;
}

async function openAIRequest(payload: Record<string, unknown>, signal?: AbortSignal): Promise<any> {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    const error: any = new Error('OpenAI API key is not configured. Add OPENAI_API_KEY to this Vercel project’s Environment Variables.');
    error.status = 503;
    throw error;
  }
  const response = await fetch('https://api.openai.com/v1/responses', {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: OPENAI_MODEL, ...payload }),
    signal,
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error: any = new Error(data?.error?.message || `OpenAI API request failed (HTTP ${response.status}).`);
    error.status = response.status;
    throw error;
  }
  return data;
}

// Helper: Parse JSON detections even if truncated mid-array
function safeParseDetections(textOutput: string): any[] {
  const cleaned = textOutput.replace(/```json/gi, '').replace(/```/g, '').trim();
  try {
    const parsed = JSON.parse(cleaned);
    return Array.isArray(parsed?.detections) ? parsed.detections : [];
  } catch {
    const objects: any[] = [];
    const objRegex = /\{[^{}]*"box_2d"\s*:\s*\[[^\]]+\][^{}]*\}/g;
    const matches = cleaned.match(objRegex);
    if (matches) {
      for (const m of matches) {
        try {
          objects.push(JSON.parse(m));
        } catch {
          // ignore malformed fragment
        }
      }
    }
    return objects;
  }
}

// Helper: Run promise-returning tasks with bounded concurrency and retry on transient/429 errors
async function runWithConcurrencyAndRetry<T>(
  tasks: Array<() => Promise<T>>,
  concurrency: number = 4
): Promise<Array<{ status: 'fulfilled'; value: T } | { status: 'rejected'; reason: any }>> {
  const results: Array<{ status: 'fulfilled'; value: T } | { status: 'rejected'; reason: any }> =
    new Array(tasks.length);
  let nextIdx = 0;

  const execWithRetry = async (fn: () => Promise<T>): Promise<T> => {
    let lastErr: any;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return await fn();
      } catch (err: any) {
        lastErr = err;
        const msg = String(err?.message || err || '');
        const status = Number(err?.status ?? err?.statusCode);
        const isAuthOrConfig =
          [400, 401, 403].includes(status) ||
          msg.includes('API_KEY_INVALID') ||
          msg.includes('API key not valid') ||
          msg.includes('PERMISSION_DENIED');
        if (isAuthOrConfig) throw err;
        if (attempt === 0) {
          await new Promise((r) => setTimeout(r, 700 + Math.random() * 400));
        }
      }
    }
    throw lastErr;
  };

  const worker = async () => {
    while (true) {
      const idx = nextIdx++;
      if (idx >= tasks.length) break;
      try {
        const value = await execWithRetry(tasks[idx]);
        results[idx] = { status: 'fulfilled', value };
      } catch (reason) {
        console.warn(`Vision pass #${idx} failed:`, (reason as any)?.message || reason);
        results[idx] = { status: 'rejected', reason };
      }
    }
  };

  const workers = Array.from({ length: Math.min(concurrency, tasks.length) }, () => worker());
  await Promise.all(workers);
  return results;
}

// OpenAI / Gemini Vision 600-cell SAR Target Detection Endpoint
app.post('/api/ai/detect-targets', async (req, res) => {
  try {
    const { image, mimeType = 'image/jpeg', tiles } = req.body;

    if (!image) {
      return res.status(400).json({ error: 'Image data is required' });
    }

    const hasOpenAi = Boolean(process.env.OPENAI_API_KEY?.trim());
    const geminiClient = getGeminiClient();

    if (!hasOpenAi && !geminiClient) {
      return res.status(503).json({
        error: 'Neither OPENAI_API_KEY nor GEMINI_API_KEY is configured.',
      });
    }

    const parseDataUrlOrFetch = async (src: string, fallbackMime = 'image/jpeg') => {
      let data = src;
      let resolvedMime = fallbackMime;
      if (src.startsWith('data:')) {
        const match = src.match(/^data:([^;]+);base64,(.+)$/);
        if (match) {
          resolvedMime = match[1];
          data = match[2];
        }
      } else if (src.startsWith('http://') || src.startsWith('https://')) {
        const imgRes = await fetch(src);
        const arrayBuffer = await imgRes.arrayBuffer();
        data = Buffer.from(arrayBuffer).toString('base64');
        resolvedMime = imgRes.headers.get('content-type') || fallbackMime;
      }
      return { inlineData: { mimeType: resolvedMime, data } };
    };

    const fullImagePart = await parseDataUrlOrFetch(image, mimeType);

    // Lean native grounding schemas (deterministic col/row/cell_id computed server-side from box_2d)
    const allTargetsSchema = {
      type: 'OBJECT',
      properties: {
        detections: {
          type: 'ARRAY',
          items: {
            type: 'OBJECT',
            properties: {
              box_2d: {
                type: 'ARRAY',
                items: { type: 'INTEGER' },
                description: 'Tight bounding box [ymin, xmin, ymax, xmax] normalized 0 to 1000',
              },
              type: {
                type: 'STRING',
                enum: ['human', 'vehicle', 'boat', 'animal'],
                description: 'Target class: human, vehicle, boat, or animal',
              },
              sub_type: {
                type: 'STRING',
                description:
                  'Specific category e.g. car, suv, sedan, van, pickup_truck, box_truck, submerged_car, rescue_boat, rooftop_survivor, water_person, livestock',
              },
              confidence: {
                type: 'NUMBER',
                description: 'Confidence score from 0.45 to 1.0',
              },
              description: {
                type: 'STRING',
                description: 'Short visual cue (3-8 words)',
              },
            },
            required: ['box_2d', 'type', 'sub_type', 'confidence', 'description'],
          },
        },
      },
      required: ['detections'],
    };

    const vehicleOnlySchema = {
      type: 'OBJECT',
      properties: {
        detections: {
          type: 'ARRAY',
          items: {
            type: 'OBJECT',
            properties: {
              box_2d: {
                type: 'ARRAY',
                items: { type: 'INTEGER' },
                description: 'Tight bounding box [ymin, xmin, ymax, xmax] normalized 0 to 1000',
              },
              type: {
                type: 'STRING',
                enum: ['vehicle', 'boat'],
                description:
                  'Use "boat" for boats/rafts/dinghies and "vehicle" for all cars/trucks/vans/SUVs/buses',
              },
              sub_type: {
                type: 'STRING',
                description:
                  'Vehicle type: car, sedan, suv, pickup_truck, van, box_truck, bus, submerged_car, submerged_truck, or boat',
              },
              confidence: {
                type: 'NUMBER',
                description: 'Confidence score from 0.45 to 1.0',
              },
              description: {
                type: 'STRING',
                description: 'Short visual cue e.g. white sedan on road or half-submerged black car',
              },
            },
            required: ['box_2d', 'type', 'sub_type', 'confidence', 'description'],
          },
        },
      },
      required: ['detections'],
    };

    const livingOnlySchema = {
      type: 'OBJECT',
      properties: {
        detections: {
          type: 'ARRAY',
          items: {
            type: 'OBJECT',
            properties: {
              box_2d: {
                type: 'ARRAY',
                items: { type: 'INTEGER' },
                description: 'Tight bounding box [ymin, xmin, ymax, xmax] normalized 0 to 1000',
              },
              type: {
                type: 'STRING',
                enum: ['human', 'animal'],
                description: 'Target class: human or animal',
              },
              sub_type: {
                type: 'STRING',
                description:
                  'rooftop_survivor, water_person, pedestrian, rescuer, livestock, dog, horse, or other',
              },
              confidence: {
                type: 'NUMBER',
                description: 'Confidence score from 0.50 to 1.0',
              },
              description: {
                type: 'STRING',
                description: 'Short visual cue (3-8 words)',
              },
            },
            required: ['box_2d', 'type', 'sub_type', 'confidence', 'description'],
          },
        },
      },
      required: ['detections'],
    };

    const fullAllPrompt = `Detect ALL humans, vehicles (cars, SUVs, vans, trucks, buses), boats, and animals in this aerial image.
Scan top-to-bottom and left-to-right across every road, flooded street, intersection, driveway, yard, parking area, grassy island, water channel, and rooftop:
- Output ONE separate bounding box [ymin, xmin, ymax, xmax] (0 to 1000) for EVERY individual vehicle — both completely visible dry/parked vehicles AND half-submerged/partially underwater vehicles.
- Output ONE separate bounding box for EVERY individual human (never group multiple people on a roof into a single box).
- Output ONE separate bounding box for EVERY boat/raft and visible animal/livestock.
Never confuse a whole house/building roof with a vehicle.`;

    const buildVehicleOnlyPrompt = (regionScope?: string) =>
      `Detect EVERY SINGLE vehicle and watercraft in ${
        regionScope ? `this zoomed ${regionScope} aerial crop` : 'this aerial image'
      } with 100% recall — DO NOT MISS A SINGLE OBVIOUS OR HALF-SUBMERGED CAR!

Systematic street-by-street & yard-by-yard sweep (scan from top edge y=0 down to bottom edge y=1000, left to right):
1. Clearly visible cars, sedans, SUVs, hatchbacks, vans, pickup trucks, delivery/box trucks, buses on roads, intersections, shoulders, driveways, yards, and parking lots.
2. Half-submerged & heavily flooded cars/trucks in murky brown water — including vehicles where only the roof, windshield glare, hood, trunk, or truck bed breaks the surface, plus dark cars in shadow next to buildings or trees.
3. Boats, inflatable rescue craft, dinghies, and rafts (use type: "boat").
4. Output a SEPARATE tight box_2d [ymin, xmin, ymax, xmax] (normalized 0 to 1000) for EVERY individual vehicle (never merge queued/parked cars into one box, and never stop early after finding only a few!).
5. Exclude building roofs, sheds, air-conditioning units, and debris planks.`;

    const buildLivingOnlyPrompt = (regionScope: string) =>
      `Detect EVERY human and animal in this zoomed ${regionScope} aerial crop with 100% recall.
- Inspect EVERY rooftop (pitched roofs, flat roofs, balconies, porches, near SOS signs or colorful clothing/towels), every flooded street, and open water for stranded people. Output ONE separate box_2d [ymin, xmin, ymax, xmax] (0 to 1000) per distinct person—do NOT merge a group into one box.
- Inspect grassy banks, ridges, yards, and shallow water for cattle, livestock, horses, dogs, or other animals.`;

    const runVisionPass = async (
      part: { inlineData: { mimeType: string; data: string } },
      promptText: string,
      systemInstruction: string,
      schema: any,
      sourcePass: string,
      bounds: [number, number, number, number],
      isTile: boolean,
      _reasoningLevel: 'low' | 'medium' | 'high'
    ) => {
      let rawText = '{}';
      if (hasOpenAi) {
        try {
          const response = await openAIRequest({
            input: [
              { role: 'system', content: [{ type: 'input_text', text: systemInstruction }] },
              { role: 'user', content: [inputImagePart(part), { type: 'input_text', text: promptText }] },
            ],
            reasoning: { effort: _reasoningLevel },
            max_output_tokens: 12000,
            text: {
              format: {
                type: 'json_schema',
                name: 'target_detections',
                strict: true,
                schema: normalizeJsonSchema(schema),
              },
            },
          });
          rawText = responseText(response);
        } catch (oaErr) {
          if (!geminiClient) throw oaErr;
          const geminiThinking =
            _reasoningLevel === 'low'
              ? ThinkingLevel.LOW
              : _reasoningLevel === 'medium'
              ? ThinkingLevel.MEDIUM
              : ThinkingLevel.HIGH;
          const gemRes = await geminiClient.models.generateContent({
            model: GEMINI_MODEL,
            contents: { parts: [part, { text: promptText }] },
            config: {
              systemInstruction,
              thinkingConfig: { thinkingLevel: geminiThinking },
              responseMimeType: 'application/json',
              responseSchema: schema,
            },
          });
          rawText = gemRes.text || '{}';
        }
      } else if (geminiClient) {
        const geminiThinking =
          _reasoningLevel === 'low'
            ? ThinkingLevel.LOW
            : _reasoningLevel === 'medium'
            ? ThinkingLevel.MEDIUM
            : ThinkingLevel.HIGH;
        const gemRes = await geminiClient.models.generateContent({
          model: GEMINI_MODEL,
          contents: { parts: [part, { text: promptText }] },
          config: {
            systemInstruction,
            thinkingConfig: { thinkingLevel: geminiThinking },
            responseMimeType: 'application/json',
            responseSchema: schema,
          },
        });
        rawText = gemRes.text || '{}';
      }

      const rawDetections = safeParseDetections(rawText);
      return rawDetections.map((d: any) => ({
        raw: d,
        sourcePass,
        bounds,
        isTile,
      }));
    };

    const passFactories: Array<() => Promise<any[]>> = [
      () =>
        runVisionPass(
          fullImagePart,
          buildVehicleOnlyPrompt(),
          'You are an exhaustive Aerial Vehicle & Watercraft Object Detector. Your sole mission is to output tight box_2d coordinates for EVERY car, SUV, van, pickup, truck, bus, submerged car, and boat in the image without missing a single clearly visible vehicle.',
          vehicleOnlySchema,
          'full_vehicle',
          [0, 0, 1000, 1000],
          false,
          'medium'
        ),
      () =>
        runVisionPass(
          fullImagePart,
          fullAllPrompt,
          'You are a high-recall Disaster & Aerial Reconnaissance Object Detector. Detect every visible human, vehicle, boat, and animal with tight box_2d coordinates [ymin, xmin, ymax, xmax].',
          allTargetsSchema,
          'full_all',
          [0, 0, 1000, 1000],
          false,
          'low'
        ),
    ];

    // Scan overlapping zoomed quadrants with dedicated Vehicle-Only + Living-Only passes
    if (Array.isArray(tiles) && tiles.length > 0) {
      const tileNames = ['Top-Left', 'Top-Right', 'Bottom-Left', 'Bottom-Right'];
      const validTiles = tiles.slice(0, 4);
      for (let tIdx = 0; tIdx < validTiles.length; tIdx++) {
        const tile = validTiles[tIdx];
        if (!tile?.dataUrl || !Array.isArray(tile.bounds) || tile.bounds.length !== 4) continue;
        const tilePart = await parseDataUrlOrFetch(tile.dataUrl, 'image/jpeg');
        const bounds = tile.bounds as [number, number, number, number];
        const scope = tileNames[tIdx] || `Quadrant ${tIdx + 1}`;

        // Dedicated Vehicle-Only zoomed pass (prevents humans from crowding out clearly visible cars)
        passFactories.push(() =>
          runVisionPass(
            tilePart,
            buildVehicleOnlyPrompt(scope),
            'You are a high-precision zoomed Vehicle & Boat Object Detector. Locate every clearly visible car, truck, van, SUV, half-submerged car, and boat inside this crop.',
            vehicleOnlySchema,
            `tile_vehicle_${tIdx}`,
            bounds,
            true,
            'low'
          )
        );

        // Dedicated Living-Targets zoomed pass (humans & animals)
        passFactories.push(() =>
          runVisionPass(
            tilePart,
            buildLivingOnlyPrompt(scope),
            'You are a high-precision zoomed Survivor & Livestock Object Detector. Locate every individual person and animal inside this crop.',
            livingOnlySchema,
            `tile_living_${tIdx}`,
            bounds,
            true,
            'low'
          )
        );
      }
    }

    const settled = await runWithConcurrencyAndRetry(passFactories, 4);
    const fulfilled = settled.filter(
      (r): r is { status: 'fulfilled'; value: any[] } => r.status === 'fulfilled'
    );
    const rejected = settled.filter(
      (r): r is { status: 'rejected'; reason: any } => r.status === 'rejected'
    );

    if (fulfilled.length === 0 && rejected.length > 0) {
      throw rejected[0].reason;
    }

    const clamp = (val: number, min: number, max: number) => Math.max(min, Math.min(max, val));

    interface MappedDetection {
      id: string;
      type: string;
      sub_type: string;
      box_2d: [number, number, number, number];
      col: number;
      row: number;
      cell_id: number;
      confidence: number;
      description: string;
      sourcePass: string;
      isTile: boolean;
    }

    const allMapped: MappedDetection[] = [];

    for (const resPass of fulfilled) {
      for (const item of resPass.value) {
        const { raw: d, sourcePass, bounds, isTile } = item;
        const [qYmin, qXmin, qYmax, qXmax] = bounds;
        const qH = qYmax - qYmin;
        const qW = qXmax - qXmin;

        if (!Array.isArray(d.box_2d) || d.box_2d.length !== 4) continue;
        const [lymin, lxmin, lymax, lxmax] = d.box_2d.map((n: any) =>
          clamp(Number(n) || 0, 0, 1000)
        );
        const ymin = clamp(Math.round(qYmin + (Math.min(lymin, lymax) / 1000) * qH), 0, 1000);
        const xmin = clamp(Math.round(qXmin + (Math.min(lxmin, lxmax) / 1000) * qW), 0, 1000);
        const ymax = clamp(Math.round(qYmin + (Math.max(lymin, lymax) / 1000) * qH), 0, 1000);
        const xmax = clamp(Math.round(qXmin + (Math.max(lxmin, lxmax) / 1000) * qW), 0, 1000);
        const normalizedBox: [number, number, number, number] = [ymin, xmin, ymax, xmax];

        const boxW = xmax - xmin;
        const boxH = ymax - ymin;
        if (boxW < 3 || boxH < 3 || boxW > 350 || boxH > 350) continue;

        const cx = (xmin + xmax) / 2;
        const cy = (ymin + ymax) / 2;
        const col = clamp(Math.floor((cx / 1000) * 30), 0, 29);
        const row = clamp(Math.floor((cy / 1000) * 20), 0, 19);
        const cell_id = row * 30 + col;

        const rawTypeStr = String(d.type || '').toLowerCase().trim();
        const rawSubStr = String(d.sub_type || '').toLowerCase().trim();

        let normalizedType = 'human';
        if (
          rawTypeStr.includes('boat') ||
          rawTypeStr.includes('raft') ||
          rawTypeStr.includes('dinghy') ||
          rawTypeStr.includes('watercraft') ||
          rawSubStr.includes('boat') ||
          rawSubStr.includes('raft') ||
          rawSubStr.includes('dinghy')
        ) {
          normalizedType = 'boat';
        } else if (
          rawTypeStr.includes('vehicle') ||
          rawTypeStr.includes('car') ||
          rawTypeStr.includes('truck') ||
          rawTypeStr.includes('van') ||
          rawTypeStr.includes('suv') ||
          rawTypeStr.includes('bus') ||
          rawTypeStr.includes('sedan') ||
          rawTypeStr.includes('pickup') ||
          rawTypeStr.includes('auto') ||
          rawTypeStr.includes('taxi') ||
          rawTypeStr.includes('ambulance') ||
          rawTypeStr.includes('tractor') ||
          sourcePass.includes('vehicle')
        ) {
          normalizedType = 'vehicle';
        } else if (
          rawTypeStr.includes('animal') ||
          rawTypeStr.includes('livestock') ||
          rawTypeStr.includes('cattle') ||
          rawTypeStr.includes('cow') ||
          rawTypeStr.includes('dog') ||
          rawTypeStr.includes('horse') ||
          rawTypeStr.includes('sheep')
        ) {
          normalizedType = 'animal';
        }

        if (sourcePass.includes('living') && normalizedType !== 'human' && normalizedType !== 'animal') {
          continue;
        }

        allMapped.push({
          id: '',
          type: normalizedType,
          sub_type: String(d.sub_type || normalizedType),
          box_2d: normalizedBox,
          col,
          row,
          cell_id,
          confidence:
            typeof d.confidence === 'number' ? clamp(d.confidence, 0.45, 1.0) : 0.88,
          description: String(d.description || ''),
          sourcePass,
          isTile,
        });
      }
    }

    // Cross-pass Class-Aware NMS Deduplication:
    // Merges duplicate detections of the same physical object across DIFFERENT passes/tiles,
    // while NEVER merging distinct targets found within the SAME pass!
    const computeIoU = (
      a: [number, number, number, number],
      b: [number, number, number, number]
    ) => {
      const iy1 = Math.max(a[0], b[0]);
      const ix1 = Math.max(a[1], b[1]);
      const iy2 = Math.min(a[2], b[2]);
      const ix2 = Math.min(a[3], b[3]);
      const inter = Math.max(0, iy2 - iy1) * Math.max(0, ix2 - ix1);
      if (inter <= 0) return 0;
      const areaA = Math.max(1, a[2] - a[0]) * Math.max(1, a[3] - a[1]);
      const areaB = Math.max(1, b[2] - b[0]) * Math.max(1, b[3] - b[1]);
      return inter / (areaA + areaB - inter);
    };

    allMapped.sort((a, b) => {
      if (a.isTile !== b.isTile) return a.isTile ? -1 : 1;
      return b.confidence - a.confidence;
    });

    const isVehicleGroup = (t: string) => t === 'vehicle' || t === 'boat';

    const merged: MappedDetection[] = [];
    for (const cand of allMapped) {
      const cCx = (cand.box_2d[1] + cand.box_2d[3]) / 2;
      const cCy = (cand.box_2d[0] + cand.box_2d[2]) / 2;

      const isDuplicate = merged.some((kept) => {
        if (kept.sourcePass === cand.sourcePass) return false;
        const sameGroup =
          kept.type === cand.type || (isVehicleGroup(kept.type) && isVehicleGroup(cand.type));
        if (!sameGroup) return false;
        const iou = computeIoU(kept.box_2d, cand.box_2d);
        if (iou >= 0.3) return true;
        const kCx = (kept.box_2d[1] + kept.box_2d[3]) / 2;
        const kCy = (kept.box_2d[0] + kept.box_2d[2]) / 2;
        const centerDist = Math.hypot(cCx - kCx, cCy - kCy);
        return centerDist <= 18;
      });

      if (!isDuplicate) {
        merged.push(cand);
      }
    }

    const finalDetections = merged.map(({ sourcePass: _sp, isTile: _it, ...rest }, idx) => ({
      ...rest,
      id: `det_${idx + 1}`,
    }));

    return res.json({
      grid_dimensions: { cols: 30, rows: 20, total_cells: 600 },
      detections: finalDetections,
      passesCompleted: fulfilled.length,
      passesFailed: rejected.length,
    });
  } catch (error: any) {
    console.error('Error in /api/ai/detect-targets:', error);
    const classified = classifyOpenAIError(error);
    return res.status(classified.status).json({ error: classified.message });
  }
});

function parseSafeBase64Image(
  imageDataUrl: unknown
): { inlineData: { mimeType: string; data: string } } | null {
  if (typeof imageDataUrl !== 'string') return null;
  const trimmed = imageDataUrl.trim();
  const match = trimmed.match(/^data:(image\/(?:jpeg|jpg|png|webp));base64,([A-Za-z0-9+/=\r\n]+)$/);
  if (!match) return null;
  const mimeType = match[1] === 'image/jpg' ? 'image/jpeg' : match[1];
  const data = match[2].replace(/[\r\n]/g, '');
  if (data.length > 20 * 1024 * 1024) return null;
  return { inlineData: { mimeType, data } };
}

function classifyOpenAIError(error: any): { status: number; message: string } {
  const status = Number(error?.status);
  const rawMsg = String(error?.message || error || 'OpenAI API request failed');
  if (status === 503 || /not configured/i.test(rawMsg)) {
    return { status: 503, message: rawMsg };
  }
  if (status === 401 || status === 403) {
    return { status, message: 'OpenAI rejected the API key. Check OPENAI_API_KEY in Vercel Environment Variables.' };
  }
  if (status === 429) {
    return { status, message: 'OpenAI API rate limit or billing quota reached. Check your OpenAI API usage and billing, then retry.' };
  }
  if (status === 400) {
    return { status, message: `OpenAI could not process this request: ${rawMsg}` };
  }
  if (status >= 500) {
    return { status: 503, message: 'OpenAI is temporarily unavailable. Please retry in a moment.' };
  }
  return { status: status || 500, message: rawMsg };
}

// Post-Scan Structured AI Mission Analysis Endpoint (OpenAI + Gemini + clean { fallback: true } signal)
app.post('/api/ai/mission-analysis', async (req, res) => {
  try {
    const { imageDataUrl, telemetrySnapshot } = req.body ?? {};
    if (!telemetrySnapshot || typeof telemetrySnapshot !== 'object') {
      return res.status(400).json({ error: 'telemetrySnapshot payload is required.' });
    }

    const imagePart = parseSafeBase64Image(imageDataUrl);

    const analysisSchema = {
      type: 'OBJECT',
      properties: {
        executiveSummary: {
          type: 'STRING',
          description: 'Concise 3-4 sentence executive mission briefing summarizing scene damage, survivor locations, and swarm performance.',
        },
        severityRating: {
          type: 'STRING',
          enum: ['CRITICAL', 'HIGH', 'MODERATE', 'LOW'],
        },
        operationalVerdict: {
          type: 'STRING',
          description: 'Short 1-sentence tactical readiness headline.',
        },
        keyFindings: {
          type: 'ARRAY',
          items: { type: 'STRING' },
          description: '4 to 6 specific empirical insights grounded strictly in the observed targets and visual frame.',
        },
        zoneAssessments: {
          type: 'ARRAY',
          items: {
            type: 'OBJECT',
            properties: {
              zoneId: { type: 'STRING' },
              droneId: { type: 'STRING' },
              coveragePercent: { type: 'NUMBER' },
              targetsDetected: { type: 'INTEGER' },
              statusNote: { type: 'STRING' },
              riskLevel: {
                type: 'STRING',
                enum: ['CRITICAL', 'HIGH', 'MODERATE', 'CLEAR'],
              },
            },
            required: ['zoneId', 'droneId', 'coveragePercent', 'targetsDetected', 'statusNote', 'riskLevel'],
          },
        },
        prioritizedExtractions: {
          type: 'ARRAY',
          items: {
            type: 'OBJECT',
            properties: {
              rank: { type: 'INTEGER' },
              targetId: { type: 'STRING' },
              targetType: { type: 'STRING' },
              coordinates: { type: 'STRING' },
              rationale: { type: 'STRING' },
              recommendedAsset: { type: 'STRING' },
            },
            required: ['rank', 'targetId', 'targetType', 'coordinates', 'rationale', 'recommendedAsset'],
          },
          description: 'Top 5-8 highest-priority targets ordered for immediate rescue/response.',
        },
        actionPlan: {
          type: 'ARRAY',
          items: {
            type: 'OBJECT',
            properties: {
              step: { type: 'INTEGER' },
              action: { type: 'STRING' },
              howTo: { type: 'STRING' },
              responsibleParty: { type: 'STRING' },
              timing: { type: 'STRING' },
            },
            required: ['step', 'action', 'howTo', 'responsibleParty', 'timing'],
          },
          description: 'Three to six ordered, concrete next steps. Each says what to do, how to do it, who should do it, and when. If no targets were detected, make the first steps about validating coverage and repeating or supplementing the scan; do not invent a rescue target.',
        },
        dispatchRecommendations: {
          type: 'ARRAY',
          items: { type: 'STRING' },
          description: '4 concrete actionable field commands for rescue boats, K9/SAR teams, engineering, and air support.',
        },
        swarmPerformanceAudit: {
          type: 'OBJECT',
          properties: {
            resilienceNote: { type: 'STRING' },
            batteryAndRangeNote: { type: 'STRING' },
            sensorFusionNote: { type: 'STRING' },
          },
          required: ['resilienceNote', 'batteryAndRangeNote', 'sensorFusionNote'],
        },
      },
      required: [
        'executiveSummary',
        'severityRating',
        'operationalVerdict',
        'keyFindings',
        'zoneAssessments',
        'prioritizedExtractions',
        'actionPlan',
        'dispatchRecommendations',
        'swarmPerformanceAudit',
      ],
    };

    const telemetryText = JSON.stringify(telemetrySnapshot, null, 2).slice(0, 48000);
    const analysisPrompt = `Perform a comprehensive post-scan Search & Rescue + Swarm Telemetry AI Analysis based strictly on this completed mission telemetry and aerial imagery.

TELEMETRY SNAPSHOT:
${telemetryText}

Requirements:
- Cross-reference every zone Z1..Z5 (cols 0-5, 6-11, 12-17, 18-23, 24-29) and exact detected targets (humans, animals, vehicles, broken infrastructure/dam, structural cracks) with GPS & grid coordinates.
- If any drone failed and surviving drones compensated across zones, explicitly evaluate that failover resilience.
- Rank top priority targets (survivors & critical infrastructure hazards first) with concrete rescue assets (swift-water raft, helicopter hoist, structural USAR team, HazMat/engineering).
- Finish with a numbered, operational action plan. For every step state the exact action, how to carry it out, the responsible team, and timing or trigger. Put the safest immediate action first. If no targets were detected, say no rescue target is confirmed and give practical steps to validate coverage, inspect the image, or repeat the scan before dispatching responders.
- Stay strictly factual to the provided telemetry and visual frame.`;

    const systemPrompt =
      'You are a Principal Autonomous Drone Swarm Tactical Commander and Search-and-Rescue Intelligence Analyst. Produce razor-sharp, evidence-grounded post-scan reports without filler or fabricated numbers.';

    // 1. Try existing OpenAI Responses API helper if OPENAI_API_KEY is configured
    if (process.env.OPENAI_API_KEY?.trim()) {
      try {
        const response = await openAIRequest({
          input: [
            { role: 'system', content: [{ type: 'input_text', text: systemPrompt }] },
            {
              role: 'user',
              content: [
                ...(imagePart ? [inputImagePart(imagePart)] : []),
                { type: 'input_text', text: analysisPrompt },
              ],
            },
          ],
          reasoning: { effort: 'high' },
          max_output_tokens: 5000,
          text: {
            format: {
              type: 'json_schema',
              name: 'mission_analysis',
              strict: true,
              schema: normalizeJsonSchema(analysisSchema),
            },
          },
        });

        const rawText = responseText(response);
        const parsed = JSON.parse(rawText);

        return res.json({
          ...parsed,
          generatedAt: new Date().toISOString(),
          model: OPENAI_MODEL,
        });
      } catch (oaErr: any) {
        console.warn('OpenAI mission-analysis unavailable, checking Gemini / fallback:', oaErr?.message || oaErr);
      }
    }

    // 2. Try Gemini API if GEMINI_API_KEY is configured
    const geminiClient = getGeminiClient();
    if (geminiClient) {
      try {
        const geminiParts: any[] = [];
        if (imagePart) geminiParts.push(imagePart);
        geminiParts.push({ text: analysisPrompt });

        const gemSchema = {
          ...analysisSchema,
          type: Type.OBJECT,
        };

        const gemRes = await geminiClient.models.generateContent({
          model: GEMINI_MODEL,
          contents: { parts: geminiParts },
          config: {
            systemInstruction: systemPrompt,
            thinkingConfig: { thinkingLevel: ThinkingLevel.HIGH },
            responseMimeType: 'application/json',
            responseSchema: gemSchema as any,
          },
        });

        const rawText = (gemRes.text || '{}').replace(/```json/gi, '').replace(/```/g, '').trim();
        const parsed = JSON.parse(rawText);

        return res.json({
          ...parsed,
          generatedAt: new Date().toISOString(),
          model: GEMINI_MODEL,
        });
      } catch (gemErr: any) {
        console.warn('Gemini mission-analysis unavailable, switching to simulated analysis:', gemErr?.message || gemErr);
      }
    }

    // 3. Clean fallback signal when neither API key is configured or funded
    return res.json({
      fallback: true,
      reason: 'No funded OpenAI or Gemini API key available; activating client telemetry simulator.',
    });
  } catch (error: any) {
    console.warn('Error in /api/ai/mission-analysis:', error?.message || error);
    const classified = classifyOpenAIError(error);
    return res.json({ fallback: true, reason: classified.message });
  }
});

// Sophisticated Streaming Swarm AI Intelligence Endpoint (OpenAI + Gemini + clean { fallback: true } signal)
app.post('/api/ai/swarm-chat', async (req, res) => {
  try {
    const {
      message,
      history = [],
      telemetrySnapshot,
      imageDataUrl,
      attachedImages = [],
      reasoningLevel = 'HIGH',
    } = req.body ?? {};

    if (typeof message !== 'string' || !message.trim()) {
      return res.status(400).json({ error: 'A non-empty message prompt is required.' });
    }

    const resolvedThinking =
      reasoningLevel === 'LOW' ? 'low' : reasoningLevel === 'MEDIUM' ? 'medium' : 'high';

    const telemetryJson = telemetrySnapshot
      ? JSON.stringify(telemetrySnapshot, null, 2).slice(0, 48000)
      : '{}';

    const systemInstruction = `You are "Swarm AI" — an ultra-advanced Autonomous Reconnaissance Drone Swarm Architect, Tactical SAR Commander, and Embedded Robotics Engineer integrated inside the Autonomous Recon Swarm GCS.

ARCHITECTURE FACTS OF THIS SWARM PLATFORM:
- Fleet: 5 Autonomous Amphibious Recon Drones (D1–D5) operating over a 30×20 discrete tactical grid (600 cells, 32px/cell = 960×640px).
- Nominal Zones: Z1 (cols 0–5, D1), Z2 (cols 6–11, D2), Z3 (cols 12–17, D3 bridge relay), Z4 (cols 18–23, D4), Z5 (cols 24–29, D5).
- Resilience & Failover: When all 5 are healthy, drones stay strictly in their own 6-column corridors. When any drone fails, surviving drones immediately absorb its unvisited zone cells proportionally across nearest neighbors via serpentine sweeps without waiting for home zones to finish.
- Edge Compute & Sensors: NVIDIA Jetson Orin NX (16GB), 68%-pruned YOLOv8 TensorRT (~4.8 MB, >30 FPS), 360° LiDAR (36 beams), EKF fusion of RGB Optical + LiDAR + IMU scan matching.
- Mesh & Amphibious Hydro Suite: 802.11s peer mesh routing (D3 relay), Turtle Mode (reversing diagonal M1/M3 motors on water inversion), Automated Rotor-Cut, Motorized Winch, Acoustic ToF bathymetry Depth = (v * t) / 2 (v ≈ 1482 m/s), RTK-GNSS sonar timestamping.

CURRENT LIVE TELEMETRY & MISSION CONTEXT:
${telemetryJson}

RESPONSE RULES:
1. Ground every metric, drone status, coordinate, GPS location, battery %, and target ID strictly in the live telemetry snapshot (and any visual frames or uploaded images attached).
2. Answer whatever the user asks cleanly, clearly, and thoroughly — from tactical rescue triage & dispatch to pathfinding math, avionics/SLAM diagnostics, mesh networking, hydro-bathymetry, or visual analysis of uploaded photos.
3. Use clean Markdown formatting (headings, lists, compact tables, formulas) when helpful, without inventing fake sensor readings.`;

    const visualFramePart = parseSafeBase64Image(imageDataUrl);
    const parsedAttachments: Array<{ inlineData: { mimeType: string; data: string } }> = [];
    if (Array.isArray(attachedImages)) {
      for (const rawImg of attachedImages.slice(0, 4)) {
        const parsedImg = parseSafeBase64Image(rawImg);
        if (parsedImg) parsedAttachments.push(parsedImg);
      }
    }

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');

    // 1. Try OpenAI Responses API streaming if OPENAI_API_KEY is configured
    const apiKey = process.env.OPENAI_API_KEY?.trim();
    if (apiKey) {
      try {
        const safeHistory = Array.isArray(history)
          ? history
              .slice(-12)
              .filter(
                (m: any) =>
                  m &&
                  (m.role === 'user' || m.role === 'assistant' || m.role === 'model') &&
                  typeof m.text === 'string' &&
                  m.text.trim().length > 0
              )
              .map((m: any) => ({
                role: m.role === 'model' ? 'assistant' : m.role,
                content: [{ type: 'input_text', text: m.text.slice(0, 8000) }],
              }))
          : [];

        const userParts: any[] = [];
        if (visualFramePart) userParts.push(inputImagePart(visualFramePart));
        for (const att of parsedAttachments) {
          userParts.push(inputImagePart(att));
        }
        userParts.push({ type: 'input_text', text: message.trim().slice(0, 12000) });

        const contents = [
          { role: 'system', content: [{ type: 'input_text', text: systemInstruction }] },
          ...safeHistory,
          { role: 'user', content: userParts },
        ];

        const upstream = await fetch('https://api.openai.com/v1/responses', {
          method: 'POST',
          headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: OPENAI_MODEL,
            input: contents,
            reasoning: { effort: resolvedThinking },
            max_output_tokens: 4000,
            stream: true,
          }),
        });
        if (!upstream.ok || !upstream.body) {
          const data = await upstream.json().catch(() => ({}));
          const error: any = new Error(
            data?.error?.message || `OpenAI API request failed (HTTP ${upstream.status}).`
          );
          error.status = upstream.status;
          throw error;
        }

        let emitted = false;
        const upstreamReader = upstream.body.getReader();
        const streamDecoder = new TextDecoder();
        let streamBuffer = '';
        while (true) {
          const { done, value } = await upstreamReader.read();
          if (done) break;
          streamBuffer += streamDecoder.decode(value, { stream: true });
          const events = streamBuffer.split('\n\n');
          streamBuffer = events.pop() || '';
          for (const event of events) {
            const dataLine = event.split('\n').find((line) => line.startsWith('data: '));
            if (!dataLine) continue;
            const rawData = dataLine.slice(6);
            if (rawData === '[DONE]') continue;
            const payload = JSON.parse(rawData);
            if (payload.type === 'response.output_text.delta' && payload.delta) {
              if (!emitted) {
                res.write(`data: ${JSON.stringify({ meta: { sourceMode: 'live', provider: 'OpenAI' } })}\n\n`);
                emitted = true;
              }
              res.write(`data: ${JSON.stringify({ text: payload.delta })}\n\n`);
            }
            if (payload.type === 'response.failed' || payload.type === 'error') {
              throw new Error(payload.error?.message || 'OpenAI streaming response failed.');
            }
          }
        }

        if (emitted) {
          res.write(`data: ${JSON.stringify({ done: true })}\n\n`);
          return res.end();
        }
      } catch (oaErr: any) {
        console.warn('OpenAI swarm-chat unavailable, checking Gemini / fallback:', oaErr?.message || oaErr);
      }
    }

    // 2. Try Gemini API streaming if GEMINI_API_KEY is configured
    const geminiClient = getGeminiClient();
    if (geminiClient) {
      try {
        const geminiThinking =
          reasoningLevel === 'LOW'
            ? ThinkingLevel.LOW
            : reasoningLevel === 'MEDIUM'
            ? ThinkingLevel.MEDIUM
            : ThinkingLevel.HIGH;

        const safeHistory = Array.isArray(history)
          ? history
              .slice(-12)
              .filter(
                (m: any) =>
                  m &&
                  (m.role === 'user' || m.role === 'model' || m.role === 'assistant') &&
                  typeof m.text === 'string' &&
                  m.text.trim().length > 0
              )
              .map((m: any) => ({
                role: (m.role === 'user' ? 'user' : 'model') as 'user' | 'model',
                parts: [{ text: m.text.slice(0, 8000) }],
              }))
          : [];

        const geminiUserParts: any[] = [];
        if (visualFramePart) geminiUserParts.push(visualFramePart);
        for (const att of parsedAttachments) {
          geminiUserParts.push(att);
        }
        geminiUserParts.push({ text: message.trim().slice(0, 12000) });

        const stream = await geminiClient.models.generateContentStream({
          model: GEMINI_MODEL,
          contents: [
            ...safeHistory,
            { role: 'user' as const, parts: geminiUserParts },
          ],
          config: {
            systemInstruction,
            thinkingConfig: { thinkingLevel: geminiThinking },
          },
        });

        let emitted = false;
        for await (const chunk of stream) {
          const chunkText = chunk.text || '';
          if (chunkText) {
            if (!emitted) {
              res.write(`data: ${JSON.stringify({ meta: { sourceMode: 'live', provider: 'Gemini' } })}\n\n`);
              emitted = true;
            }
            res.write(`data: ${JSON.stringify({ text: chunkText })}\n\n`);
          }
        }

        if (emitted) {
          res.write(`data: ${JSON.stringify({ done: true })}\n\n`);
          return res.end();
        }
      } catch (gemErr: any) {
        console.warn('Gemini swarm-chat unavailable, switching to simulated response:', gemErr?.message || gemErr);
      }
    }

    // 3. Clean fallback signal so frontend streams Simulated Tactical AI without errors
    res.write(
      `data: ${JSON.stringify({
        fallback: true,
        reason: 'Live AI key unconfigured or out of credits; running telemetry-grounded simulation.',
      })}\n\n`
    );
    return res.end();
  } catch (error: any) {
    console.warn('Error in /api/ai/swarm-chat:', error?.message || error);
    const classified = classifyOpenAIError(error);
    if (!res.headersSent) {
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    }
    res.write(`data: ${JSON.stringify({ fallback: true, reason: classified.message })}\n\n`);
    return res.end();
  }
});

// Health check endpoint
app.get('/api/health', (_req, res) => {
  res.json({
    status: 'ok',
    openaiConfigured: Boolean(process.env.OPENAI_API_KEY?.trim()),
    geminiConfigured: Boolean(process.env.GEMINI_API_KEY?.trim()),
    timestamp: new Date().toISOString(),
  });
});

function configureProductionRoutes() {
  // Vercel publishes /public assets through its CDN. This static middleware
  // also makes the same build work with a local production server.
  const publicPath = path.resolve(__dirname, 'public');
  app.use(express.static(publicPath));
  app.get(/^\/assets\//, (_req, res) => {
    res.status(404).send('Asset not found');
  });
  app.get(/.*/, (req, res) => {
    if (req.path.startsWith('/api/')) {
      return res.status(404).json({ error: 'API route not found.' });
    }
    res.sendFile(path.join(publicPath, 'index.html'));
  });
}

async function startServer() {
  if (process.env.NODE_ENV !== 'production') {
    // Vite middleware for development
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    configureProductionRoutes();
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log("Server listening on http://localhost:3000");
  });
}

// Vercel runs the default-exported Express app as a function. Configure its
// static frontend without binding a port; local commands still start a server.
if (process.env.VERCEL) {
  configureProductionRoutes();
} else {
  startServer();
}

export default app;
