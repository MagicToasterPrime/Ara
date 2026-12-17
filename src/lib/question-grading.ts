import type {
  RevisionAnswerValue,
  RevisionQuestion,
} from "@/lib/revisions";

export function normalizeTextForMatch(input: string): string {
  return input
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9\s-]/g, "")
    .replace(/\s+/g, " ");
}

const LEADING_ARTICLE_RE =
  /^(?:l\s+|d\s+|de\s+la\s+|de\s+l\s+|du\s+|des\s+|le\s+|la\s+|les\s+|un\s+|une\s+)/;

export function normalizeLegendForMatch(input: string): string {
  let norm = normalizeTextForMatch(input).trim();
  // Strip repeated leading French articles/determiners ("le bonnet" -> "bonnet")
  for (let i = 0; i < 2; i += 1) {
    const stripped = norm.replace(LEADING_ARTICLE_RE, "").trim();
    if (!stripped || stripped === norm) break;
    norm = stripped;
  }
  return norm;
}

export function isLegendMatch(givenRaw: string, expectedRaw: string): boolean {
  const given = normalizeLegendForMatch(givenRaw);
  const expected = normalizeLegendForMatch(expectedRaw);
  if (!given || !expected) return false;
  if (given === expected) return true;

  // Accept any valid parenthetical or slash synonym, e.g. "Réticulum (bonnet)" or "Omasum / Feuillet"
  const segments = expectedRaw
    .split(/[()/]+/)
    .map((s) => normalizeLegendForMatch(s))
    .filter((s) => s.length >= 3);

  return segments.some((seg) => seg === given);
}

export function gradeOcclusionMasks(
  masks: Array<{ id: string; label: string }>,
  ansMap: Record<string, string> | undefined
): {
  passed: boolean;
  correctCount: number;
  totalCount: number;
  maskResults: Record<string, boolean>;
} {
  const maskResults: Record<string, boolean> = {};
  let correctCount = 0;
  for (const m of masks) {
    const ok = Boolean(ansMap && isLegendMatch(ansMap[m.id] || "", m.label || ""));
    maskResults[m.id] = ok;
    if (ok) correctCount += 1;
  }
  return {
    passed: masks.length > 0 && correctCount === masks.length,
    correctCount,
    totalCount: masks.length,
    maskResults,
  };
}

export function isRevisionQuestionCorrect(
  q: RevisionQuestion,
  ans: RevisionAnswerValue | undefined
): boolean {
  if (q.type === "IMAGE_OCCLUSION") {
    const masks = q.masks || [];
    if (
      !ans ||
      typeof ans !== "object" ||
      Array.isArray(ans) ||
      "matchedTarget" in ans
    ) {
      return false;
    }
    return gradeOcclusionMasks(masks, ans as Record<string, string>).passed;
  }
  if (q.type === "QCU" || q.type === "QCM") {
    const selected = Array.isArray(ans)
      ? [...ans].sort((a, b) => a - b)
      : [];
    const expected = [...(q.correctIndices || [])].sort((a, b) => a - b);
    return (
      expected.length > 0 &&
      selected.length === expected.length &&
      selected.every((v, idx) => v === expected[idx])
    );
  }
  if (q.type === "QROC") {
    const given = typeof ans === "string" ? normalizeTextForMatch(ans) : "";
    if (given.length < 2) return false;
    const expected = q.correctAnswer
      ? normalizeTextForMatch(q.correctAnswer)
      : "";
    const matchesMain = Boolean(
      expected &&
        (given === expected ||
          (expected.length >= 3 && given.includes(expected)) ||
          (given.length >= 4 && expected.includes(given)))
    );
    const keywords = (q.acceptedKeywords || [])
      .map((k) => normalizeTextForMatch(k))
      .filter((k) => k.length >= 3);
    const matchesKeyword = keywords.some(
      (kw) =>
        given === kw ||
        given.includes(kw) ||
        (given.length >= 4 && kw.includes(given))
    );
    return matchesMain || matchesKeyword;
  }
  if (q.type === "FLASHCARD") {
    return ans === "KNOWN";
  }
  if (q.type === "FILL_BLANK") {
    const given = typeof ans === "string" ? normalizeTextForMatch(ans) : "";
    const expected = q.correctAnswer
      ? normalizeTextForMatch(q.correctAnswer)
      : "";
    return Boolean(expected && given === expected);
  }
  if (q.type === "IMAGE_POINT") {
    if (
      ans &&
      typeof ans === "object" &&
      !Array.isArray(ans) &&
      "xPercent" in ans
    ) {
      if (ans.matchedTarget) return true;
      if (ans.selectedZoneId && q.correctZoneId) {
        return ans.selectedZoneId === q.correctZoneId;
      }
    }
  }
  return false;
}
