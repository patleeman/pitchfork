#!/usr/bin/env node
/**
 * Portable App Store Connect TestFlight distribution helper for Pitchfork Mobile.
 *
 * Waits for an uploaded iOS build to reach processingState=VALID, optionally
 * ensures an external beta group exists, attaches the build to the group,
 * optionally submits it for Beta App Review, and prints the group's public
 * TestFlight link when enabled.
 *
 * Zero hardcoded personal hostnames, team IDs, bundle IDs, app IDs, or secrets.
 */
import { createSign } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const ASC_BASE_URL = "https://api.appstoreconnect.apple.com";
const DEFAULT_GROUP = "Public Beta";
const DEFAULT_TIMEOUT_MINUTES = 45;
const MIN_TIMEOUT_MINUTES = 1;
const MAX_TIMEOUT_MINUTES = 120;
const DEFAULT_POLL_SECONDS = 30;
const DEFAULT_MAX_PAGES = 20;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_BASE_BACKOFF_MS = 500;
const BUILD_NUMBER_RE = /^\d+(?:\.\d+)*$/u;
const VERSION_RE = /^\d+\.\d+\.\d+$/u;
const APP_ID_RE = /^\d+$/u;
const BEARER_TOKEN_RE = /Bearer\s+[A-Za-z0-9._~+/=-]+/giu;
const JWT_TOKEN_RE = /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/gu;

export function usageText() {
  return `Usage: node apps/mobile/scripts/testflight-distribute.mjs [options]

Options:
  --build <number>             Build number (required unless BUILD_NUMBER is set; e.g. 20270102.1225)
  --version <X.Y.Z>            Optional marketing version filter (or MARKETING_VERSION)
  --group <name>               Beta group name (default: "${DEFAULT_GROUP}", or ASC_EXTERNAL_GROUP)
  --app-id <id>                App Store Connect app ID (or ASC_APP_ID)
  --bundle-id <id>             Bundle ID used to look up app ID when --app-id is unset (or BUNDLE_ID)
  --key-id <id>                App Store Connect API key ID (or ASC_KEY_ID)
  --issuer-id <id>             App Store Connect issuer ID (or ASC_ISSUER_ID)
  --key-path <path>            Path to AuthKey_*.p8 file (or ASC_KEY_PATH)
  --env-file <path>            Optional dotenv file exporting ASC_* / BUNDLE_ID (or TESTFLIGHT_ENV)
  --ensure-group               Create the external beta group with public link enabled if missing
  --submit-review              Submit the build for Beta App Review when attaching to an external group
  --timeout-minutes <N>        Wait timeout in minutes (${MIN_TIMEOUT_MINUTES}-${MAX_TIMEOUT_MINUTES}, default: ${DEFAULT_TIMEOUT_MINUTES})
  --poll-interval-seconds <N>  Polling interval in seconds (default: ${DEFAULT_POLL_SECONDS})
  --dry-run                    Validate configuration and print the plan without calling ASC
  -h, --help                   Show this help message
`;
}

export function expandHome(rawPath, home = homedir()) {
  if (!rawPath) return "";
  if (rawPath === "~") return home;
  if (rawPath.startsWith("~/")) return path.join(home, rawPath.slice(2));
  return rawPath;
}

function parseEnvValue(rawValue) {
  const value = rawValue.trim();
  if (!value) return "";
  if (value.startsWith("'")) {
    const end = value.indexOf("'", 1);
    return end === -1 ? value.slice(1) : value.slice(1, end);
  }
  if (value.startsWith('"')) {
    let out = "";
    for (let i = 1; i < value.length; i += 1) {
      const ch = value[i];
      if (ch === "\\" && i + 1 < value.length) {
        const next = value[i + 1];
        if (next === '"' || next === "\\") {
          out += next;
          i += 1;
          continue;
        }
      }
      if (ch === '"') break;
      out += ch;
    }
    return out;
  }
  const hashIndex = value.indexOf("#");
  return (hashIndex === -1 ? value : value.slice(0, hashIndex)).trim();
}

export function parseEnvText(text) {
  const out = {};
  for (const rawLine of String(text ?? "").split(/\r?\n/u)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const withoutExport = trimmed.startsWith("export ") ? trimmed.slice(7).trim() : trimmed;
    const match = withoutExport.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/u);
    if (!match) continue;
    const key = match[1];
    out[key] = parseEnvValue(match[2]);
  }
  return out;
}

