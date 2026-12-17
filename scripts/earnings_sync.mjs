#!/usr/bin/env node
// scripts/earnings_sync.mjs — wire fleet earnings into append-only ledger + daily graph refresh.
// Node >= 18, stdlib only.

import { accountingTime, cents, eventId, meetsTarget, observation, rawCents } from "./balance_accounting.mjs";
import { scanSurveyCompletionMarkers } from "./completions.mjs";
export { scanSurveyCompletionMarkers, emitSurveyCompletedMarker } from "./completions.mjs";
import { dataPaths } from "./data_paths.mjs";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, "..");

// Daily earnings tracking state
const DAILY_EARNINGS_LOG_PATH = path.join(dataPaths(ROOT).reports, "daily_earnings.jsonl");

const RATES_CONFIG_PATH = path.join(ROOT, "config", "earnings_rates.yaml");

/**
 * Parse earnings_rates.yaml content using Node stdlib.
 * @param {string} yamlContent
 * @returns {{ accounts: Record<string, any>, portMap: Record<number, string> }}
 */
export function parseEarningsRates(yamlContent) {
  const accounts = {};
  const portMap = {};
  let currentSection = null;
  let currentAccount = null;

  const lines = yamlContent.split("\n");
  for (const rawLine of lines) {
    const lineWithoutComment = rawLine.split("#")[0].trimEnd();
    if (!lineWithoutComment.trim()) continue;

    const indent = lineWithoutComment.search(/\S/);
    const trimmed = lineWithoutComment.trim();

    if (indent === 0) {
      if (trimmed === "accounts:") {
        currentSection = "accounts";
        currentAccount = null;
      } else if (trimmed === "port_map:") {
        currentSection = "port_map";
        currentAccount = null;
      } else {
        currentSection = null;
      }
      continue;
    }

    if (currentSection === "port_map") {
      const match = trimmed.match(/^(\d+):\s*(.+)$/);
      if (match) {
        portMap[Number(match[1])] = match[2].trim();
      }
    } else if (currentSection === "accounts") {
      if (indent === 2 && trimmed.endsWith(":")) {
        currentAccount = trimmed.slice(0, -1).trim();
        accounts[currentAccount] = {};
      } else if (indent >= 4 && currentAccount) {
        const colonIdx = trimmed.indexOf(":");
        if (colonIdx !== -1) {
          const key = trimmed.slice(0, colonIdx).trim();
          let val = trimmed.slice(colonIdx + 1).trim();
          if (val.startsWith('"') && val.endsWith('"')) {
            val = val.slice(1, -1);
          } else if (val.startsWith("[") && val.endsWith("]")) {
            val = val
              .slice(1, -1)
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean)
              .map((s) => (isNaN(Number(s)) ? s : Number(s)));
          } else if (!isNaN(Number(val)) && val !== "") {
            val = Number(val);
          }
          accounts[currentAccount][key] = val;
        }
      }
    }
  }

  return { accounts, portMap };
}

/**
 * Load and parse earnings rates from a YAML file path.
 * @param {string} [yamlPath]
 * @returns {{ accounts: Record<string, any>, portMap: Record<number, string> }}
 */
export function loadEarningsRates(yamlPath = RATES_CONFIG_PATH) {
  if (!fs.existsSync(yamlPath)) {
    throw new Error(`Earnings rates file not found at: ${yamlPath}`);
  }
  const text = fs.readFileSync(yamlPath, "utf-8");
  return parseEarningsRates(text);
}

/**
 * Load the persistent seen-set JSON file.
 * @param {string} filePath
 * @returns {{ version: number, last_daily_sync_ts: number|null, seen: Record<string, any> }}
 */
