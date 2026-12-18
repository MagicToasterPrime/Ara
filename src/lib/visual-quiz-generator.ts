import crypto from "node:crypto";
import {
  readExtractedImageBuffer,
  type ExtractedCourseImage,
} from "@/lib/course-images";
import {
  callOllamaVisionJson,
  checkOllamaHealth,
  describeImageWithOllama,
  resolveOllamaVisionModel,
} from "@/lib/ollama";
import { normalizeTextForMatch } from "@/lib/question-grading";
import {
  extractCourseFacts,
  hasGenericPlaceholderLeak,
  isAdministrativeOrTocText,
  isLowQualityExcerptQuestion,
  isValidQrocQuestion,
  parseOllamaJsonWithRecovery,
  reconcileMcqCorrectIndices,
  shuffleOptionsWithIndices,
  type RevisionQuestion,
} from "@/lib/revisions";
import {
  detectSchemaOcclusions,
  detectSpoilerMasksForAnswer,
  extractOcrBoxesFromImageBuffer,
  groupAndFilterSchemaLabels,
} from "@/lib/schema-occlusion";

export interface VisualCourseChunk {
  id: string;
  content: string;
  pageNumber: number;
  documentId: string;
  documentTitle: string;
  fileName: string;
  chapterTitle: string;
  ueId: string;
  ueCode: string;
  ueTitle: string;
}

export interface VisualFlashcardOutput {
  id: string;
  front: string;
  back: string;
  tag: string;
  documentId: string;
  fileName: string;
  pageNumber: number;
  ueId: string;
  imageUrl: string;
  spoilerMasks?: Array<{
    xPercent: number;
    yPercent: number;
    wPercent: number;
    hPercent: number;
  }>;
}

export const VISUAL_PRIORITY_PROMPT_RE =
  /\b(image|images|photo|photos|visuel|sch[eé]ma|sch[eé]mas|l[eé]gend|cacher|masquer|race|races|reconna[îi]tre|anatomie|histologi|figure|planche)\b/i;

const OCCLUSION_INTENT_RE =
  /\b(sch[eé]ma|l[eé]gend|cacher|masquer|occlusion|anatomie|coupe|diagramme)\b/i;

const ADMIN_ENTITY_RE =
  /^(?:plan|sommaire|introduction|conclusion|objectifs?|bibliographie|merci|questions?|annexe|table\s+des\s+mati[eè]res|diapo\s*\d+|page\s*\d+)$/i;

const INSTITUTIONAL_LOGO_TEXT_RE =
  /\b(?:inrae?|cnrs|inserm|cirad|anses|vetagro|oniris|enva|envt|envl|r[eé]publique\s+fran[cç]aise|minist[eè]re|creativecommons|copyright|tous\s+droits\s+r[eé]serv[eé]s)\b/i;

function isLikelyInstitutionalLogoOnly(text: string): boolean {
  const clean = text.trim();
  if (!clean) return false;
  if (!INSTITUTIONAL_LOGO_TEXT_RE.test(clean)) return false;
  const withoutBrand = clean
    .replace(
      /\b(?:inrae?|cnrs|inserm|cirad|anses|vetagro|oniris|enva|envt|envl|r[eé]publique|fran[cç]aise|minist[eè]re|agricole|science|alimentation|environnement|universit[eé]|umr|campus|lyon|toulouse|nantes|alfort|copyright|https?:\/\/\S+)\b/gi,
      ""
    )
    .replace(/[^a-zA-ZÀ-ÿ]/g, "");
  return withoutBrand.length < 18;
}

