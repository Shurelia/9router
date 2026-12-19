"use server";

import { NextResponse } from "next/server";
import { exec } from "child_process";
import { promisify } from "util";
import fs from "fs/promises";
import path from "path";
import os from "os";
import { DEFAULT_PLUGINS } from "@/shared/constants/coworkPlugins";
import { UPDATER_CONFIG } from "@/shared/constants/config";
import { claudeCompactConfig, isValidClaudeCompactModel, readCompactHeaders } from "@/shared/constants/cliTools";

const APP_PORT = UPDATER_CONFIG.appPort || 20127;
const execAsync = promisify(exec);

function setCompactModel(settings, model) {
  const env = settings.env;
  if (model) {
    const { env: compactEnv, ...preferences } = claudeCompactConfig(model, settings);
    Object.assign(env, compactEnv);
    Object.assign(settings, preferences);
    return;
  }

  const { model: current, other } = readCompactHeaders(env);
  const previous = settings._9routerCompactRestore;
  if (!current && !previous) return;
  if (other) env.ANTHROPIC_CUSTOM_HEADERS = other;
  else delete env.ANTHROPIC_CUSTOM_HEADERS;
  if (!previous) return;
  if (env.CLAUDE_CODE_GATEWAY_HINT_HEADERS === "1") {
    if (typeof previous.hints === "string") env.CLAUDE_CODE_GATEWAY_HINT_HEADERS = previous.hints;
    else delete env.CLAUDE_CODE_GATEWAY_HINT_HEADERS;
  }
  if (settings.precomputeCompactionEnabled === false) {
    if (typeof previous.precompute === "boolean") settings.precomputeCompactionEnabled = previous.precompute;
    else delete settings.precomputeCompactionEnabled;
  }
  delete settings._9routerCompactRestore;
}

// Exa MCP def — reuse from coworkPlugins (DRY).
const EXA_PLUGIN = DEFAULT_PLUGINS.find((p) => p.name === "exa");
const buildExaMcpEntry = () => ({
  type: EXA_PLUGIN.transport,
  url: EXA_PLUGIN.url,
});

// Get claude settings path based on OS
const getClaudeSettingsPath = () => {
  const homeDir = os.homedir();
  return path.join(homeDir, ".claude", "settings.json");
};

// Claude Code CLI reads mcpServers from ~/.claude.json (NOT settings.json).
const getClaudeJsonPath = () => path.join(os.homedir(), ".claude.json");

const readClaudeJson = async () => {
  try {
    const content = await fs.readFile(getClaudeJsonPath(), "utf-8");
    return JSON.parse(content.replace(/,(\s*[}\]])/g, "$1"));
  } catch {
    return null;
  }
};