export function parseArgs(argv) {
  const options = {
    version: "",
    build: "",
    group: "",
    appId: "",
    bundleId: "",
    keyId: "",
    issuerId: "",
    keyPath: "",
    envFile: "",
    ensureGroup: false,
    submitReview: false,
    timeoutMinutes: DEFAULT_TIMEOUT_MINUTES,
    pollIntervalSeconds: DEFAULT_POLL_SECONDS,
    dryRun: false,
    help: false,
  };

  const requireValue = (index, flag) => {
    const value = argv[index + 1];
    if (value === undefined || value === "" || value.startsWith("-")) {
      throw new Error(`Option ${flag} requires a non-flag value.`);
    }
    return value;
  };

  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    switch (flag) {
      case "--version":
        options.version = requireValue(index, flag);
        index += 1;
        break;
      case "--build":
        options.build = requireValue(index, flag);
        index += 1;
        break;
      case "--group":
        options.group = requireValue(index, flag);
        index += 1;
        break;
      case "--app-id":
        options.appId = requireValue(index, flag);
        index += 1;
        break;
      case "--bundle-id":
        options.bundleId = requireValue(index, flag);
        index += 1;
        break;
      case "--key-id":
        options.keyId = requireValue(index, flag);
        index += 1;
        break;
      case "--issuer-id":
        options.issuerId = requireValue(index, flag);
        index += 1;
        break;
      case "--key-path":
        options.keyPath = requireValue(index, flag);
        index += 1;
        break;
      case "--env-file":
        options.envFile = requireValue(index, flag);
        index += 1;
        break;
      case "--timeout-minutes":
        options.timeoutMinutes = Number(requireValue(index, flag));
        index += 1;
        break;
      case "--poll-interval-seconds":
        options.pollIntervalSeconds = Number(requireValue(index, flag));
        index += 1;
        break;
      case "--ensure-group":
        options.ensureGroup = true;
        break;
      case "--submit-review":
        options.submitReview = true;
        break;
      case "--dry-run":
        options.dryRun = true;
        break;
      case "-h":
      case "--help":
        options.help = true;
        break;
      default:
        throw new Error(`Unknown argument: ${flag}`);
    }
  }

  return options;
}

