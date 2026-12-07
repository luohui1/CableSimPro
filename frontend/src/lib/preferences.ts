export type Preferences = {
  theme: "light" | "dark";
  reducedMotion: boolean;
  studyGuide?: boolean;
};
export function preferences(): Preferences {
  try {
    const raw = JSON.parse(
      localStorage.getItem("cablesim-preferences") || "{}",
    );
    return {
      theme: raw.theme === "dark" ? "dark" : "light",
      reducedMotion: raw.reducedMotion === true,
      studyGuide: raw.studyGuide !== false,
    };
  } catch {
    return { theme: "light", reducedMotion: false, studyGuide: true };
  }
}
export function savePreferences(value: Preferences) {
  localStorage.setItem(
    "cablesim-preferences",
    JSON.stringify({
      theme: value.theme,
      reducedMotion: value.reducedMotion,
      studyGuide: value.studyGuide !== false,
    }),
  );
  document.documentElement.dataset.reducedMotion = value.reducedMotion
    ? "true"
    : "false";
}