export function loadSeenSet(filePath) {
  if (!fs.existsSync(filePath)) {
    return { version: 1, last_daily_sync_ts: null, seen: {} };
  }
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, "utf-8"));
    if (raw && typeof raw === "object") {
      if (raw.seen && typeof raw.seen === "object" && !Array.isArray(raw.seen)) {
        return {
          version: raw.version || 1,
          last_daily_sync_ts: raw.last_daily_sync_ts ?? null,
          seen: raw.seen,
        };
      }
      // If legacy format where root is the seen map
      return { version: 1, last_daily_sync_ts: null, seen: raw };
    }
  } catch {
    // Corrupt file fallback
  }
  return { version: 1, last_daily_sync_ts: null, seen: {} };
}

/**
 * Save the persistent seen-set JSON file.
 * @param {string} filePath
 * @param {{ version?: number, last_daily_sync_ts?: number|null, seen: Record<string, any> }} seenData
 */
export function saveSeenSet(filePath, seenData) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const dataToSave = {
    version: seenData.version || 1,
    last_daily_sync_ts: seenData.last_daily_sync_ts ?? null,
    seen: seenData.seen || {},
  };
  fs.writeFileSync(filePath, JSON.stringify(dataToSave, null, 2) + "\n", "utf-8");
}

// The append-only ledger is also the restart journal. Only the driver writes
// verified observations. A target file alone is never proof of a balance.
export function latestObservation(port, rates = loadEarningsRates(), rows = readAll()) {
  const account = rates.portMap[port];
  return rows.findLast(row => row.account === account && row.version === 2 && row.verified === true);
}

export function balanceUnits(port,reading,rates=loadEarningsRates()) {
  if (!reading) return null;
  if (reading.raw != null) return reading.raw;
  const unit = rawCents(1,rates.accounts[rates.portMap[port]]);
  return reading.cents % unit === 0 ? reading.cents / unit : null;
}

export function recordBalance(input, {rates = loadEarningsRates(), now = Date.now(), inboxDir = DEFAULT_INBOX, processedDir = DEFAULT_PROCESSED, reportsDir = null, targetUsd = 5} = {}) {
  const ts = new Date(input.ts ?? now).toISOString();
  if (input.ts === null) throw new Error("Invalid observation timestamp");
  if (Date.parse(ts) > +new Date(now)) throw new Error("Future observation");
  const simulated=input.simulated===true;
  const previous = latestObservation(input.port, rates, readAll({simulated, reportsDir}));
  const id = eventId(rates.portMap[input.port], ts, input.raw, input.withdrawalRaw ?? 0);
  if (input.verified !== true) throw new Error("Unverified observation");
  const row = previous?.event_id === id ? previous : observation({...input, ts}, rates, previous);
  if(simulated) row.simulated=true;
  // An unchanged reading on the next day must still establish a new opening.
  const unchanged = previous?.date === row.date && previous.balance_raw === row.balance_raw && !input.withdrawalRaw;
  const current = unchanged ? previous : row;
  if (!unchanged && current !== previous)
    appendSnapshot({...current, points_raw: current.balance_raw, note:"verified_balance", reportsDir});
  if (meetsTarget(current, targetUsd, now)) {
    fs.mkdirSync(inboxDir, {recursive:true});
    const name = current.port + "_target_reached_" + current.event_id + ".json";
    const file = path.join(inboxDir, name);
    if (!fs.existsSync(file) && !hasVerifiedTarget(current.port, {now, targetUsd, rates, inboxDir, processedDir, reportsDir, simulated})) {
      const tmp = file + "." + process.pid + ".tmp";
      fs.writeFileSync(tmp, JSON.stringify({...current, type:"target_reached"}) + "\n", {mode:0o600});
      fs.renameSync(tmp, file);
    }
  }
  return current;
}

function matchesObservation(marker, row) {
  if (!row || (row.simulated??false)!==(marker.simulated??false) || marker.type !== "target_reached") return false;
  return Object.entries(row).every(([key,value]) =>
    ["note","points_raw"].includes(key) || marker[key] === value);
}