export function resolveConfig(options, env = process.env, opts = {}) {
  const readFile = opts.readFile ?? ((p) => readFileSync(p, "utf8"));
  const fileExists = opts.exists ?? existsSync;
  const home = opts.home ?? homedir();

  const envFileRaw = options.envFile || env.TESTFLIGHT_ENV || "";
  const envFile = expandHome(envFileRaw, home);
  let fileEnv = {};
  if (envFile) {
    if (!fileExists(envFile)) {
      throw new Error(`TESTFLIGHT_ENV file not found: ${envFile}`);
    }
    fileEnv = parseEnvText(readFile(envFile));
  }

  const pick = (...vals) => {
    for (const v of vals) {
      if (typeof v === "string" && v.trim().length > 0) return v.trim();
    }
    return "";
  };

  const version = pick(options.version, env.MARKETING_VERSION, fileEnv.MARKETING_VERSION);
  const build = pick(options.build, env.BUILD_NUMBER, fileEnv.BUILD_NUMBER);
  const group = pick(
    options.group,
    env.ASC_EXTERNAL_GROUP,
    env.TESTFLIGHT_GROUP,
    fileEnv.ASC_EXTERNAL_GROUP,
    fileEnv.TESTFLIGHT_GROUP,
    DEFAULT_GROUP,
  );
  const appId = pick(options.appId, env.ASC_APP_ID, fileEnv.ASC_APP_ID);
  const bundleId = pick(
    options.bundleId,
    env.BUNDLE_ID,
    env.PRODUCT_BUNDLE_IDENTIFIER,
    fileEnv.BUNDLE_ID,
    fileEnv.PRODUCT_BUNDLE_IDENTIFIER,
  );
  const keyId = pick(options.keyId, env.ASC_KEY_ID, fileEnv.ASC_KEY_ID);
  const issuerId = pick(options.issuerId, env.ASC_ISSUER_ID, fileEnv.ASC_ISSUER_ID);
  const keyPath = expandHome(pick(options.keyPath, env.ASC_KEY_PATH, fileEnv.ASC_KEY_PATH), home);

  if (!BUILD_NUMBER_RE.test(build)) {
    throw new Error(`--build must be a numeric or dotted build number, got '${build}'.`);
  }
  if (version && !VERSION_RE.test(version)) {
    throw new Error(`--version must be X.Y.Z, got '${version}'.`);
  }
  if (!group) {
    throw new Error("--group must be a non-empty beta group name.");
  }
  if (appId && !APP_ID_RE.test(appId)) {
    throw new Error("--app-id must contain digits only.");
  }
  if (!appId && !bundleId) {
    throw new Error("Either --app-id (ASC_APP_ID) or --bundle-id (BUNDLE_ID) is required.");
  }
  if (!keyId || !issuerId || !keyPath) {
    throw new Error(
      "ASC_KEY_ID, ASC_ISSUER_ID, and ASC_KEY_PATH are required (via flags, env, or --env-file).",
    );
  }
  if (
    !Number.isFinite(options.timeoutMinutes) ||
    options.timeoutMinutes < MIN_TIMEOUT_MINUTES ||
    options.timeoutMinutes > MAX_TIMEOUT_MINUTES
  ) {
    throw new Error(
      `--timeout-minutes must be between ${MIN_TIMEOUT_MINUTES} and ${MAX_TIMEOUT_MINUTES}.`,
    );
  }
  if (!Number.isFinite(options.pollIntervalSeconds) || options.pollIntervalSeconds <= 0) {
    throw new Error("--poll-interval-seconds must be a positive number.");
  }
  if (!options.dryRun && !fileExists(keyPath)) {
    throw new Error("ASC_KEY_PATH file does not exist.");
  }

  return {
    version,
    build,
    group,
    appId,
    bundleId,
    keyId,
    issuerId,
    keyPath,
    ensureGroup: Boolean(options.ensureGroup),
    submitReview: Boolean(options.submitReview),
    timeoutMinutes: options.timeoutMinutes,
    pollIntervalSeconds: options.pollIntervalSeconds,
    dryRun: Boolean(options.dryRun),
  };
}

export function redactSensitive(text, values = []) {
  let out = String(text ?? "");
  for (const val of values) {
    if (typeof val === "string" && val.length >= 4) {
      out = out.replaceAll(val, "<redacted>");
    }
  }
  out = out.replace(BEARER_TOKEN_RE, "Bearer <redacted>");
  out = out.replace(JWT_TOKEN_RE, "<redacted-jwt>");
  return out;
}

export function signAscJwt({ keyId, issuerId, privateKey, nowSeconds }) {
  const base64url = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const now = nowSeconds ?? Math.floor(Date.now() / 1000);
  const header = base64url({ alg: "ES256", kid: keyId, typ: "JWT" });
  const payload = base64url({
    iss: issuerId,
    iat: now,
    exp: now + 15 * 60,
    aud: "appstoreconnect-v1",
  });
  const signature = createSign("SHA256")
    .update(`${header}.${payload}`)
    .sign({ key: privateKey, dsaEncoding: "ieee-p1363" })
    .toString("base64url");
  return `${header}.${payload}.${signature}`;
}

function isRetryableStatus(status) {
  return status === 429 || (status >= 500 && status <= 599);
}

function isAbortLikeError(err) {
  return (
    err instanceof Error &&
    (err.name === "AbortError" || err.name === "TimeoutError" || err.name === "TypeError")
  );
}

