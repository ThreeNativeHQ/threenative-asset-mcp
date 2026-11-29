import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdir, readFile, realpath } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";

import { build } from "esbuild";

import { AUDIO_LIBRARY_DIR, type ManifestRow } from "./report.js";
import { uploadAudio } from "./seed.js";

const cases = [
  ["footsteps on gravel", "Walking stones"],
  ["glass breaking", "Shattering window"],
  ["dog barking", "Canine yaps"],
  ["cat meowing", "Kitten cries"],
  ["heavy rain", "Torrential downpour"],
  ["creaking door", "Squeaky hinge"],
  ["church bell ringing", "Chapel chimes"],
  ["burbling river", "Bubbling stream"],
  ["crowd applauding", "Audience clapping"],
  ["forest birds", "Woodland chirps"],
  ["ocean waves", "Ocean surf"],
  ["wind through bushes", "Wind in tall grass"],
  ["metal clang", "Metal pipe strike"],
  ["campfire crackling", "Campfire embers"],
  ["keyboard typing", "Keyboard taps"],
  ["car engine starting", "Car ignition"],
  ["sizzling bacon", "Bacon in a skillet"],
  ["thunder in the distance", "Distant thunder"],
  ["helicopter flying over", "Helicopter overhead"],
  ["alarm siren", "Emergency siren"],
] as const;

const category = "Sound fixture";
const origin = "https://gateway.threenative.com";
const opsOrigin = "https://studio.threenative.com";
const opsToken = "local-audio-evaluation";

const python = `
import json, sys
import numpy as np
from onnxruntime import InferenceSession, SessionOptions
from tokenizers import Tokenizer

directory = sys.argv[1]
texts = json.loads(sys.argv[2])
tok = Tokenizer.from_file(directory + "/tokenizer.json")
tok.enable_padding()
tok.enable_truncation(max_length=512)
batch = tok.encode_batch(texts)
mask = np.array([entry.attention_mask for entry in batch], dtype=np.int64)
inputs = {
    "input_ids": np.array([entry.ids for entry in batch], dtype=np.int64),
    "attention_mask": mask,
    "token_type_ids": np.array([entry.type_ids for entry in batch], dtype=np.int64)
}
settings = SessionOptions()
settings.intra_op_num_threads = 2
session = InferenceSession(directory + "/model.onnx", settings, providers=["CPUExecutionProvider"])
hidden = session.run(None, {inp.name: inputs[inp.name] for inp in session.get_inputs()})[0]
pooled = (hidden * mask[..., None]).sum(axis=1) / mask.sum(axis=1, keepdims=True)
vectors = pooled / np.linalg.norm(pooled, axis=1, keepdims=True)
print(json.dumps(dict(zip(texts, vectors.tolist()))))
`;

interface LocalWorker {
  dispatchFetch: (url: string | URL, init?: RequestInit) => Promise<Response>;
  getD1Database: (name: string) => Promise<{ prepare: (sql: string) => { run(): Promise<unknown> } }>;
  dispose(): Promise<void>;
}