export function hasVerifiedTarget(port, {simulated=false, now = Date.now(), targetUsd = 5, rates = loadEarningsRates(),
  inboxDir = DEFAULT_INBOX, processedDir = DEFAULT_PROCESSED, reportsDir = null} = {}) {
  const row = latestObservation(port, rates, readAll({simulated, reportsDir}));
  if (row?.port !== port || !meetsTarget(row, targetUsd, now)) return false;
  const config = rates.accounts[row.account];
  try {
    if (rawCents(row.balance_raw, config) !== cents(row.balance_usd) ||
        rawCents(row.earned_today_raw, config) !== cents(row.earned_today_usd)) return false;
  } catch { return false; }
  return scanMarkerFiles(inboxDir, processedDir).some(file => {
    try { return matchesObservation(JSON.parse(fs.readFileSync(file, "utf8")), row); }
    catch { return false; }
  });
}

// Rebuild daily summaries from verified observations, including days missed
// while the supervisor was offline. Repeated syncs append only changed summaries.
export function computeDailyEarnings({logFilePath = DAILY_EARNINGS_LOG_PATH,
  inboxDir = DEFAULT_INBOX, processedDir = DEFAULT_PROCESSED, simulated = false} = {}) {
  const counts = scanSurveyCompletionMarkers(inboxDir,processedDir,{simulated});
  const rates = loadEarningsRates();
  const latest = new Map();
  for (const row of readAll({simulated})) {
    if (row.version === 2 && row.verified === true) latest.set(row.account + "/" + row.date, row);
  }
  for (const {port,date} of counts.values()) {
    const account = rates.portMap[port];
    const key = account+"/"+date;
    if (!latest.has(key)) latest.set(key,{port,date,account,platform:rates.accounts[account].platform,
      balance_usd:null, earned_today_usd:null, event_id:eventId("no-credit",port,date)});
  }
  const written = new Set();
  if (fs.existsSync(logFilePath)) for (const line of fs.readFileSync(logFilePath,"utf8").split("\n")) {
    try { written.add(JSON.parse(line).revision_id); } catch {}
  }
  const dailyRecords = [];
  for (const row of latest.values()) {
    const day = counts.get(row.port+"/"+row.date);
    const revision_id = eventId(row.event_id,day?.count ?? 0,day?.totalCents ?? null);
    if (written.has(revision_id)) continue;
    dailyRecords.push({...row, revision_id, current_total_usd:row.balance_usd,
      daily_earnings_usd:row.earned_today_usd, surveys_completed:day?.count ?? 0,
      surveys_total_usd:day?.totalCents == null ? null : day.totalCents/100});
  }
  if (dailyRecords.length) {
    fs.mkdirSync(path.dirname(logFilePath), {recursive:true});
    fs.appendFileSync(logFilePath, dailyRecords.map(r => JSON.stringify(r)).join("\n") + "\n");
  }
  return {recordsWritten:dailyRecords.length, dailyRecords};
}

/**
 * Query daily earnings for a specific date range.
 * @param {Object} options
 * @param {string} [options.startDate] - YYYY-MM-DD
 * @param {string} [options.endDate] - YYYY-MM-DD
 * @param {number} [options.port] - Filter by port
 * @returns {Array<Object>}
 */
export function queryDailyEarnings({ startDate, endDate, port } = {}) {
  if (!fs.existsSync(DAILY_EARNINGS_LOG_PATH)) {
    return [];
  }
  
  const lines = fs.readFileSync(DAILY_EARNINGS_LOG_PATH, "utf-8").trim().split("\n");
  const results = new Map();
  
  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      const record = JSON.parse(line);
      
      if (startDate && record.date < startDate) continue;
      if (endDate && record.date > endDate) continue;
      if (port !== undefined && record.port !== port) continue;
      
      results.set(record.date + "/" + (record.account ?? record.platform), record);
    } catch (e) {
      // Skip malformed lines
    }
  }
  
  return [...results.values()];
}

/**
 * Recursively find files matching a regex pattern.
 * @param {string} dir
 * @param {RegExp} pattern
 * @returns {string[]}
 */
