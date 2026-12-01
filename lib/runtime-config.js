export const DEFAULT_HOST_RUNTIME_CONFIG = Object.freeze({
  preLaunchCommand: "",
  updatePreCommand: "",
  yolo: true,
  residentSessionLimit: null,
  defaultAgyProfile: "",
  updatedAt: null,
});

const AGY_PROFILE_NAME_RE = /^[a-zA-Z0-9._-]{1,64}$/;

export function normalizeAgyProfileName(value, fallback = "") {
  const defaultVal =
    typeof fallback === "string" &&
    fallback !== "." &&
    fallback !== ".." &&
    AGY_PROFILE_NAME_RE.test(fallback.trim())
      ? fallback.trim()
      : "";
  if (value === undefined) return defaultVal;
  if (value === null || value === "") return "";
  const cleaned = String(value).trim();
  if (!cleaned) return "";
  if (cleaned === "." || cleaned === ".." || !AGY_PROFILE_NAME_RE.test(cleaned)) {
    return defaultVal;
  }
  return cleaned;
}

export function normalizePreLaunchCommand(value, fallback = "") {
  const candidate = typeof value === "string" ? value : fallback;
  return String(candidate || "")
    .replaceAll("\0", "")
    .replace(/\r\n?/g, "\n")
    .trim()
    .slice(0, 4_000);
}

export function normalizeResidentSessionLimit(value, fallback = null) {
  const defaultLimit =
    Number.isInteger(fallback) && fallback >= 0 && fallback <= 64
      ? fallback
      : null;
  if (value === undefined) return defaultLimit;
  if (value === null || value === "") return null;
  const numeric =
    typeof value === "number" ? value : Number(String(value).trim());
  return Number.isInteger(numeric) && numeric >= 0 && numeric <= 64
    ? numeric
    : defaultLimit;
}

export function normalizeHostRuntimeConfig(value, fallback = {}) {
  const base = {
    ...DEFAULT_HOST_RUNTIME_CONFIG,
    ...(fallback && typeof fallback === "object" ? fallback : {}),
  };
  return {
    preLaunchCommand: normalizePreLaunchCommand(
      value?.preLaunchCommand,
      base.preLaunchCommand,
    ),
    updatePreCommand: normalizePreLaunchCommand(
      value?.updatePreCommand,
      base.updatePreCommand,
    ),
    yolo: typeof value?.yolo === "boolean" ? value.yolo : base.yolo !== false,
    residentSessionLimit: normalizeResidentSessionLimit(
      value?.residentSessionLimit,
      base.residentSessionLimit,
    ),
    defaultAgyProfile: normalizeAgyProfileName(
      value?.defaultAgyProfile,
      base.defaultAgyProfile,
    ),
    updatedAt:
      typeof value?.updatedAt === "string" ? value.updatedAt : base.updatedAt || null,
  };
}

export function runtimePolicy(yolo = true) {
  return yolo === false
    ? {
        yolo: false,
        approvalPolicy: "on-request",
        sandbox: "workspace-write",
        sandboxPolicy: { type: "workspaceWrite" },
      }
    : {
        yolo: true,
        approvalPolicy: "never",
        sandbox: "danger-full-access",
        sandboxPolicy: { type: "dangerFullAccess" },
      };
}