export function createAscClient(auth, deps = {}) {
  const fetchFn = deps.fetch ?? fetch;
  const nowFn = deps.now ?? Date.now;
  const sleepFn = deps.sleep ?? sleep;
  const requestTimeoutMs = deps.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const maxRetries = deps.maxRetries ?? DEFAULT_MAX_RETRIES;
  const baseBackoffMs = deps.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS;
  let token = signAscJwt({ ...auth, nowSeconds: Math.floor(nowFn() / 1000) });
  let tokenIssuedAt = nowFn();
  const getSecrets = () => [auth.keyId, auth.issuerId, auth.bundleId, token].filter(Boolean);

  return async function request(method, urlPath, body, reqOpts = {}) {
    const deadlineMs = reqOpts.deadlineMs;
    const perRequestTimeoutMs = reqOpts.timeoutMs ?? requestTimeoutMs;
    const fullUrl = urlPath.startsWith("http") ? urlPath : `${ASC_BASE_URL}${urlPath}`;
    const parsedUrl = new URL(fullUrl);
    if (parsedUrl.origin !== ASC_BASE_URL) {
      throw new Error(`Refusing request outside ${ASC_BASE_URL}.`);
    }

    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      if (nowFn() - tokenIssuedAt > 10 * 60 * 1000) {
        token = signAscJwt({ ...auth, nowSeconds: Math.floor(nowFn() / 1000) });
        tokenIssuedAt = nowFn();
      }
      const remainingMs = deadlineMs !== undefined ? deadlineMs - nowFn() : perRequestTimeoutMs;
      if (deadlineMs !== undefined && remainingMs <= 0) {
        throw new Error(`Deadline exceeded before ${method} ${parsedUrl.pathname}.`);
      }
      const timeoutMs = Math.max(1, Math.min(perRequestTimeoutMs, remainingMs));
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);

      try {
        const response = await fetchFn(parsedUrl.toString(), {
          method,
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: controller.signal,
        });
        const text = await response.text();
        if (response.ok) {
          return text ? JSON.parse(text) : null;
        }
        const safeErr = redactSensitive(
          `${method} ${parsedUrl.pathname} -> ${response.status}: ${text}`,
          getSecrets(),
        );
        if (attempt < maxRetries && isRetryableStatus(response.status)) {
          const delayMs = baseBackoffMs * 2 ** attempt;
          if (deadlineMs !== undefined && nowFn() + delayMs >= deadlineMs) {
            throw new Error(safeErr);
          }
          await sleepFn(delayMs);
          continue;
        }
        throw new Error(safeErr);
      } catch (err) {
        const safeMsg = redactSensitive(
          err instanceof Error ? err.message : String(err),
          getSecrets(),
        );
        if (attempt < maxRetries && isAbortLikeError(err)) {
          const delayMs = baseBackoffMs * 2 ** attempt;
          if (deadlineMs !== undefined && nowFn() + delayMs >= deadlineMs) {
            throw new Error(safeMsg);
          }
          await sleepFn(delayMs);
          continue;
        }
        throw new Error(safeMsg);
      } finally {
        clearTimeout(timer);
      }
    }
    throw new Error(`Request exhausted retries: ${method} ${parsedUrl.pathname}`);
  };
}

function normalizeNextUrl(nextLink) {
  if (typeof nextLink !== "string" || !nextLink) return null;
  const parsed = new URL(nextLink);
  if (parsed.protocol !== "https:" || parsed.origin !== ASC_BASE_URL) {
    throw new Error(`Refusing pagination link outside ${ASC_BASE_URL}.`);
  }
  return `${parsed.pathname}${parsed.search}`;
}

export async function fetchPaginated(request, initialPath, options = {}) {
  const maxPages = options.maxPages ?? DEFAULT_MAX_PAGES;
  const reqOpts = options.deadlineMs !== undefined ? { deadlineMs: options.deadlineMs } : undefined;
  const data = [];
  const included = [];
  let nextPath = initialPath;

  for (let page = 0; page < maxPages; page += 1) {
    const result = reqOpts
      ? await request("GET", nextPath, undefined, reqOpts)
      : await request("GET", nextPath);
    if (Array.isArray(result?.data)) data.push(...result.data);
    if (Array.isArray(result?.included)) included.push(...result.included);
    const next = normalizeNextUrl(result?.links?.next);
    if (!next) {
      return { data, included };
    }
    nextPath = next;
  }
  throw new Error(`ASC pagination exceeded ${maxPages} pages for ${initialPath.split("?")[0]}.`);
}