function findFilesRecursive(dir, pattern) {
  const results = [];
  if (!fs.existsSync(dir)) return results;
  let entries;
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return results;
  }
  for (const name of entries) {
    const p = path.join(dir, name);
    let st;
    try {
      st = fs.statSync(p);
    } catch {
      continue;
    }
    if (st.isDirectory()) {
      results.push(...findFilesRecursive(p, pattern));
    } else if (pattern.test(name)) {
      results.push(p);
    }
  }
  return results;
}

/**
 * Scan both inbox and processed directories for target_reached markers.
 * @param {string} inboxDir
 * @param {string} processedDir
 * @returns {string[]} absolute file paths
 */
export function scanMarkerFiles(inboxDir, processedDir) {
  const pattern = /_target_reached_.*\.json$/;
  const inboxFiles = findFilesRecursive(inboxDir, pattern);
  const processedFiles = findFilesRecursive(processedDir, pattern);
  return [...inboxFiles, ...processedFiles];
}

/**
 * Compute earnings in USD from a target_reached marker using rates configuration.
 * @param {Object} marker
 * @param {{ accounts: Record<string, any>, portMap: Record<number, string> }} ratesConfig
 * @returns {{ account: string, port: number, platform: string, usd_earned: number, points_raw: number|null }}
 */
export function computeMarkerEarnings(marker, ratesConfig) {
  if (marker.total_kind !== "absolute_balance" || marker.version != null) throw new Error("Ambiguous legacy total");
  const port = Number(marker.port);
  const account = ratesConfig.portMap[port] || marker.account;
  if (!account) {
    throw new Error(`Cannot resolve account for port ${marker.port} and no marker.account`);
  }

  if (marker.account && marker.account !== account) throw new Error("Wrong account");
  const accountConfig = ratesConfig.accounts[account];
  const platform =
    accountConfig?.platform || marker.platform || account.split(":")[0];
  const conversion =
    accountConfig?.conversion || marker.conversion || "platform_displayed_usd";

  if (!["platform_displayed_usd", "points_to_usd"].includes(conversion)) throw new Error("Unknown conversion");
  const points_raw = conversion === "points_to_usd" ? marker.total_raw : null;
  const amount = conversion === "points_to_usd"
    ? rawCents(points_raw, accountConfig) : cents(marker.total_usd);
  const usd_earned = amount / 100; // Legacy API name, absolute balance only.

  return {
    account,
    port,
    platform,
    usd_earned,
    points_raw,
  };
}

import { execFileSync } from "node:child_process";
import { appendSnapshot, readAll, latestBalances, latestPlatformBalances } from "./earnings_ledger.mjs";

const DEFAULT_INBOX = path.join(dataPaths(ROOT).reports, "inbox");
const DEFAULT_PROCESSED = path.join(dataPaths(ROOT).reports, "processed");
const DEFAULT_SEEN_FILE = path.join(dataPaths(ROOT).reports, ".earnings_sync_seen.json");
const DEFAULT_GRAPH_BUILDER = path.join(ROOT, "scripts", "build_earnings_graph.mjs");

/**
 * Synchronize earnings markers into the ledger and update graph.
 * @param {Object} [options]
 * @param {string} [options.inboxDir]
 * @param {string} [options.processedDir]
 * @param {string} [options.ratesConfigPath]
 * @param {string} [options.seenFilePath]
 * @param {string} [options.graphBuilderPath]
 * @param {boolean} [options.dailyHeartbeat]
 * @param {boolean} [options.forceGraph]
 * @param {boolean} [options.silent]
 * @returns {{ markersProcessed: number, snapshotsAppended: Array<Object>, heartbeatsAppended: Array<Object>, graphRebuilt: boolean, latestBalances: Map<string, Object> }}
 */
