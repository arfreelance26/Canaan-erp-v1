/**
 * What the login page shares with its 3D Port scene (lib/login-scene-3d.ts).
 * Kept apart so the page can use these without pulling three.js into its
 * bundle: the scene itself is loaded on demand, after the sign-in card shows.
 */

/** The scene's floor colour; the page wears it so the scene and the card's side are one surface. */
export const SCENE_FLOOR = "#eef1f6";
/** The quay by night (the dark-mode scene). */
export const SCENE_FLOOR_NIGHT = "#1e2637";

export type LoginScene = {
  /** Sign-in succeeded: the loaded truck leaves in a hurry. */
  depart: () => void;
  destroy: () => void;
};
