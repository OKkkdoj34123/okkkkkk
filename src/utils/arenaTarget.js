/**
 * Select the first usable arena target from the server's supported shapes.
 * @param {unknown} targets Arena target response or a direct target array.
 * @returns {string|number|null} Target role id when available.
 */
export const pickArenaTargetId = (targets) => {
  if (!targets) return null;

  const candidate = Array.isArray(targets)
    ? targets[0]
    : targets?.rankList?.[0] ||
      targets?.roleList?.[0] ||
      targets?.targets?.[0] ||
      targets?.targetList?.[0] ||
      targets?.list?.[0];

  if (candidate) {
    return candidate.roleId || candidate.id || candidate.targetId || null;
  }
  return targets?.roleId || targets?.id || targets?.targetId || null;
};