async function startWorker(studio: string, vectors: string): Promise<LocalWorker> {
  const requireStudio = createRequire(join(studio, "package.json"));
  const { unstable_readConfig } = requireStudio("wrangler") as {
    unstable_readConfig(input: { config: string }): { vars: Record<string, unknown> };
  };
  const { vars } = unstable_readConfig({ config: join(studio, "hosting/cloudflare/wrangler.jsonc") });
  const plugin = await realpath(join(studio, "node_modules/@cloudflare/vitest-plugin"));
  const { Miniflare, convertV4MiniflareOptions } = createRequire(join(plugin, "package.json"))("miniflare") as {
    Miniflare: new (options: object) => LocalWorker;
    convertV4MiniflareOptions(options: object): object;
  };
  const source = join(studio, "hosting/cloudflare/src/index.ts");
  const { outputFiles } = await build({
    absWorkingDir: studio,
    stdin: { resolveDir: studio, contents: `
      import studio from ${JSON.stringify(source)};
      const byText = ${vectors};
      const index = new Map();
      const embed = { run(model, { text }) {
        if (model !== "@cf/baai/bge-small-en-v1.5") throw new Error("Wrong model");
        return { data: text.map((value) => {
          if (!Object.hasOwn(byText, value)) throw new Error("Unknown evaluation text " + value);
          return byText[value];
        }) };
      } };
      const vectorize = {
        upsert(rows) { for (const row of rows) index.set(row.id, row.values); },
        deleteByIds(ids) { for (const id of ids) index.delete(id); },
        query(vector, { topK }) {
          const matches = [...index].map(([id, values]) => ({
            id, score: values.reduce((total, value, i) => total + value * vector[i], 0)
          })).sort((a, b) => b.score - a.score).slice(0, topK);
          return { matches };
        },
      };
      export default { fetch(request, env, ctx) {
        return studio.fetch(request, { ...env, AUDIO_AI: embed, AUDIO_VECTORIZE: vectorize }, ctx);
      } };
    ` },
    bundle: true, write: false, format: "esm", external: ["cloudflare:*", "node:*"],
  });
  const worker = new Miniflare(convertV4MiniflareOptions({
    enableDevRegistry: false,
    host: "127.0.0.1",
    workers: [{
      modules: true, script: outputFiles[0]!.text, compatibilityDate: "2026-11-01",
      compatibilityFlags: ["nodejs_compat"],
      bindings: {
        ...vars,
        GATEWAY_HOST: new URL(origin).hostname, STUDIO_HOST: new URL(opsOrigin).hostname,
        SESSION_TOKEN_SECRET: opsToken, OPS_TOKEN: opsToken,
      },
      d1Databases: { DB: "audio-library-eval" }, r2Buckets: ["REPOS"],
    }],
  }));
  try {
    const db = await worker.getD1Database("DB");
    const migrations = join(studio, "hosting/cloudflare/migrations");
    for (const file of (await readdir(migrations)).filter((name) => name.endsWith(".sql")).sort()) {
      const sql = (await readFile(join(migrations, file), "utf8")).replace(/^\s*--.*$/gm, "");
      for (const statement of sql.split(";").map((part) => part.trim()).filter(Boolean)) {
        await db.prepare(statement).run();
      }
    }
    return worker;
  } catch (error) {
    await worker.dispose();
    throw error;
  }
}

async function evaluate(studio: string, model: string) {
  const texts = cases.flatMap(([query, title]) => [query, `${title} ${category}`]);
  const vectors = execFileSync("uv", [
    "run", "--no-project", "--with", "onnxruntime==1.32.0", "--with", "tokenizers==0.23.3",
    "python", "-c", python, model, JSON.stringify(texts),
  ], { encoding: "utf8", maxBuffer: 2_000_000 });
  const worker = await startWorker(studio, vectors);
  try {
    const fetcher: typeof fetch = (url, init) => worker.dispatchFetch(String(url), init);
    const byTitle = new Map<string, string>();
    for (const [, title] of cases) {
      const bytes = execFileSync("ffmpeg", [
        "-v", "error", "-f", "lavfi", "-i", `sine=frequency=${400 + byTitle.size * 10}:duration=1`,
        "-c:a", "libvorbis", "-q:a", "5", "-f", "ogg", "pipe:1",
      ]);
      const row: ManifestRow = {
        sha256: createHash("sha256").update(bytes).digest("hex"), pcmSha256: "0".repeat(64),
        sizeBytes: bytes.length, durationSeconds: 1, channels: 1, sampleRate: 44100, loop: false, gainDb: 0,
        source: "fixture", license: "cc0", author: "Synthetic fixture", attribution: "Synthetic fixture",
        category: [category], title, description: "", tags: [], sourceUrl: "https://example.org/audio",
      };
      byTitle.set(title, await uploadAudio(opsOrigin, opsToken, row, bytes, fetcher));
    }
    let fts = 0;
    let hybrid = 0;
    let recovered = 0;
    for (const [query, title] of cases) {
      const search = async (ftsOnly: boolean) => {
        const url = new URL("/api/assets/cache/search", origin);
        url.search = new URLSearchParams({ type: "audio", q: query, limit: "5", ...(ftsOnly ? { semantic: "off" } : {}) }).toString();
        const reply = await worker.dispatchFetch(url);
        if (!reply.ok) throw new Error(`Local search answered ${reply.status}.`);
        const { items } = await reply.json() as { items: { id: string }[] };
        return items.some(({ id }) => id === byTitle.get(title));
      };
      const [lexicalHit, hybridHit] = await Promise.all([search(true), search(false)]);
      fts += Number(lexicalHit);
      hybrid += Number(hybridHit);
      recovered += Number(!lexicalHit && hybridHit);
      console.log(JSON.stringify({ query, title, lexicalHit, hybridHit }));
    }
    console.log(JSON.stringify({ queries: cases.length, fts, hybrid, recovered }));
    if (recovered < 3) throw new Error("Hybrid search must recover at least three FTS misses.");
  } finally {
    await worker.dispose();
  }
}

try {
  if (!process.argv[2]) throw new Error("Usage: search-eval.ts <Studio worktree> [BGE model directory]");
  await evaluate(resolve(process.argv[2]), process.argv[3] ?? join(AUDIO_LIBRARY_DIR, "bge-small-en-v1.5"));
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