export async function resolveAppId(request, { appId, bundleId }, options = {}) {
  if (appId) return appId;
  const query = new URLSearchParams({
    "filter[bundleId]": bundleId,
    "fields[apps]": "name",
    limit: "50",
  });
  const result = await fetchPaginated(request, `/v1/apps?${query}`, options);
  const matches = result.data ?? [];
  if (matches.length === 0) {
    throw new Error("No App Store Connect app matched the configured bundle identifier.");
  }
  if (matches.length > 1) {
    throw new Error(
      `Multiple App Store Connect apps (${matches.length}) matched the configured bundle identifier; specify --app-id.`,
    );
  }
  return matches[0].id;
}

export async function findOrCreateBetaGroup(
  request,
  appId,
  groupName,
  ensureGroup = false,
  options = {},
) {
  const query = new URLSearchParams({
    "filter[app]": appId,
    "fields[betaGroups]": "name,isInternalGroup,publicLinkEnabled,publicLink,feedbackEnabled",
    limit: "200",
  });
  const result = await fetchPaginated(request, `/v1/betaGroups?${query}`, options);
  const groups = result.data ?? [];
  const named = groups.filter((entry) => entry.attributes?.name === groupName);
  const internalMatch = named.find((entry) => entry.attributes?.isInternalGroup !== false);
  const externalMatches = named.filter((entry) => entry.attributes?.isInternalGroup === false);

  if (internalMatch) {
    throw new Error(
      `Beta group '${groupName}' matches an internal group; refusing to distribute externally to it.`,
    );
  }
  if (externalMatches.length > 1) {
    throw new Error(
      `Multiple external beta groups (${externalMatches.length}) matched '${groupName}'.`,
    );
  }
  if (externalMatches.length === 1) {
    const existing = externalMatches[0];
    return {
      id: existing.id,
      name: existing.attributes?.name ?? groupName,
      isInternal: false,
      publicLinkEnabled: existing.attributes?.publicLinkEnabled === true,
      publicLink: existing.attributes?.publicLink ?? null,
      created: false,
    };
  }
  if (!ensureGroup) {
    const names = groups
      .filter((entry) => entry.attributes?.isInternalGroup === false)
      .map((entry) => entry.attributes?.name)
      .filter(Boolean);
    throw new Error(
      `External beta group '${groupName}' not found. External groups: ${names.join(", ") || "(none)"}.`,
    );
  }
  const created = await request("POST", "/v1/betaGroups", {
    data: {
      type: "betaGroups",
      attributes: {
        name: groupName,
        isInternalGroup: false,
        feedbackEnabled: true,
        publicLinkEnabled: true,
      },
      relationships: {
        app: { data: { type: "apps", id: appId } },
      },
    },
  });
  const data = created?.data;
  if (data?.attributes?.isInternalGroup !== false) {
    throw new Error(`Created beta group '${groupName}' is not marked external.`);
  }
  return {
    id: data.id,
    name: data.attributes?.name ?? groupName,
    isInternal: false,
    publicLinkEnabled: data.attributes?.publicLinkEnabled === true,
    publicLink: data.attributes?.publicLink ?? null,
    created: true,
  };
}

export async function waitForBuild(request, config, deps = {}) {
  const sleepFn = deps.sleep ?? sleep;
  const nowFn = deps.now ?? Date.now;
  const log = deps.log ?? console.log;
  const deadline = nowFn() + config.timeoutMinutes * 60 * 1000;
  const params = new URLSearchParams({
    "filter[app]": config.appId,
    "filter[version]": config.build,
    "fields[builds]": "version,processingState,expired,betaAppReviewSubmission,betaGroups",
    include: "betaAppReviewSubmission,betaGroups",
    "fields[betaAppReviewSubmissions]": "betaReviewState",
    "fields[betaGroups]": "name",
  });
  if (config.version) {
    params.set("filter[preReleaseVersion.version]", config.version);
  }

  const label = config.version ? `${config.version} (${config.build})` : config.build;
  for (;;) {
    if (nowFn() >= deadline) {
      throw new Error(`Build ${label} did not become VALID within ${config.timeoutMinutes}m.`);
    }
    const result = await fetchPaginated(request, `/v1/builds?${params}`, {
      deadlineMs: deadline,
      maxPages: deps.maxPages ?? DEFAULT_MAX_PAGES,
    });
    const unexpired = (result.data ?? []).filter((entry) => !entry.attributes?.expired);
    if (unexpired.length > 1) {
      throw new Error(
        `Multiple unexpired builds (${unexpired.length}) matched ${label}; specify --version to disambiguate.`,
      );
    }
    const found = unexpired[0];
    if (found) {
      const state = found.attributes?.processingState;
      if (state === "VALID") {
        if (nowFn() >= deadline) {
          throw new Error(`Build ${label} did not become VALID within ${config.timeoutMinutes}m.`);
        }
        const included = result.included ?? [];
        const submissionId = found.relationships?.betaAppReviewSubmission?.data?.id;
        const submission = included.find(
          (entry) => entry.type === "betaAppReviewSubmissions" && entry.id === submissionId,
        );
        return {
          id: found.id,
          reviewState: submission?.attributes?.betaReviewState ?? null,
          groupIds: (found.relationships?.betaGroups?.data ?? []).map((entry) => entry.id),
        };
      }
      if (state === "FAILED" || state === "INVALID") {
        throw new Error(`Build ${label} has processingState ${state}.`);
      }
      log(`Build ${label} is ${state}; waiting.`);
    } else {
      log(`Build ${label} is not in App Store Connect yet; waiting.`);
    }
    const remaining = deadline - nowFn();
    if (remaining <= 0) {
      throw new Error(`Build ${label} did not become VALID within ${config.timeoutMinutes}m.`);
    }
    await sleepFn(Math.min(config.pollIntervalSeconds * 1000, remaining));
  }
}