export function syncEarnings({
  inboxDir = DEFAULT_INBOX,
  processedDir = DEFAULT_PROCESSED,
  ratesConfigPath = RATES_CONFIG_PATH,
  seenFilePath = DEFAULT_SEEN_FILE,
  graphBuilderPath = DEFAULT_GRAPH_BUILDER,
  dailyHeartbeat = false,
  forceGraph = false,
  silent = false,
} = {}) {
  const ratesConfig = loadEarningsRates(ratesConfigPath);
  const seenData = loadSeenSet(seenFilePath);
  const markerFiles = scanMarkerFiles(inboxDir, processedDir);

  // Filter for unseen markers
  const unseen = [];
  const quarantined = [];
  for (const filePath of markerFiles) {
    const filename = path.basename(filePath);
    let data;
    try {
      data = JSON.parse(fs.readFileSync(filePath, "utf-8"));
    } catch (e) {
      quarantined.push({file:filename, reason:"Invalid JSON"});
      continue;
    }
    if (!data || data.simulated || data.type !== "target_reached") {
      continue;
    }
    if (data.version == null && seenData.seen[filename]) continue;
    unseen.push({ filename, data });
  }

  // Sort chronologically
  unseen.sort((a, b) => Date.parse(a.data.ts) - Date.parse(b.data.ts));

  const snapshotsAppended = [];
  let markersProcessed = 0;
  const journal = readAll();
  const ids = new Map(journal.filter(row => row.event_id).map(row => [row.event_id, row]));
  const balances = latestBalances();
  for (const {filename, data} of unseen) {
    try {
      if (typeof data.ts !== "string" || !Number.isFinite(Date.parse(data.ts)) || Date.parse(data.ts) > Date.now())
        throw new Error("Invalid observation timestamp");
      if (data.version === 2) {
        const row = ids.get(data.event_id);
        if (!row?.verified || !matchesObservation(data,row)) throw new Error("Unverified marker");
        if (seenData.seen[row.event_id]) continue;
        seenData.seen[row.event_id] = {processed_at:new Date().toISOString(), port:row.port};
      } else {
        const {account, port, platform, usd_earned:balance_usd, points_raw} = computeMarkerEarnings(data, ratesConfig);
        const ts = new Date(data.ts).toISOString();
        const id = eventId("legacy", account, ts, balance_usd, points_raw);
        if (ids.has(id) || seenData.seen[id]) continue;
        const prior = balances.get(account);
        if (prior && (prior.version === 2 || Date.parse(ts) <= Date.parse(prior.ts)))
          throw new Error("Stale or superseded legacy balance");
        const entry = {account, port, platform, ts, balance_usd, points_raw, event_id:id, note:"legacy_absolute_balance"};
        if (prior?.balance_usd !== balance_usd) {
          appendSnapshot(entry);
          snapshotsAppended.push({...entry, marker:filename});
        }
        balances.set(account,entry);
        ids.set(id,entry);
        seenData.seen[id] = {processed_at:new Date().toISOString(), port, balance_usd};
      }
      markersProcessed++;
    } catch (error) {
      quarantined.push({file:filename, reason:error.message});
    }
  }
  if (quarantined.length) {
    const file = path.join(path.dirname(seenFilePath), "accounting_review.json");
    fs.mkdirSync(path.dirname(file), {recursive:true});
    fs.writeFileSync(file, JSON.stringify(quarantined,null,2) + "\n", {mode:0o600});
  }

  // Persist seen-set after processing markers
  if (markersProcessed > 0) {
    saveSeenSet(seenFilePath, seenData);
  }

  // A scheduler tick has no new balance evidence. Never seed or copy balances.
  const heartbeatsAppended = [];
  const daily = computeDailyEarnings({inboxDir, processedDir});
  if (dailyHeartbeat) {
    seenData.last_daily_sync_ts = Date.now();
    saveSeenSet(seenFilePath, seenData);
  }

  // Rebuild graph if any snapshots or heartbeats were appended, or if forceGraph requested
  let graphRebuilt = false;
  if (snapshotsAppended.length > 0 || daily.recordsWritten || dailyHeartbeat || forceGraph) {
    if (fs.existsSync(graphBuilderPath)) {
      try {
        execFileSync(process.execPath, [graphBuilderPath], {
          stdio: silent ? "ignore" : "pipe",
          encoding: "utf-8",
        });
        graphRebuilt = true;
      } catch (e) {
        if (!silent) console.error(`earnings_sync: graph builder error: ${e.message}`);
      }
    }
  }

  return {
    markersProcessed, quarantined,
    snapshotsAppended,
    heartbeatsAppended,
    graphRebuilt,
    latestBalances: latestBalances(),
  };
}

