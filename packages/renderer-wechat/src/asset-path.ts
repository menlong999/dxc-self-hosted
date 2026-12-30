export function normalizeLogicalAssetPath(value: string): string | undefined {
  let normalized: string;
  try {
    normalized = decodeURIComponent(value.trim()).replaceAll("\\", "/");
  } catch {
    return undefined;
  }

  if (
    normalized.length === 0 ||
    normalized.includes("\0") ||
    normalized.startsWith("/") ||
    normalized.startsWith("//") ||
    normalized.includes("?") ||
    normalized.includes("#") ||
    /^[a-z][a-z0-9+.-]*:/iu.test(normalized)
  ) {
    return undefined;
  }

  const segments = normalized.split("/");
  const portableSegments = segments[0] === "." ? segments.slice(1) : segments;
  if (
    portableSegments.length === 0 ||
    portableSegments.some((segment) => segment.length === 0 || segment === "." || segment === "..")
  ) {
    return undefined;
  }

  return portableSegments.join("/");
}

export function isSafeLogicalAssetPath(value: string): boolean {
  return normalizeLogicalAssetPath(value) !== undefined;
}