const VISUAL_QUIZ_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    subjectName: {
      type: "string",
      description:
        "Nom exact de l'élément photographié ou représenté (ex: Charolaise, Veine porte, Néphron)",
    },
    questions: {
      type: "array",
      items: {
        type: "object",
        properties: {
          type: { type: "string", enum: ["QCU", "QCM", "QROC"] },
          prompt: { type: "string" },
          options: { type: "array", items: { type: "string" } },
          correctIndices: { type: "array", items: { type: "integer" } },
          correctAnswer: { type: "string" },
          acceptedKeywords: { type: "array", items: { type: "string" } },
          explanation: { type: "string" },
        },
        required: [
          "type",
          "prompt",
          "options",
          "correctIndices",
          "correctAnswer",
          "acceptedKeywords",
          "explanation",
        ],
      },
    },
  },
  required: ["subjectName", "questions"],
};

function cleanEntityCandidate(raw: string): string {
  return raw
    .replace(/^#{1,4}\s*/, "")
    .replace(/^(?:fig(?:ure)?\.?|sch[eé]ma|race|esp[eè]ce)\s*[:\-–.]?\s*/i, "")
    .replace(/\s*\([^)]{0,24}\)\s*$/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function buildCourseEntityPool(
  chunks: VisualCourseChunk[],
  images: ExtractedCourseImage[]
): string[] {
  const seenNorm = new Set<string>();
  const entities: string[] = [];

  const pushEntity = (raw: string) => {
    const clean = cleanEntityCandidate(raw);
    if (clean.length < 3 || clean.length > 48) return;
    if (clean.split(/\s+/).length > 6) return;
    if (ADMIN_ENTITY_RE.test(clean)) return;
    if (hasGenericPlaceholderLeak(clean)) return;
    const norm = normalizeTextForMatch(clean);
    if (!norm || norm.length < 3 || seenNorm.has(norm)) return;
    seenNorm.add(norm);
    entities.push(clean);
  };

  for (const img of images) {
    if (img.slideTitle) pushEntity(img.slideTitle);
  }

  for (const chunk of chunks) {
    const headingMatches = chunk.content.match(/^#{1,3}\s+([^\n]{3,55})$/gm);
    if (headingMatches) {
      for (const h of headingMatches) pushEntity(h);
    }
  }

  const { definitions } = extractCourseFacts(chunks.slice(0, 60));
  for (const def of definitions) {
    pushEntity(def.term);
  }

  return entities.slice(0, 80);
}

function selectTargetImages(
  images: ExtractedCourseImage[],
  prompt: string | undefined,
  maxCount: number
): ExtractedCourseImage[] {
  if (images.length <= maxCount) return [...images];

  const promptWords = (prompt || "")
    .toLowerCase()
    .split(/\s+/)
    .map((w) => w.replace(/[^a-z0-9à-ÿ]/g, ""))
    .filter((w) => w.length >= 4);

  const scored = images.map((img, idx) => {
    let score = img.width * img.height > 120_000 ? 3 : 1;
    if (img.kindHint === "SCHEMA") score += 2;
    if (img.slideTitle && !ADMIN_ENTITY_RE.test(img.slideTitle)) score += 3;
    const hay = `${img.slideTitle} ${img.caption} ${img.contextText}`.toLowerCase();
    for (const pw of promptWords) {
      if (hay.includes(pw)) score += 6;
    }
    return { img, idx, score };
  });

  // Sort by relevance when user gave a specific focus, else spread evenly across the course
  if (promptWords.length > 0) {
    scored.sort((a, b) => b.score - a.score || a.idx - b.idx);
    return scored
      .slice(0, maxCount)
      .sort((a, b) => a.idx - b.idx)
      .map((s) => s.img);
  }

  return Array.from(
    { length: maxCount },
    (_, i) =>
      images[Math.floor((i * (images.length - 1)) / Math.max(1, maxCount - 1))]
  );
}

export async function generateVisualQuestionsFromCourseImages(params: {
  images: ExtractedCourseImage[];
  chunks: VisualCourseChunk[];
  prompt?: string;
  visualPriority: boolean;
  targetVisualQuestions: number;
  shouldStop?: () => boolean;
  onProgress?: (percent: number, label: string) => void;
}): Promise<{
  questions: RevisionQuestion[];
  usedAi: boolean;
}> {
  const {
    images,
    chunks,
    prompt,
    visualPriority,
    targetVisualQuestions,
    shouldStop,
    onProgress,
  } = params;

  if (images.length === 0 || targetVisualQuestions <= 0) {
    return { questions: [], usedAi: false };
  }

  const entityPool = buildCourseEntityPool(chunks, images);
  const maxImagesToInspect = visualPriority
    ? Math.min(14, images.length)
    : Math.min(5, images.length);
  const selectedImages = selectTargetImages(images, prompt, maxImagesToInspect);

  const health = await checkOllamaHealth({ useCache: true });
  const visionModel = resolveOllamaVisionModel(health);

  const questions: RevisionQuestion[] = [];
  const seenPrompts = new Set<string>();
  let usedAi = false;

  for (let i = 0; i < selectedImages.length; i += 1) {
    if (shouldStop?.() || questions.length >= targetVisualQuestions) break;
    const img = selectedImages[i];
    onProgress?.(
      Math.round(((i + 1) / Math.max(1, selectedImages.length)) * 35),
      `Analyse visuelle (${i + 1}/${selectedImages.length}) · ${img.slideTitle || img.fileName}`
    );

    const diskImg = await readExtractedImageBuffer(
      img.documentId,
      img.imageFileName
    );
    if (!diskImg) continue;
    const imageBuffer = diskImg.buffer;
    const imageBase64 = `data:${diskImg.mimeType};base64,${imageBuffer.toString(
      "base64"
    )}`;

    // 1. Check whether this image should generate an interactive Schema Auto-Occlusion question
    let wantsOcclusion =
      img.kindHint === "SCHEMA" ||
      OCCLUSION_INTENT_RE.test(prompt || "") ||
      Boolean(img.overlayBoxes && img.overlayBoxes.length >= 2);

    if (!wantsOcclusion && (visualPriority || img.width >= 350)) {
      const quickOcr = await extractOcrBoxesFromImageBuffer(imageBuffer);
      const quickMasks = groupAndFilterSchemaLabels(quickOcr.boxes, {
        maxMasks: 10,
      });
      if (quickMasks.length >= 4) {
        wantsOcclusion = true;
      }
    }

    let createdOcclusion = false;
    if (wantsOcclusion) {
      const occlusionRes = await detectSchemaOcclusions({
        imageBuffer,
        imageBase64,
        mimeType: diskImg.mimeType,
        pdfTextBoxes: img.overlayBoxes,
        contextText: img.contextText,
        slideTitle: img.slideTitle,
        useAiRefinement: Boolean(visionModel),
        maxMasks: 10,
        shouldStop,
      });

      if (occlusionRes.masks.length >= 2) {
        if (occlusionRes.usedVisionAi) usedAi = true;
        const cleanPrompt = occlusionRes.suggestedPrompt.trim();
        const key = `${img.imageUrl}:${cleanPrompt.toLowerCase().slice(0, 40)}`;
        if (!seenPrompts.has(key)) {
          seenPrompts.add(key);
          questions.push({
            id: `vq-occ-${crypto.randomUUID().slice(0, 6)}`,
            type: "IMAGE_OCCLUSION",
            ueId: img.ueId,
            ueCode: img.ueCode,
            ueTitle: img.ueTitle,
            chapterTitle: img.chapterTitle,
            documentId: img.documentId,
            documentTitle: img.documentTitle,
            fileName: img.fileName,
            pageNumber: img.pageNumber,
            prompt: cleanPrompt,
            explanation: occlusionRes.explanation,
            generatedByAi: true,
            imageUrl: img.imageUrl,
            imageCaption: img.caption || img.slideTitle || undefined,
            masks: occlusionRes.masks,
            showWordBank: true,
          });
          createdOcclusion = true;
        }
      }
    }

    if (questions.length >= targetVisualQuestions) break;

    // 2. Visual Identification & Course Characteristics Question (e.g., Cow breeds, Histology, Lesions)
    let addedVisualQuestion = false;
    if (visionModel && !shouldStop?.()) {
      const distractors = entityPool
        .filter(
          (e) =>
            normalizeTextForMatch(e) !==
            normalizeTextForMatch(img.slideTitle || "")
        )
        .slice(0, 16);

      const aiRes = await callOllamaVisionJson<{
        subjectName?: string;
        questions?: Array<{
          type?: "QCU" | "QCM" | "QROC";
          prompt?: string;
          options?: string[];
          correctIndices?: number[];
          correctAnswer?: string;
          acceptedKeywords?: string[];
          explanation?: string;
        }>;
      }>({
        imageBase64,
        system:
          "Tu es un professeur vétérinaire exigeant qui crée des questions de partiel appuyées directement sur des photographies ou planches de cours.",
        prompt: `Analyse cette image issue du cours « ${img.documentTitle} » (Page/Diapo ${img.pageNumber}).
Titre associé : « ${img.slideTitle || "Non précisé"} »
Légende : « ${img.caption || "Aucune"} »
Texte du cours autour de cette image :
${img.contextText.slice(0, 1400) || "Aucun texte supplémentaire"}

Autres notions/races du même cours utilisables comme distracteurs plausibles :
${distractors.join(", ") || "Autres éléments du cours"}
${prompt?.trim() ? `\nDemande spécifique de l'étudiant : ${prompt.trim()}\n` : ""}

Génère ${createdOcclusion ? "1" : "2"} question(s) en français directement liée(s) à cette image :
- Question 1 ("QCU") : fais identifier l'élément exact visible sur l'image (race, espèce, lésion, organe, structure ou plante) SANS jamais écrire son nom dans "prompt". Propose 4 choix plausibles et homogènes issus du cours.
- Question 2 (uniquement si le texte du cours fournit des critères, caractéristiques zootechniques, cliniques ou anatomiques précis, sinon omets-la) : pose une question ("QCU", "QCM" ou "QROC") sur une propriété clé de l'élément photographié (ex: robe, aptitude laitière/viande, production, organe, mécanisme) sans révéler son nom dans l'énoncé.
- Rédige une "explanation" scientifique précise sourcée du cours.`,
        format: VISUAL_QUIZ_SCHEMA,
        numPredict: 1300,
        shouldStop,
        parseFn: (raw) => parseOllamaJsonWithRecovery(raw, ["questions"]),
      });

      if (aiRes && Array.isArray(aiRes.questions)) {
        const spoilerTerms = [
          aiRes.subjectName || "",
          img.slideTitle || "",
        ].filter((t) => t.trim().length >= 3);

        for (const q of aiRes.questions) {
          if (questions.length >= targetVisualQuestions) break;
          if (!q.prompt) continue;
          const cleanPrompt = q.prompt.trim();
          const pKey = `${img.imageUrl}:${cleanPrompt.toLowerCase().slice(0, 80)}`;
          if (seenPrompts.has(pKey)) continue;
          if (hasGenericPlaceholderLeak(q.explanation)) continue;

          if (
            (q.type === "QCU" || q.type === "QCM") &&
            Array.isArray(q.options) &&
            q.options.length === 4 &&
            Array.isArray(q.correctIndices)
          ) {
            const cleanOpts = q.options.map((o) =>
              String(o).replace(/^[A-D]\s*[.)\]:-]\s+/i, "").trim()
            );
            const reconciled = reconcileMcqCorrectIndices(
              cleanOpts,
              q.correctIndices,
              q.explanation,
              q.type,
              cleanPrompt
            );
            const requiredMin = q.type === "QCM" ? 2 : 1;
            if (
              reconciled.length < requiredMin ||
              isLowQualityExcerptQuestion(cleanPrompt, cleanOpts, undefined, true)
            ) {
              continue;
            }
            const targetIdx = q.type === "QCU" ? [reconciled[0]] : reconciled;
            const shuffled = shuffleOptionsWithIndices(cleanOpts, targetIdx);
            const correctTexts = shuffled.correctIndices.map(
              (ci) => shuffled.options[ci]
            );
            const spoilerMasks = await detectSpoilerMasksForAnswer(imageBuffer, [
              ...spoilerTerms,
              ...correctTexts,
            ]);

            seenPrompts.add(pKey);
            usedAi = true;
            addedVisualQuestion = true;
            questions.push({
              id: `vq-${crypto.randomUUID().slice(0, 6)}`,
              type: q.type,
              ueId: img.ueId,
              ueCode: img.ueCode,
              ueTitle: img.ueTitle,
              chapterTitle: img.chapterTitle,
              documentId: img.documentId,
              documentTitle: img.documentTitle,
              fileName: img.fileName,
              pageNumber: img.pageNumber,
              prompt: cleanPrompt,
              options: shuffled.options,
              correctIndices: shuffled.correctIndices,
              explanation:
                q.explanation?.trim() ||
                `${aiRes.subjectName || img.slideTitle} (${img.fileName}, p.${img.pageNumber}).`,
              generatedByAi: true,
              imageUrl: img.imageUrl,
              imageCaption: img.caption || undefined,
              spoilerMasks: spoilerMasks.length > 0 ? spoilerMasks : undefined,
            });
          } else if (
            q.type === "QROC" &&
            typeof q.correctAnswer === "string" &&
            isValidQrocQuestion(cleanPrompt, q.correctAnswer) &&
            !isLowQualityExcerptQuestion(
              cleanPrompt,
              undefined,
              q.correctAnswer,
              true
            )
          ) {
            const ans = q.correctAnswer.trim();
            const spoilerMasks = await detectSpoilerMasksForAnswer(imageBuffer, [
              ...spoilerTerms,
              ans,
            ]);
            seenPrompts.add(pKey);
            usedAi = true;
            addedVisualQuestion = true;
            questions.push({
              id: `vq-${crypto.randomUUID().slice(0, 6)}`,
              type: "QROC",
              ueId: img.ueId,
              ueCode: img.ueCode,
              ueTitle: img.ueTitle,
              chapterTitle: img.chapterTitle,
              documentId: img.documentId,
              documentTitle: img.documentTitle,
              fileName: img.fileName,
              pageNumber: img.pageNumber,
              prompt: cleanPrompt,
              correctAnswer: ans,
              acceptedKeywords: Array.from(
                new Set([
                  ans,
                  ...(Array.isArray(q.acceptedKeywords)
                    ? q.acceptedKeywords.map((k) => String(k).trim()).filter(Boolean)
                    : []),
                ])
              ),
              explanation:
                q.explanation?.trim() ||
                `Réponse : ${ans} (${img.fileName}, p.${img.pageNumber}).`,
              generatedByAi: true,
              imageUrl: img.imageUrl,
              imageCaption: img.caption || undefined,
              spoilerMasks: spoilerMasks.length > 0 ? spoilerMasks : undefined,
            });
          }
        }
      }
    }

    // 3. Deterministic visual fallback when Ollama Vision is offline or didn't emit a photo QCU
    if (!createdOcclusion && !addedVisualQuestion) {
      const entity = cleanEntityCandidate(img.slideTitle || "");
      const normEntity = normalizeTextForMatch(entity);
      const siblingDistractors = entityPool.filter((e) => {
        const ne = normalizeTextForMatch(e);
        return ne !== normEntity && ne.length >= 3;
      });

      if (
        entity.length >= 3 &&
        entity.length <= 44 &&
        !ADMIN_ENTITY_RE.test(entity) &&
        siblingDistractors.length >= 3
      ) {
        const fallbackPrompt = `Quel élément étudié dans « ${img.chapterTitle || img.documentTitle} » est présenté sur cette image (diapo/p.${img.pageNumber}) ?`;
        const pKey = `${img.imageUrl}:${fallbackPrompt.toLowerCase()}`;
        if (!seenPrompts.has(pKey)) {
          const shuffledDistractors = [...siblingDistractors];
          for (let si = shuffledDistractors.length - 1; si > 0; si -= 1) {
            const sj = Math.floor(Math.random() * (si + 1));
            [shuffledDistractors[si], shuffledDistractors[sj]] = [
              shuffledDistractors[sj],
              shuffledDistractors[si],
            ];
          }
          const pickedDistractors = shuffledDistractors.slice(0, 3);
          const shuffled = shuffleOptionsWithIndices(
            [entity, ...pickedDistractors],
            [0]
          );
          const spoilerMasks = await detectSpoilerMasksForAnswer(imageBuffer, [
            entity,
          ]);
          seenPrompts.add(pKey);
          questions.push({
            id: `vq-fb-${crypto.randomUUID().slice(0, 6)}`,
            type: "QCU",
            ueId: img.ueId,
            ueCode: img.ueCode,
            ueTitle: img.ueTitle,
            chapterTitle: img.chapterTitle,
            documentId: img.documentId,
            documentTitle: img.documentTitle,
            fileName: img.fileName,
            pageNumber: img.pageNumber,
            prompt: fallbackPrompt,
            options: shuffled.options,
            correctIndices: shuffled.correctIndices,
            explanation: `${entity} — ${img.contextText.slice(0, 220) || `${img.fileName} (p.${img.pageNumber})`}`,
            generatedByAi: false,
            imageUrl: img.imageUrl,
            imageCaption: img.caption || undefined,
            spoilerMasks: spoilerMasks.length > 0 ? spoilerMasks : undefined,
          });
        }
      }
    }
  }

  return { questions, usedAi };
}

export async function generateVisualFlashcardsFromCourseImages(params: {
  images: ExtractedCourseImage[];
  prompt?: string;
  shouldStop?: () => boolean;
}): Promise<{ cards: VisualFlashcardOutput[]; usedAi: boolean }> {
  const { images, prompt, shouldStop } = params;
  if (images.length === 0) return { cards: [], usedAi: false };

  const selected = selectTargetImages(images, prompt, Math.min(8, images.length));
  const health = await checkOllamaHealth({ useCache: true });
  const visionModel = resolveOllamaVisionModel(health);

  const cards: VisualFlashcardOutput[] = [];
  const seenFronts = new Set<string>();
  let usedAi = false;

  for (let i = 0; i < selected.length; i += 1) {
    if (shouldStop?.()) break;
    const img = selected[i];
    const diskImg = await readExtractedImageBuffer(
      img.documentId,
      img.imageFileName
    );
    if (!diskImg) continue;

    const imageBase64 = `data:${diskImg.mimeType};base64,${diskImg.buffer.toString(
      "base64"
    )}`;

    let front = "";
    let back = "";
    let tag = img.ueCode || "VISUEL";
    let subjectToHide = img.slideTitle || "";

    if (visionModel) {
      const aiCard = await callOllamaVisionJson<{
        subjectName?: string;
        front?: string;
        back?: string;
        tag?: string;
      }>({
        imageBase64,
        system:
          "Tu es un créateur de flashcards vétérinaires basées sur des photographies et planches anatomiques.",
        prompt: `Crée 1 flashcard d'identification visuelle à partir de cette image (${img.fileName}, p.${img.pageNumber}).
Titre associé : « ${img.slideTitle || "Non précisé"} »
Contexte : ${img.contextText.slice(0, 900) || "Aucun"}
Retourne un JSON :
- "subjectName": nom exact représenté (race, organe, structure, lésion)
- "front": question courte (10-18 mots) demandant d'identifier l'élément et ses critères clés sur cette image [Fig. ${i + 1} · P.${img.pageNumber}] sans révéler son nom.
- "back": réponse complète (nom en **gras** + 2 critères distinctifs tirés du cours).
- "tag": catégorie courte en majuscules.`,
        format: {
          type: "object",
          properties: {
            subjectName: { type: "string" },
            front: { type: "string" },
            back: { type: "string" },
            tag: { type: "string" },
          },
          required: ["subjectName", "front", "back", "tag"],
        },
        numPredict: 450,
        shouldStop,
        parseFn: (raw) => parseOllamaJsonWithRecovery(raw, []),
      });

      if (aiCard?.front?.trim() && aiCard?.back?.trim()) {
        front = aiCard.front.trim();
        back = aiCard.back.trim();
        if (aiCard.tag?.trim()) tag = aiCard.tag.trim();
        if (aiCard.subjectName?.trim()) subjectToHide = aiCard.subjectName.trim();
        usedAi = true;
      }
    }

    if (!front && img.slideTitle && !ADMIN_ENTITY_RE.test(img.slideTitle)) {
      front = `Visuel P.${img.pageNumber} (${i + 1}/${selected.length}) — Identifiez cet élément du cours et ses critères clés`;
      back = `**${cleanEntityCandidate(img.slideTitle)}** — ${img.contextText.slice(0, 220) || `${img.fileName} (p.${img.pageNumber})`}`;
    }

    if (!front || !back) continue;
    const frontKey = front.toLowerCase().slice(0, 90);
    if (seenFronts.has(frontKey)) {
      front = `${front} (${img.imageFileName.replace(/\.[^.]+$/, "")})`;
    }
    seenFronts.add(front.toLowerCase().slice(0, 90));

    const spoilerMasks = await detectSpoilerMasksForAnswer(diskImg.buffer, [
      subjectToHide,
      img.slideTitle || "",
    ]);

    cards.push({
      id: `vfc-${cards.length + 1}-${crypto.randomUUID().slice(0, 4)}`,
      front,
      back,
      tag,
      documentId: img.documentId,
      fileName: img.fileName,
      pageNumber: img.pageNumber,
      ueId: img.ueId,
      imageUrl: img.imageUrl,
      spoilerMasks: spoilerMasks.length > 0 ? spoilerMasks : undefined,
    });
  }

  return { cards, usedAi };
}

export async function synthesizeImageFallbackChunks(
  images: ExtractedCourseImage[],
  shouldStop?: () => boolean
): Promise<VisualCourseChunk[]> {
  const chunks: VisualCourseChunk[] = [];
  for (const img of images.slice(0, 10)) {
    if (shouldStop?.()) break;
    const diskImg = await readExtractedImageBuffer(
      img.documentId,
      img.imageFileName
    );
    if (!diskImg) continue;

    const ocr = await extractOcrBoxesFromImageBuffer(diskImg.buffer);
    const ocrText = ocr.boxes.map((b) => b.text).join(" ").trim();
    if (isLikelyInstitutionalLogoOnly(ocrText)) continue;
    const base64 = `data:${diskImg.mimeType};base64,${diskImg.buffer.toString("base64")}`;
    const visionDesc = await describeImageWithOllama(
      base64,
      img.slideTitle || img.documentTitle
    );

    const combined = [
      img.slideTitle ? `### ${img.slideTitle}` : "",
      img.caption,
      visionDesc || "",
      ocrText ? `Textes détectés sur l'image : ${ocrText}` : "",
      img.contextText,
    ]
      .filter(Boolean)
      .join("\n");

    if (!combined.trim() || isAdministrativeOrTocText(combined, img.pageNumber)) {
      if (combined.trim().length < 20) continue;
    }

    chunks.push({
      id: `imgchunk-${img.id}`,
      content: combined,
      pageNumber: img.pageNumber,
      documentId: img.documentId,
      documentTitle: img.documentTitle,
      fileName: img.fileName,
      chapterTitle: img.chapterTitle,
      ueId: img.ueId,
      ueCode: img.ueCode,
      ueTitle: img.ueTitle,
    });
  }
  return chunks;
}