// --- CLI execution ---
const isCLI = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isCLI) {
  const isDaily = process.argv.includes("--daily");
  const isForce = process.argv.includes("--force-graph");
  const showDailyEarnings = process.argv.includes("--daily-earnings");
  
  // Handle --daily-earnings query mode
  if (showDailyEarnings) {
    const today = accountingTime().date;
    console.log("=== Daily Earnings Report ===");
    
    // Show today's earnings
    let records = queryDailyEarnings({ startDate: today, endDate: today });
    if (records.length > 0) {
      console.log(`\nToday (${today}):`);
      let dayTotal = 0;
      for (const rec of records) {
        const dailyStr = rec.daily_earnings_usd !== null 
          ? `$${rec.daily_earnings_usd.toFixed(2)}` 
          : "unknown (review required)";
        console.log(`  ${rec.platform} (port ${rec.port}): total=$${rec.current_total_usd?.toFixed(2) ?? "unknown"}, today=${dailyStr}`);
        if (rec.daily_earnings_usd !== null) {
          dayTotal += rec.daily_earnings_usd;
        }
      }
      console.log(`  DAY TOTAL: $${dayTotal.toFixed(2)}`);
    } else {
      console.log("No daily earnings records for today yet.");
    }
    
    // Show last 7 days summary
    const weekAgo = new Date();
    weekAgo.setDate(weekAgo.getDate() - 7);
    const weekStart = accountingTime(weekAgo).date;
    records = queryDailyEarnings({ startDate: weekStart, endDate: today });
    
    if (records.length > 0) {
      console.log("\nLast 7 days summary (by platform):");
      const byPlatform = {};
      for (const rec of records) {
        if (!byPlatform[rec.platform]) {
          byPlatform[rec.platform] = { port: rec.port, total: 0, count: 0 };
        }
        if (rec.daily_earnings_usd !== null) {
          byPlatform[rec.platform].total += rec.daily_earnings_usd;
          byPlatform[rec.platform].count++;
        }
      }
      for (const [platform, data] of Object.entries(byPlatform)) {
        console.log(`  ${platform} (port ${data.port}): $${data.total.toFixed(2)} over ${data.count} day(s)`);
      }
    }
    
    process.exit(0);
  }

  console.log("=== Survey Fleet Earnings Sync ===");
  const res = syncEarnings({
    dailyHeartbeat: isDaily,
    forceGraph: isForce,
    silent: false,
  });

  console.log(`Markers processed: ${res.markersProcessed}, quarantined: ${res.quarantined.length}`);
  console.log(`Snapshots appended: ${res.snapshotsAppended.length}`);
  if (res.heartbeatsAppended.length > 0) {
    console.log(`Daily heartbeats appended: ${res.heartbeatsAppended.length}`);
  }
  if (res.graphRebuilt) {
    console.log("Earnings graph refreshed: reports/earnings_graph.html");
  }

  // Display by PLATFORM (deduped): the same platform can appear under two account
  // keys, so summing per-account latestBalances() would count it twice.
  console.log("\n--- Current Balances (by platform) ---");
  let grandTotal = 0;
  for (const [platform, entry] of latestPlatformBalances()) {
    if (String(platform).startsWith("_test")) continue;
    console.log(`  ${platform}: $${entry.balance_usd.toFixed(2)} (port ${entry.port}, ${entry.ts})`);
    grandTotal += entry.balance_usd;
  }
  grandTotal = Math.round(grandTotal * 100) / 100;
  console.log(`\n  TOTAL: $${grandTotal.toFixed(2)}`);
}


