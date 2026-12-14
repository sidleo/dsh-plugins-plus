/**
 * Legacy session-plane row — @sidleo3/dsh-plugins-plus/skill-filesystem/preset
 *
 * Earlier releases inserted this row into the selected presets. The component
 * is a global-layer provider now (see `./index.ts`), so this module exists only
 * so a profile that still references it does not try to load a missing module;
 * the takeover engine removes those rows on its next pass.
 *
 * It intentionally registers nothing: the activator row already owns the
 * provider, and a second registration would list every candidate twice.
 *
 * @module @sidleo3/dsh-plugins-plus/skill-filesystem/preset
 */

export const name = 'skill-filesystem-plus'

/** @deprecated Kept only so an old preset row keeps loading; it does nothing. */
export function apply(): void {}

/** Discovery primitives re-exported for `pnpm smoke` regression checks. */
export { computeRoots, decodeSkill } from './provider.ts'
