import { isLegendMatch, normalizeLegendForMatch } from "@/lib/question-grading";

export type CustomQuestionType =
  | "IMAGE_OCCLUSION"
  | "QCU"
  | "QCM"
  | "FILL_BLANK";

export interface SpoilerMaskRect {
  xPercent: number;
  yPercent: number;
  wPercent: number;
  hPercent: number;
}

export interface OcclusionMask {
  id: string;
  index: number;
  xPercent: number;
  yPercent: number;
  wPercent: number;
  hPercent: number;
  label: string;
  hint?: string;
  explanation?: string;
}

export interface CustomQuizQuestion {
  id: string;
  type: CustomQuestionType;
  prompt: string;
  explanation?: string;
  // IMAGE_OCCLUSION & visual questions
  imageDataUrl?: string;
  imageUrl?: string;
  spoilerMasks?: SpoilerMaskRect[];
  sourceDocId?: string;
  sourcePageNumber?: number;
  masks?: OcclusionMask[];
  showWordBank?: boolean;
  // QCU / QCM
  options?: string[];
  correctIndices?: number[];
  // FILL_BLANK
  sentenceWithBlank?: string;
  correctAnswer?: string;
}

export function normalizeQuizText(input: string): string {
  return normalizeLegendForMatch(input);
}

export function isCustomLegendCorrect(given: string, expected: string): boolean {
  return isLegendMatch(given, expected);
}
