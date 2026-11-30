/**
 * Map backend face labels → HUD display fields.
 * The backend assigns identity (name, Face-a3f2, or Unknown-N); this only formats it.
 */

export function identifyFace(edge: {
  label?: string;
  identity?: string;
  category?: string;
  track_id?: number;
  face_uid?: string;
  score: number;
}): {
  id: string;
  display: string;
  category: "face" | "person" | "object";
  confidence: number;
} {
  const raw = String(edge.label || "obj").toLowerCase();
  const cat = String(edge.category || "").toLowerCase();
  const isFace = cat === "face" || raw.includes("face");

  // Identity is decided by the backend (face-identity.js) — display it as-is
  const stableLabel = () => edge.identity?.trim() || "Face";

  if (isFace) {
    const name = stableLabel();
    return {
      id: name.toUpperCase(),
      display: name,
      category: "face",
      confidence: edge.score,
    };
  }

  if (raw.includes("person")) {
    const name = stableLabel();
    return {
      id: name.toUpperCase(),
      display: name,
      category: "person",
      confidence: edge.score,
    };
  }

  return {
    id: raw.toUpperCase().slice(0, 16),
    display: raw.toUpperCase().slice(0, 16),
    category: "object",
    confidence: edge.score,
  };
}
