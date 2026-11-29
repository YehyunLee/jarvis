/**
 * Map edge face tracks → HUD labels.
 * Daemon assigns a stable UUID label (Face-a3f2) per person until a gallery name exists.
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

  const stableLabel = () => {
    if (edge.identity?.trim()) return edge.identity.trim();
    if (edge.face_uid?.trim()) return `Face-${edge.face_uid.trim()}`;
    if (edge.track_id != null) return `Face-${edge.track_id}`;
    return "Face";
  };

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
