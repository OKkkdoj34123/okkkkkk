/**
 * Resolve a public asset against Vite's configured base path.
 * @param {string} path Public-root path such as `/icons/example.png`.
 * @returns {string} Base-aware URL safe for GitHub Pages subpaths.
 */
export function assetUrl(path) {
  const base =
    typeof import.meta !== "undefined" && import.meta.env
      ? import.meta.env.BASE_URL || "/"
      : "/";
  return `${base}${String(path).replace(/^\//, "")}`;
}