const writeClaudeJsonWebSearch = async (webSearchProvider, webFetchProvider, baseUrl) => {
  const filePath = getClaudeJsonPath();
  let data = {};
  try {
    data = JSON.parse(await fs.readFile(filePath, "utf-8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  data.mcpServers = { ...(data.mcpServers || {}) };
  delete data.mcpServers.exa;
  delete data.mcpServers["9router-web"];
  delete data.mcpServers["9router-search"];

  if (webSearchProvider === "exa") {
    if (EXA_PLUGIN) data.mcpServers.exa = buildExaMcpEntry();
  }

  const searchParam = webSearchProvider && webSearchProvider !== "exa" ? webSearchProvider : "";
  const fetchParam = webFetchProvider || "";

  if (searchParam || fetchParam) {
    const rootUrl = (baseUrl || `http://localhost:${APP_PORT}`).replace(/\/v1\/?$/, "");
    const params = new URLSearchParams();
    if (searchParam) params.set("searchProvider", searchParam);
    if (fetchParam) params.set("fetchProvider", fetchParam);
    data.mcpServers["9router-web"] = {
      type: "sse",
      url: `${rootUrl}/api/mcp/web-search/sse?${params.toString()}`,
    };
  }

  if (Object.keys(data.mcpServers).length === 0) {
    delete data.mcpServers;
  }
  await fs.writeFile(filePath, JSON.stringify(data, null, 2));
};


// Check if claude CLI is installed (via which/where or config file exists)
const checkClaudeInstalled = async () => {
  try {
    const isWindows = os.platform() === "win32";
    const command = isWindows ? "where claude" : "which claude";
    const env = isWindows
      ? { ...process.env, PATH: `${process.env.APPDATA}\\npm;${process.env.PATH}` }
      : process.env;
    await execAsync(command, { windowsHide: true, env });
    return true;
  } catch {
    try {
      await fs.access(getClaudeSettingsPath());
      return true;
    } catch {
      return false;
    }
  }
};

// Read current settings
const readSettings = async () => {
  try {
    const settingsPath = getClaudeSettingsPath();
    const content = await fs.readFile(settingsPath, "utf-8");
    // Tolerate JSONC (trailing commas) and treat unparseable files as "no config"
    // rather than throwing a 500 that the UI misreads as "tool not installed".
    const stripped = content.replace(/,(\s*[}\]])/g, "$1");
    return JSON.parse(stripped);
  } catch (error) {
    return null;
  }
};

// GET - Check claude CLI and read current settings
export async function GET() {
  try {
    const isInstalled = await checkClaudeInstalled();
    
    if (!isInstalled) {
      return NextResponse.json({
        installed: false,
        settings: null,
        message: "Claude CLI is not installed",
      });
    }

    const settings = await readSettings();
    const has9Router = !!(settings?.env?.ANTHROPIC_BASE_URL);
    const claudeJson = await readClaudeJson();
    let webSearchProvider = "";
    let webFetchProvider = "";
    if (claudeJson?.mcpServers?.exa) {
      webSearchProvider = "exa";
    }
    const webMcp = claudeJson?.mcpServers?.["9router-web"];
    if (webMcp?.url) {
      try {
        const u = new URL(webMcp.url);
        if (!webSearchProvider) {
          webSearchProvider = u.searchParams.get("searchProvider") || u.searchParams.get("provider") || "";
        }
        webFetchProvider = u.searchParams.get("fetchProvider") || "";
      } catch {
        webSearchProvider = "ag";
      }
    }

    return NextResponse.json({
      installed: true,
      settings,
      compactModel: readCompactHeaders(settings?.env).model,
      has9Router,
      exaMcpEnabled: !!claudeJson?.mcpServers?.exa || !!webSearchProvider,
      webSearchProvider,
      webFetchProvider,
      settingsPath: getClaudeSettingsPath(),
    });
  } catch (error) {
    console.log("Error checking claude settings:", error);
    return NextResponse.json(
      { error: "Failed to check claude settings" },
      { status: 500 }
    );
  }
}

// POST - Backup old fields and write new settings
export async function POST(request) {
  try {
    const { env, exaMcpEnabled, webSearchProvider, webFetchProvider, autoCompactWindow, compactModel } = await request.json();

    if (!env || typeof env !== "object" || Array.isArray(env)) {
      return NextResponse.json({ error: "Invalid env object" }, { status: 400 });
    }
    if (compactModel !== undefined && compactModel !== "" && !isValidClaudeCompactModel(compactModel)) {
      return NextResponse.json({ error: "Invalid compact model" }, { status: 400 });
    }

    const settingsPath = getClaudeSettingsPath();
    const claudeDir = path.dirname(settingsPath);

    // Ensure .claude directory exists
    await fs.mkdir(claudeDir, { recursive: true });

    // Read current settings
    let currentSettings = {};
    try {
      const content = await fs.readFile(settingsPath, "utf-8");
      currentSettings = JSON.parse(content);
    } catch (error) {
      if (error.code !== "ENOENT") {
        throw error;
      }
    }

    // Normalize ANTHROPIC_BASE_URL to ensure /v1 suffix
    if (env.ANTHROPIC_BASE_URL) {
      env.ANTHROPIC_BASE_URL = env.ANTHROPIC_BASE_URL.endsWith("/v1")
        ? env.ANTHROPIC_BASE_URL
        : `${env.ANTHROPIC_BASE_URL}/v1`;
    }

    // Keep an existing token (real key or earlier config); only add when absent — Reset clears it.
    if (currentSettings.env?.ANTHROPIC_AUTH_TOKEN) {
      delete env.ANTHROPIC_AUTH_TOKEN;
    }

    // Merge new env with existing settings
    const newSettings = {
      ...currentSettings,
      hasCompletedOnboarding: true,
      env: {
        ...(currentSettings.env || {}),
        ...env,
      },
    };

    // CLAUDE_CODE_AUTO_COMPACT_WINDOW — the token threshold that triggers
    // auto-compact. Only set when a concrete value is chosen; "Default" removes
    // the key so Claude Code derives the window from the model.
    if (autoCompactWindow) {
      newSettings.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = String(autoCompactWindow);
    } else {
      delete newSettings.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
    }

    if (compactModel !== undefined) setCompactModel(newSettings, compactModel.trim());
    await fs.writeFile(settingsPath, JSON.stringify(newSettings, null, 2));

    // Web Search / Fetch MCP configuration — write to ~/.claude.json
    const chosenSearch = webSearchProvider !== undefined
      ? webSearchProvider
      : (exaMcpEnabled ? "exa" : "");
    const chosenFetch = webFetchProvider || "";
    await writeClaudeJsonWebSearch(chosenSearch, chosenFetch, env.ANTHROPIC_BASE_URL);

    return NextResponse.json({
      success: true,
      message: "Settings updated successfully",
    });
  } catch (error) {
    console.log("Error updating claude settings:", error);
    return NextResponse.json(
      { error: "Failed to update claude settings" },
      { status: 500 }
    );
  }
}

// Fields to remove when resetting
const RESET_ENV_KEYS = [
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_DEFAULT_OPUS_MODEL",
  "ANTHROPIC_DEFAULT_SONNET_MODEL",
  "ANTHROPIC_DEFAULT_HAIKU_MODEL",
  "API_TIMEOUT_MS",
  "CLAUDE_CODE_AUTO_COMPACT_WINDOW",
];

// DELETE - Reset settings (remove env fields)
export async function DELETE() {
  try {
    const settingsPath = getClaudeSettingsPath();

    // Read current settings
    let currentSettings = {};
    try {
      const content = await fs.readFile(settingsPath, "utf-8");
      currentSettings = JSON.parse(content);
    } catch (error) {
      if (error.code === "ENOENT") {
        return NextResponse.json({
          success: true,
          message: "No settings file to reset",
        });
      }
      throw error;
    }

    // Remove specified env fields
    if (currentSettings.env) {
      setCompactModel(currentSettings, "");
      RESET_ENV_KEYS.forEach((key) => {
        delete currentSettings.env[key];
      });
      
      // Clean up empty env object
      if (Object.keys(currentSettings.env).length === 0) {
        delete currentSettings.env;
      }
    }

    // Remove injected MCP servers (Exa or 9Router web search) from ~/.claude.json
    await writeClaudeJsonWebSearch("", "");

    // Write updated settings
    await fs.writeFile(settingsPath, JSON.stringify(currentSettings, null, 2));

    return NextResponse.json({
      success: true,
      message: "Settings reset successfully",
    });
  } catch (error) {
    console.log("Error resetting claude settings:", error);
    return NextResponse.json(
      { error: "Failed to reset claude settings" },
      { status: 500 }
    );
  }
}
