import { readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

const root = resolve(process.cwd());
const modelPath = join(root, "src", "data", "api-models.json");
const mapPath = join(root, "scripts", "price-map.json");
const dryRun = process.argv.includes("--dry-run");
const force = process.argv.includes("--force");
const acceptedFlags = new Set(["--dry-run", "--force"]);
const unknownFlags = process.argv.slice(2).filter((arg) => !acceptedFlags.has(arg));

if (unknownFlags.length) {
  throw new Error(`Unknown option(s): ${unknownFlags.join(", ")}`);
}

async function readJson(filePath, label) {
  let contents;
  try {
    contents = await readFile(filePath, "utf8");
  } catch (error) {
    throw new Error(`Unable to read ${label}: ${error.message}`);
  }

  try {
    return JSON.parse(contents);
  } catch (error) {
    throw new Error(`${label} is not valid JSON: ${error.message}`);
  }
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function roundPerMillionUp(rate, label) {
  const numericRate = Number(rate);
  if (!Number.isFinite(numericRate) || numericRate <= 0) {
    throw new Error(`${label} must be a finite, positive per-token rate.`);
  }

  const match = String(rate).trim().match(/^(\d+)(?:\.(\d*))?(?:e([+-]?\d+))?$/i);
  if (!match) throw new Error(`${label} is not a valid decimal rate.`);

  const fraction = match[2] ?? "";
  const exponent = Number(match[3] ?? 0);
  const power = exponent - fraction.length + 10;
  if (!Number.isInteger(power) || Math.abs(power) > 1000) {
    throw new Error(`${label} has an unsupported decimal scale.`);
  }

  const digits = BigInt(`${match[1]}${fraction}`);
  let scaledUnits;
  if (power >= 0) {
    scaledUnits = digits * 10n ** BigInt(power);
  } else {
    const divisor = 10n ** BigInt(-power);
    scaledUnits = (digits + divisor - 1n) / divisor;
  }

  const perMillion = Number(scaledUnits) / 10000;
  if (!Number.isFinite(perMillion) || perMillion <= 0) {
    throw new Error(`${label} converts to an invalid per-million rate.`);
  }
  return perMillion;
}

function relativeChange(previous, next) {
  if (!Number.isFinite(previous) || previous <= 0) return Number.POSITIVE_INFINITY;
  return Math.abs(next - previous) / previous;
}

function formatChange(previous, next) {
  if (next === undefined || next === previous) return String(previous);
  return `${previous} -> ${next}`;
}

async function writeAtomically(filePath, contents) {
  const temporaryPath = `${filePath}.tmp-${process.pid}`;
  await writeFile(temporaryPath, contents, { encoding: "utf8", flag: "wx" });
  try {
    await rename(temporaryPath, filePath);
  } catch (error) {
    try {
      await unlink(temporaryPath);
    } catch {
      // Preserve the original rename error; the source JSON remains untouched.
    }
    throw new Error(`Unable to replace api-models.json atomically: ${error.message}`);
  }
}

async function main() {
  const [models, mapping] = await Promise.all([
    readJson(modelPath, "src/data/api-models.json"),
    readJson(mapPath, "scripts/price-map.json"),
  ]);
  if (!Array.isArray(models) || models.some((model) => !isRecord(model) || typeof model.slug !== "string")) {
    throw new Error("api-models.json must be an array of model records with string slugs.");
  }
  if (!isRecord(mapping) || typeof mapping.endpoint !== "string" || !isRecord(mapping.models)) {
    throw new Error("price-map.json must define an endpoint and a models object.");
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);
  let feed;
  try {
    const response = await fetch(mapping.endpoint, {
      headers: { accept: "application/json" },
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`Price feed returned HTTP ${response.status}. No data was changed.`);
    }
    feed = await response.json();
  } catch (error) {
    if (controller.signal.aborted || error.name === "AbortError") {
      throw new Error(`Unable to fetch ${mapping.feed ?? "public price feed"}: request timed out after 15 seconds. No data was changed.`);
    }
    if (error.message.startsWith("Price feed returned HTTP")) throw error;
    if (error instanceof SyntaxError) {
      throw new Error(`Price feed did not return valid JSON: ${error.message}. No data was changed.`);
    }
    throw new Error(`Unable to fetch ${mapping.feed ?? "public price feed"}: ${error.message}. No data was changed.`);
  } finally {
    clearTimeout(timeout);
  }
  if (!isRecord(feed)) {
    throw new Error("Price feed root schema changed; expected a JSON object. No data was changed.");
  }

  const todayUtc = new Date().toISOString().slice(0, 10);
  const nextModels = [];
  const report = [];
  const pending = [];

  for (const model of models) {
    const upstreamId = mapping.models[model.slug];
    if (upstreamId === null || upstreamId === undefined) {
      console.log(`SKIP ${model.slug}: no confirmed upstream ID is mapped.`);
      nextModels.push(model);
      report.push({ slug: model.slug, upstreamId: "—", status: "unmapped" });
      continue;
    }
    if (typeof upstreamId !== "string" || !upstreamId) {
      throw new Error(`Invalid upstream ID mapping for ${model.slug}. No data was changed.`);
    }

    const upstream = feed[upstreamId];
    if (upstream === undefined) {
      console.warn(`SKIP ${model.slug}: mapped ID "${upstreamId}" is absent from the feed.`);
      nextModels.push(model);
      report.push({ slug: model.slug, upstreamId, status: "not in feed" });
      continue;
    }
    if (!isRecord(upstream)) {
      throw new Error(`Feed schema changed for mapped ID "${upstreamId}". No data was changed.`);
    }
    if (!Object.hasOwn(upstream, "input_cost_per_token") || !Object.hasOwn(upstream, "output_cost_per_token")) {
      throw new Error(`Feed schema changed for "${upstreamId}": expected input_cost_per_token and output_cost_per_token. No data was changed.`);
    }

    let inputPer1M;
    let outputPer1M;
    let cachedInputPer1M;
    let contextWindow;
    try {
      inputPer1M = roundPerMillionUp(upstream.input_cost_per_token, `${upstreamId} input`);
      outputPer1M = roundPerMillionUp(upstream.output_cost_per_token, `${upstreamId} output`);

      if (upstream.cache_read_input_token_cost !== undefined && upstream.cache_read_input_token_cost !== null) {
        cachedInputPer1M = roundPerMillionUp(upstream.cache_read_input_token_cost, `${upstreamId} cached input`);
      }
      if (upstream.max_input_tokens !== undefined && upstream.max_input_tokens !== null) {
        contextWindow = Number(upstream.max_input_tokens);
        if (!Number.isSafeInteger(contextWindow) || contextWindow <= 0) {
          throw new Error(`${upstreamId} max_input_tokens must be a positive safe integer.`);
        }
      }
    } catch (error) {
      console.warn(`SKIP ${model.slug}: ${error.message}`);
      nextModels.push(model);
      report.push({ slug: model.slug, upstreamId, status: `invalid feed value: ${error.message}` });
      continue;
    }

    const inputJump = relativeChange(model.inputPer1M, inputPer1M);
    const outputJump = relativeChange(model.outputPer1M, outputPer1M);
    if (!force && (inputJump > 0.5 || outputJump > 0.5)) {
      const jumps = [
        inputJump > 0.5 ? `input ${(inputJump * 100).toFixed(1)}%` : "",
        outputJump > 0.5 ? `output ${(outputJump * 100).toFixed(1)}%` : "",
      ].filter(Boolean).join(", ");
      console.warn(`SKIP ${model.slug}: ${jumps} change exceeds 50%; review upstream values or rerun with --force.`);
      nextModels.push(model);
      report.push({ slug: model.slug, upstreamId, status: `price jump >50% (${jumps})` });
      continue;
    }

    const updated = {
      ...model,
      inputPer1M,
      outputPer1M,
      ...(cachedInputPer1M === undefined ? {} : { cachedInputPer1M }),
      ...(contextWindow === undefined ? {} : { contextWindow }),
      lastVerified: todayUtc,
    };
    nextModels.push(updated);
    pending.push(updated);
    report.push({
      slug: model.slug,
      upstreamId,
      status: "matched",
      inputPer1M: formatChange(model.inputPer1M, inputPer1M),
      cachedInputPer1M: cachedInputPer1M === undefined
        ? `${model.cachedInputPer1M} (feed unavailable)`
        : formatChange(model.cachedInputPer1M, cachedInputPer1M),
      outputPer1M: formatChange(model.outputPer1M, outputPer1M),
      contextWindow: contextWindow === undefined
        ? `${model.contextWindow} (feed unavailable)`
        : formatChange(model.contextWindow, contextWindow),
      lastVerified: formatChange(model.lastVerified, todayUtc),
    });
  }

  console.table(report);
  const changed = JSON.stringify(models) !== JSON.stringify(nextModels);
  if (!changed) {
    console.log("No safe pricing updates are available.");
    return;
  }
  if (dryRun) {
    console.log(`Dry run: ${pending.length} matched model(s) would be updated; api-models.json was not changed.`);
    return;
  }

  await writeAtomically(modelPath, `${JSON.stringify(nextModels, null, 2)}\n`);
  console.log(`Updated ${pending.length} matched model(s) from ${mapping.feed ?? "the public price feed"}.`);
}

main().catch((error) => {
  console.error(`Price sync failed: ${error.message}`);
  process.exitCode = 1;
});