export async function distributeBuild(config, deps = {}) {
  const log = deps.log ?? console.log;
  const label = config.version ? `${config.version} (${config.build})` : config.build;

  if (config.dryRun) {
    const plan = {
      dryRun: true,
      build: config.build,
      version: config.version || null,
      group: config.group,
      appIdConfigured: Boolean(config.appId),
      bundleIdConfigured: Boolean(config.bundleId),
      ensureGroup: config.ensureGroup,
      submitReview: config.submitReview,
    };
    log(JSON.stringify(plan));
    return plan;
  }

  const request =
    deps.request ??
    createAscClient({
      keyId: config.keyId,
      issuerId: config.issuerId,
      bundleId: config.bundleId,
      privateKey: (deps.readFile ?? ((p) => readFileSync(p, "utf8")))(config.keyPath),
    });

  const appId = await resolveAppId(request, { appId: config.appId, bundleId: config.bundleId });
  const group = await findOrCreateBetaGroup(request, appId, config.group, config.ensureGroup);
  const build = await waitForBuild(request, { ...config, appId }, deps);

  log(`Build ${label} is VALID; review state: ${build.reviewState ?? "none"}.`);

  let attached = false;
  if (build.groupIds.includes(group.id)) {
    log(`Build ${label} is already attached to '${group.name}'.`);
  } else {
    await request("POST", `/v1/betaGroups/${group.id}/relationships/builds`, {
      data: [{ type: "builds", id: build.id }],
    });
    attached = true;
    log(`Attached build ${label} to '${group.name}'.`);
  }

  let submittedReview = false;
  if (config.submitReview && !group.isInternal && build.reviewState === null) {
    await request("POST", "/v1/betaAppReviewSubmissions", {
      data: {
        type: "betaAppReviewSubmissions",
        relationships: { build: { data: { type: "builds", id: build.id } } },
      },
    });
    submittedReview = true;
    log(`Submitted build ${label} for Beta App Review.`);
  }

  if (group.publicLink) {
    log(`Public TestFlight link: ${group.publicLink}`);
  }

  return {
    dryRun: false,
    buildId: build.id,
    groupId: group.id,
    groupName: group.name,
    groupCreated: group.created,
    attached,
    submittedReview,
    reviewState: submittedReview ? "WAITING_FOR_REVIEW" : build.reviewState,
    publicLink: group.publicLink,
  };
}

export function isMainModule(metaUrl, argv1) {
  if (!argv1) return false;
  try {
    return realpathSync(fileURLToPath(metaUrl)) === realpathSync(argv1);
  } catch {
    return false;
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(usageText());
    return;
  }
  const config = resolveConfig(options, process.env);
  await distributeBuild(config);
}

if (isMainModule(import.meta.url, process.argv[1])) {
  main().catch((error) => {
    console.error(redactSensitive(error instanceof Error ? error.message : String(error)));
    process.exit(1);
  });
}
