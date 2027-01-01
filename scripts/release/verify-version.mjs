#!/usr/bin/env node
/**
 * Verify that a release tag matches every version-bearing file in the project.
 *
 * Usage: node scripts/release/verify-version.mjs v1.2.3
 * Prints GitHub Actions outputs (version, prerelease, android_code) on success.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const tag = process.argv[2] || process.env.GITHUB_REF_NAME || "";

const SEMVER_TAG =
  /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

function fail(message) {
  console.error(`Release version check failed: ${message}`);
  process.exit(1);
}

function read(relativePath) {
  return readFileSync(resolve(root, relativePath), "utf8");
}

function match(text, regex, label) {
  const result = regex.exec(text);
  if (!result) fail(`could not find ${label}`);
  return result[1];
}

const tagMatch = SEMVER_TAG.exec(tag);
if (!tagMatch) {
  fail(`tag "${tag}" must follow vMAJOR.MINOR.PATCH with an optional -prerelease suffix`);
}
const version = tag.slice(1);
const prerelease = Boolean(tagMatch[4]);

const packageJson = JSON.parse(read("package.json"));
const packageLock = JSON.parse(read("package-lock.json"));
const cargoToml = read("src-tauri/Cargo.toml");
const cargoLock = read("src-tauri/Cargo.lock");
const tauriConfig = JSON.parse(read("src-tauri/tauri.conf.json"));
const tauriHostConfig = JSON.parse(read("src-tauri/tauri.server.conf.json"));
const tauriClientConfig = JSON.parse(read("src-tauri/tauri.client.conf.json"));
const gradle = read("android/app/build.gradle.kts");
const apiTs = read("src/lib/api.ts");
const androidClient = read("android/app/src/main/java/com/siow/mobile/data/ApiClient.kt");

const cargoPackageSection = cargoToml.split(/^\[/m).find((part) => part.startsWith("package]")) || "";
const cargoVersion = match(cargoPackageSection, /^version\s*=\s*"([^"]+)"/m, "src-tauri/Cargo.toml package version");
const cargoLockVersion = match(
  cargoLock,
  /\[\[package\]\]\s*\r?\nname = "siow"\s*\r?\nversion = "([^"]+)"/,
  "src-tauri/Cargo.lock siow package version",
);
const androidVersionName = match(gradle, /versionName\s*=\s*"([^"]+)"/, "Android versionName");
const androidVersionCodeRaw = match(gradle, /versionCode\s*=\s*(\d+)/, "Android versionCode");
const androidVersionCode = Number(androidVersionCodeRaw);
if (!Number.isSafeInteger(androidVersionCode) || androidVersionCode < 1 || androidVersionCode > 2100000000) {
  fail(`Android versionCode ${androidVersionCodeRaw} is outside the valid range 1..2100000000`);
}

const observed = {
  "package.json version": packageJson.version,
  "package-lock.json version": packageLock.version,
  "package-lock.json packages[''].version": packageLock.packages?.[""]?.version,
  "src-tauri/Cargo.toml version": cargoVersion,
  "src-tauri/Cargo.lock siow version": cargoLockVersion,
  "src-tauri/tauri.conf.json version": tauriConfig.version,
  "Android versionName": androidVersionName,
  "src/lib/api.ts clientVersion": match(apiTs, /clientVersion:\s*"([^"]+)"/, "desktop clientVersion"),
  "Android USER_AGENT version": match(androidClient, /USER_AGENT\s*=\s*"Siow-Android\/([^"]+)"/, "Android USER_AGENT"),
  "Android clientVersion": match(
    androidClient,
    /\.put\("clientVersion",\s*"([^"]+)"\)/,
    "Android clientVersion",
  ),
};

if (!packageJson.scripts?.["build:installer:client"] || !packageJson.scripts?.["build:installer:host"]) {
  fail("package.json must define build:installer:client and build:installer:host");
}
for (const [label, config, productName, identifier] of [
  ["src-tauri/tauri.conf.json", tauriConfig, "Siow Host", "com.siow.host"],
  ["src-tauri/tauri.server.conf.json", tauriHostConfig, "Siow Host", "com.siow.host"],
  ["src-tauri/tauri.client.conf.json", tauriClientConfig, "Siow Client", "com.siow.client"],
]) {
  if (config.productName !== productName) {
    fail(`${label} productName must be "${productName}", found ${JSON.stringify(config.productName)}`);
  }
  if (config.identifier !== identifier) {
    fail(`${label} identifier must be "${identifier}", found ${JSON.stringify(config.identifier)}`);
  }
}

const mismatches = Object.entries(observed).filter(([, value]) => value !== version);
if (mismatches.length > 0) {
  for (const [label, value] of mismatches) {
    console.error(`${label}: expected ${version}, found ${String(value)}`);
  }
  fail(`tag ${tag} does not match all project version files`);
}

console.log(`version=${version}`);
console.log(`prerelease=${prerelease}`);
console.log(`android_code=${androidVersionCode}`);
