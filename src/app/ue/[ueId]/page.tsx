"use client";

import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useParams, useRouter, useSearchParams } from "next/navigation";
import { useSession } from "next-auth/react";
import {
  ArrowLeft,
  ArrowUp,
  ArrowUpRight,
  BookOpen,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Columns2,
  CornerDownRight,
  File as FileIcon,
  FileCode2,
  FileText,
  Film,
  Folder,
  FolderOpen,
  FolderPlus,
  FolderTree,
  Globe,
  Image as ImageIcon,
  ImagePlus,
  Layers,
  ListChecks,
  Lock,
  MessageSquare,
  Music,
  PanelLeftClose,
  PanelLeftOpen,
  Pencil,
  PenTool,
  Pin,
  PinOff,
  Plus,
  Presentation,
  Search,
  Sparkles,
  Table2,
  Timer,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { AppShell } from "@/components/AppShell";
import { BulkResourceUploader } from "@/components/BulkResourceUploader";
import { useSpix } from "@/components/SpixContext";
import { UniversalDocumentViewer } from "@/components/UniversalDocumentViewer";
import { UEDiscussionPanel } from "@/components/UEDiscussionPanel";
import {
  NotebookStudioPanel,
  type StudioArtifactRow,
} from "@/components/NotebookStudioPanel";
import { StudioArtifactViewer } from "@/components/StudioArtifactViewer";
import { CommunityQuizSection } from "@/components/CommunityQuizSection";
import { MockExamPanel } from "@/components/MockExamPanel";
import { formatExamBadge, type ClassLevel } from "@/lib/class-levels";
import {
  formatPageOrUnitLabel,
  getFileBadgeLabel,
  getFileKind,
  isTextExtractableFile,
  type FileKind,
} from "@/lib/file-types";
import type {
  StudioArtifactContent,
  StudioArtifactKind,
} from "@/lib/studio";

interface DocItem {
  id: string;
  chapterId: string;
  authorId: string;
  author: {
    id: string;
    name: string;
    email: string;
    globalRole: string;
  };
  title: string;
  fileName: string;
  mimeType: string;
  fileSize: number;
  category: "OFFICIAL_COURSE" | "STUDENT_NOTE";
  isPinned: boolean;
  isIndexed: boolean;
  processingStatus?: "PENDING" | "READY" | "MEDIA" | "ERROR";
  processingError?: string | null;
  pageCount: number;
  createdAt: string;
  upvoteCount: number;
  hasUpvoted: boolean;
}

interface ChapterItem {
  id: string;
  ueId: string;
  title: string;
  theme?: string;
  parentId?: string | null;
  order: number;
  documents: DocItem[];
}

interface ChapterTreeNode {
  chapter: ChapterItem;
  children: ChapterTreeNode[];
  depth: number;
  totalDocsCount: number;
}

interface ThemeGroup {
  key: string;
  label: string;
  isDefaultGeneral: boolean;
  nodes: ChapterTreeNode[];
  totalDocsCount: number;
  chapterCount: number;
}

const GENERAL_THEME_KEY = "__GENERAL__";

interface UEWhiteboardItem {
  id: string;
  title: string;
  creatorId: string;
  isPublic: boolean;
  isIntegrated: boolean;
  updatedAt: string;
  creator: { id: string; name: string };
}

interface UEDetail {
  id: string;
  code: string;
  title: string;
  description: string;
  semester: string;
  classLevel?: ClassLevel;
  examType?: string;
  examDate?: string | null;
  coeff?: number;
  accentColor: string;
  roles: Array<{
    id: string;
    user: { id: string; name: string; email: string };
  }>;
  chapters: ChapterItem[];
  channels: Array<{ id: string; name: string; type: string }>;
  whiteboards: UEWhiteboardItem[];
}

type UETab = "courses" | "discussion" | "whiteboards" | "studio" | "exam";

type ReaderViewMode = "DOC" | "SPLIT" | StudioArtifactKind;

const AI_KIND_ORDER: Array<{
  kind: StudioArtifactKind;
  shortLabel: string;
}> = [
  { kind: "SUMMARY", shortLabel: "Fiche" },
  { kind: "QUIZ", shortLabel: "Quiz" },
  { kind: "FLASHCARDS", shortLabel: "Flashcards" },
  { kind: "SVG_DIAGRAM", shortLabel: "Schéma" },
];

function parseArtifactContentSafe(
  art: StudioArtifactRow | undefined
): StudioArtifactContent | null {
  if (!art) return null;
  try {
    return JSON.parse(art.contentJson) as StudioArtifactContent;
  } catch {
    return null;
  }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} o`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} Ko`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} Mo`;
}

function UEWorkspaceContent() {
  const params = useParams<{ ueId: string }>();
  const searchParams = useSearchParams();
  const router = useRouter();
  const { data: session } = useSession();
  const { setPageContext, registerDocNavigator } = useSpix();

  const ueId = params.ueId;
  const initialDocParam = searchParams.get("doc");
  const initialPageParam = Number.parseInt(searchParams.get("page") || "1", 10);
  const tabParam = searchParams.get("tab");

  const [ue, setUe] = useState<UEDetail | null>(null);
  const [canManage, setCanManage] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [activeTab, setActiveTab] = useState<UETab>(
    tabParam === "discussion"
      ? "discussion"
      : tabParam === "whiteboards"
      ? "whiteboards"
      : tabParam === "studio"
      ? "studio"
      : tabParam === "exam"
      ? "exam"
      : "courses"
  );

  const [selectedChapterId, setSelectedChapterId] = useState<string>("ALL");
  const [validatedOnly, setValidatedOnly] = useState(false);
  const [fileQuery, setFileQuery] = useState("");
  const [typeFilter, setTypeFilter] = useState<FileKind | "ALL">("ALL");
  const [collapsedCenterNodes, setCollapsedCenterNodes] = useState<
    Record<string, boolean>
  >({});
  const [courseViewMode, setCourseViewMode] = useState<"tree" | "category">(
    "tree"
  );
  const [expandedThemes, setExpandedThemes] = useState<Record<string, boolean>>(
    {}
  );
  const [expandedChapters, setExpandedChapters] = useState<
    Record<string, boolean>
  >({});

  const [activeDoc, setActiveDoc] = useState<DocItem | null>(null);
  const [activePage, setActivePage] = useState<number>(1);
  const [activeTotalPages, setActiveTotalPages] = useState<number>(1);
  const [sidebarOpen, setSidebarOpen] = useState<boolean>(true);
  const [readerViewMode, setReaderViewMode] = useState<ReaderViewMode>("DOC");
  const [splitArtifactKind, setSplitArtifactKind] =
    useState<StudioArtifactKind>("SUMMARY");
  const readerTopRef = useRef<HTMLDivElement | null>(null);

  const [ueArtifacts, setUeArtifacts] = useState<StudioArtifactRow[]>([]);
  const [canEditPublicArtifacts, setCanEditPublicArtifacts] = useState(false);
  const [studioArtifactId, setStudioArtifactId] = useState<string | null>(null);

  const [capturedQuizSeed, setCapturedQuizSeed] = useState<{
    id: string;
    imageDataUrl: string;
    title: string;
  } | null>(null);

  // Chapter form & inline edit
  const [newChapterTheme, setNewChapterTheme] = useState("");
  const [newChapterParentId, setNewChapterParentId] = useState("");
  const [newChapterTitle, setNewChapterTitle] = useState("");
  const [creatingChapter, setCreatingChapter] = useState(false);
  const [editingChapterId, setEditingChapterId] = useState<string | null>(null);
  const [editChapterTitle, setEditChapterTitle] = useState("");
  const [editChapterTheme, setEditChapterTheme] = useState("");
  const [editChapterParentId, setEditChapterParentId] = useState("");
  const [savingChapterEdit, setSavingChapterEdit] = useState(false);

  // Upload form
  const [uploadOpen, setUploadOpen] = useState(false);
  const [uploadChapterId, setUploadChapterId] = useState("");
  const [uploadCategory, setUploadCategory] = useState<
    "OFFICIAL_COURSE" | "STUDENT_NOTE"
  >("STUDENT_NOTE");
  const [lastUploadedDoc, setLastUploadedDoc] = useState<{
    docTitle: string;
    docId: string;
    scheduledNightly: boolean;
    uploadedCount?: number;
  } | null>(null);
  const [studioFocusDocId, setStudioFocusDocId] = useState<string | null>(null);

  // Create UE Whiteboard form
  const [wbTitle, setWbTitle] = useState("");
  const [wbPublic, setWbPublic] = useState(false);
  const [creatingWb, setCreatingWb] = useState(false);

  useEffect(() => {
    if (
      tabParam === "discussion" ||
      tabParam === "whiteboards" ||
      tabParam === "studio" ||
      tabParam === "exam" ||
      tabParam === "courses"
    ) {
      setActiveTab(tabParam);
    }
  }, [tabParam]);

  const fetchUE = useCallback(async () => {
    try {
      const res = await fetch(`/api/ues/${ueId}`, { cache: "no-store" });
      if (!res.ok) {
        setError("Impossible de charger cette UE.");
        return;
      }
      const data = (await res.json()) as { ue: UEDetail; canManage: boolean };
      setUe(data.ue);
      setCanManage(data.canManage);
      setUploadChapterId((prev) => prev || data.ue.chapters[0]?.id || "");
    } catch {
      setError("Erreur réseau lors du chargement de l'UE.");
    } finally {
      setLoading(false);
    }
  }, [ueId]);

  const fetchUeArtifacts = useCallback(async () => {
    try {
      const res = await fetch(
        `/api/studio?ueId=${encodeURIComponent(ueId)}`,
        { cache: "no-store" }
      );
      if (!res.ok) return;
      const data = (await res.json()) as {
        artifacts?: StudioArtifactRow[];
        canEditPublic?: boolean;
      };
      setUeArtifacts(data.artifacts || []);
      if (typeof data.canEditPublic === "boolean") {
        setCanEditPublicArtifacts(data.canEditPublic);
      }
    } catch {
      // Non-critical background metadata fetch
    }
  }, [ueId]);

  useEffect(() => {
    void fetchUE();
    void fetchUeArtifacts();
  }, [fetchUE, fetchUeArtifacts]);

  const openDocument = useCallback(
    (
      doc: DocItem,
      opts?: { page?: number; mode?: ReaderViewMode }
    ) => {
      setActiveTab("courses");
      setActiveDoc(doc);
      setActivePage(opts?.page && opts.page > 0 ? opts.page : 1);
      setActiveTotalPages(doc.pageCount);
      const nextMode = opts?.mode || "DOC";
      setReaderViewMode(nextMode);
      if (
        nextMode === "SUMMARY" ||
        nextMode === "QUIZ" ||
        nextMode === "FLASHCARDS" ||
        nextMode === "SVG_DIAGRAM"
      ) {
        setSplitArtifactKind(nextMode);
      }
      if (typeof window !== "undefined") {
        window.requestAnimationFrame(() => {
          readerTopRef.current?.scrollIntoView({
            behavior: "smooth",
            block: "start",
          });
        });
      }
    },
    []
  );

  // Open doc from URL query params (?doc=...&page=...)
  useEffect(() => {
    if (!ue || !initialDocParam) return;
    const allDocs = ue.chapters.flatMap((c) => c.documents);
    const match = allDocs.find((d) => d.id === initialDocParam);
    if (match) {
      openDocument(match, {
        page:
          Number.isFinite(initialPageParam) && initialPageParam > 0
            ? initialPageParam
            : 1,
      });
    }
  }, [ue, initialDocParam, initialPageParam, openDocument]);

  // Synchronize Spix Context automatically with UE or active PDF + page
  useEffect(() => {
    if (!ue) return;

    if (activeTab === "courses" && activeDoc) {
      setPageContext({
        mode: "DOCUMENT",
        ueId: ue.id,
        ueCode: ue.code,
        ueTitle: ue.title,
        ueAccentColor: ue.accentColor,
        documentId: activeDoc.id,
        documentTitle: activeDoc.title,
        fileName: activeDoc.fileName,
        currentPage: activePage,
        pageCount: activeTotalPages || activeDoc.pageCount,
      });
    } else {
      setPageContext({
        mode: "UE",
        ueId: ue.id,
        ueCode: ue.code,
        ueTitle: ue.title,
        ueAccentColor: ue.accentColor,
      });
    }
  }, [ue, activeTab, activeDoc, activePage, activeTotalPages, setPageContext]);

  useEffect(() => {
    return () => {
      setPageContext({ mode: "GLOBAL" });
    };
  }, [setPageContext]);

  // Register in-place navigator so clicking a Spix citation opens/jumps the CustomPdfReader
  useEffect(() => {
    if (!ue) return;
    registerDocNavigator((docId, pageNum, targetUeId) => {
      if (targetUeId !== ue.id) return false;
      const allDocs = ue.chapters.flatMap((c) => c.documents);
      const found = allDocs.find((d) => d.id === docId);
      if (!found) return false;
      openDocument(found, { page: pageNum, mode: "DOC" });
      return true;
    });

    return () => {
      registerDocNavigator(null);
    };
  }, [ue, registerDocNavigator, openDocument]);

  const handleReaderPageChange = useCallback(
    (page: number, total: number) => {
      setActivePage(page);
      setActiveTotalPages(total);
    },
    []
  );

  const allUeDocuments = useMemo(() => {
    if (!ue) return [];
    return ue.chapters.flatMap((c) => c.documents);
  }, [ue]);

  const artifactsByDocId = useMemo(() => {
    const map = new Map<
      string,
      Partial<Record<StudioArtifactKind, StudioArtifactRow>>
    >();

    const assign = (
      docId: string,
      art: StudioArtifactRow,
      preferDirect: boolean
    ) => {
      const existingMap = map.get(docId) || {};
      const current = existingMap[art.kind];
      if (!current) {
        existingMap[art.kind] = art;
        map.set(docId, existingMap);
        return;
      }
      if (preferDirect && !current.documentId) {
        existingMap[art.kind] = art;
        map.set(docId, existingMap);
      } else if (!current.isPublic && art.isPublic && (preferDirect || !current.documentId)) {
        existingMap[art.kind] = art;
        map.set(docId, existingMap);
      }
    };

    for (const art of ueArtifacts) {
      if (art.documentId) {
        assign(art.documentId, art, true);
        continue;
      }
      try {
        const parsed = JSON.parse(art.contentJson) as {
          sources?: Array<{ documentId?: string }>;
        };
        if (Array.isArray(parsed.sources)) {
          const seen = new Set<string>();
          for (const s of parsed.sources) {
            if (s?.documentId && !seen.has(s.documentId)) {
              seen.add(s.documentId);
              assign(s.documentId, art, false);
            }
          }
        }
      } catch {
        // Ignore malformed source metadata
      }
    }

    return map;
  }, [ueArtifacts]);

  const {
    themeGroups,
    flatChapters,
    existingThemes,
    chapterMap,
    chapterSubtreeMap,
  } = useMemo(() => {
    const map = new Map<string, ChapterItem>();
    const childrenMap = new Map<string, ChapterItem[]>();
    const subtreeMap = new Map<string, Set<string>>();

    if (!ue) {
      return {
        themeGroups: [] as ThemeGroup[],
        flatChapters: [] as Array<{ chapter: ChapterItem; depth: number; themeLabel: string }>,
        existingThemes: [] as string[],
        chapterMap: map,
        chapterSubtreeMap: subtreeMap,
      };
    }

    for (const ch of ue.chapters) {
      map.set(ch.id, ch);
    }

    const roots: ChapterItem[] = [];
    for (const ch of ue.chapters) {
      const pid = ch.parentId && ch.parentId !== ch.id ? ch.parentId : null;
      if (pid && map.has(pid)) {
        const arr = childrenMap.get(pid) || [];
        arr.push(ch);
        childrenMap.set(pid, arr);
      } else {
        roots.push(ch);
      }
    }

    const buildNode = (
      chapter: ChapterItem,
      depth: number,
      seen: Set<string>
    ): ChapterTreeNode => {
      const nextSeen = new Set(seen);
      nextSeen.add(chapter.id);
      const rawChildren = (childrenMap.get(chapter.id) || []).filter(
        (c) => !nextSeen.has(c.id)
      );
      const childNodes =
        depth < 12 ? rawChildren.map((c) => buildNode(c, depth + 1, nextSeen)) : [];
      const totalDocsCount =
        chapter.documents.length +
        childNodes.reduce((sum, child) => sum + child.totalDocsCount, 0);

      const ids = new Set<string>([chapter.id]);
      for (const child of childNodes) {
        const sub = subtreeMap.get(child.chapter.id);
        if (sub) {
          sub.forEach((id) => ids.add(id));
        } else {
          ids.add(child.chapter.id);
        }
      }
      subtreeMap.set(chapter.id, ids);

      return { chapter, children: childNodes, depth, totalDocsCount };
    };

    const hasNamedThemes = ue.chapters.some(
      (c) => (c.theme || "").trim().length > 0
    );
    const themeOrder: string[] = [];
    const groupedNodes = new Map<string, ChapterTreeNode[]>();

    for (const root of roots) {
      const themeName = (root.theme || "").trim();
      const key = themeName || GENERAL_THEME_KEY;
      if (!groupedNodes.has(key)) {
        groupedNodes.set(key, []);
        themeOrder.push(key);
      }
      groupedNodes.get(key)!.push(buildNode(root, 0, new Set()));
    }

    const countTreeChapters = (nodes: ChapterTreeNode[]): number =>
      nodes.reduce((sum, n) => sum + 1 + countTreeChapters(n.children), 0);

    const groups: ThemeGroup[] = themeOrder.map((key) => {
      const nodes = groupedNodes.get(key) || [];
      const isDefaultGeneral = key === GENERAL_THEME_KEY;
      const label = isDefaultGeneral
        ? hasNamedThemes
          ? "GÉNÉRAL / TRONC COMMUN"
          : "DOSSIERS & CHAPITRES"
        : key;
      return {
        key,
        label,
        isDefaultGeneral,
        nodes,
        totalDocsCount: nodes.reduce((sum, n) => sum + n.totalDocsCount, 0),
        chapterCount: countTreeChapters(nodes),
      };
    });

    const flat: Array<{ chapter: ChapterItem; depth: number; themeLabel: string }> = [];
    const walkFlat = (node: ChapterTreeNode, themeLabel: string) => {
      flat.push({ chapter: node.chapter, depth: node.depth, themeLabel });
      for (const child of node.children) {
        walkFlat(child, themeLabel);
      }
    };
    for (const g of groups) {
      for (const node of g.nodes) {
        walkFlat(node, g.label);
      }
    }

    const themes = Array.from(
      new Set(
        ue.chapters
          .map((c) => (c.theme || "").trim())
          .filter((t) => t.length > 0)
      )
    );

    return {
      themeGroups: groups,
      flatChapters: flat,
      existingThemes: themes,
      chapterMap: map,
      chapterSubtreeMap: subtreeMap,
    };
  }, [ue]);

  const visibleDocuments = useMemo(() => {
    if (!ue) return [];
    if (selectedChapterId === "ALL") {
      return allUeDocuments;
    }
    if (selectedChapterId.startsWith("THEME:")) {
      const targetThemeKey = selectedChapterId.slice("THEME:".length);
      const group = themeGroups.find((g) => g.key === targetThemeKey);
      if (!group) return [];
      const allowedIds = new Set<string>();
      for (const rootNode of group.nodes) {
        const sub = chapterSubtreeMap.get(rootNode.chapter.id);
        if (sub) sub.forEach((id) => allowedIds.add(id));
      }
      return ue.chapters
        .filter((c) => allowedIds.has(c.id))
        .flatMap((c) => c.documents);
    }
    const subIds =
      chapterSubtreeMap.get(selectedChapterId) || new Set([selectedChapterId]);
    return ue.chapters
      .filter((c) => subIds.has(c.id))
      .flatMap((c) => c.documents);
  }, [ue, selectedChapterId, allUeDocuments, themeGroups, chapterSubtreeMap]);

  const visibleChapterIds = useMemo(() => {
    if (!ue) return new Set<string>();
    if (selectedChapterId === "ALL") {
      return new Set(ue.chapters.map((c) => c.id));
    }
    if (selectedChapterId.startsWith("THEME:")) {
      const targetThemeKey = selectedChapterId.slice("THEME:".length);
      const group = themeGroups.find((g) => g.key === targetThemeKey);
      const ids = new Set<string>();
      if (group) {
        for (const rootNode of group.nodes) {
          const sub = chapterSubtreeMap.get(rootNode.chapter.id);
          if (sub) sub.forEach((id) => ids.add(id));
        }
      }
      return ids;
    }
    return chapterSubtreeMap.get(selectedChapterId) || new Set([selectedChapterId]);
  }, [ue, selectedChapterId, themeGroups, chapterSubtreeMap]);

  const activeBreadcrumb = useMemo(() => {
    if (!ue) return [];
    const crumbs: Array<{ label: string; target: string }> = [
      { label: ue.code, target: "ALL" },
    ];
    if (selectedChapterId === "ALL") {
      crumbs.push({ label: "Toute l'arborescence", target: "ALL" });
      return crumbs;
    }
    if (selectedChapterId.startsWith("THEME:")) {
      const key = selectedChapterId.slice("THEME:".length);
      const grp = themeGroups.find((g) => g.key === key);
      crumbs.push({
        label: grp?.label || "Thème",
        target: selectedChapterId,
      });
      return crumbs;
    }
    const ch = chapterMap.get(selectedChapterId);
    if (ch) {
      const themeKey = (ch.theme || "").trim() || GENERAL_THEME_KEY;
      const grp = themeGroups.find((g) => g.key === themeKey);
      if (grp) {
        crumbs.push({ label: grp.label, target: `THEME:${grp.key}` });
      }
      const chain: ChapterItem[] = [];
      const seen = new Set<string>();
      let curr: ChapterItem | undefined = ch;
      while (curr && !seen.has(curr.id)) {
        seen.add(curr.id);
        chain.unshift(curr);
        curr =
          curr.parentId && chapterMap.has(curr.parentId)
            ? chapterMap.get(curr.parentId)
            : undefined;
      }
      for (const item of chain) {
        crumbs.push({ label: item.title, target: item.id });
      }
    }
    return crumbs;
  }, [ue, selectedChapterId, themeGroups, chapterMap]);

  const availableTypeFilters = useMemo(() => {
    const present = new Set<FileKind>();
    for (const d of allUeDocuments) {
      present.add(getFileKind(d.fileName, d.mimeType));
    }
    const ordered: Array<{ kind: FileKind; label: string }> = [
      { kind: "PDF", label: "PDF" },
      { kind: "PPTX", label: "Diapos" },
      { kind: "DOCX", label: "Docs" },
      { kind: "SPREADSHEET", label: "Tableurs" },
      { kind: "VIDEO", label: "Vidéos" },
      { kind: "AUDIO", label: "Audio" },
      { kind: "IMAGE", label: "Images" },
      { kind: "TEXT", label: "Texte" },
    ];
    return ordered.filter((o) => present.has(o.kind));
  }, [allUeDocuments]);

  const matchesDocFilters = useCallback(
    (d: DocItem) => {
      if (validatedOnly && d.category === "STUDENT_NOTE" && !d.isPinned) {
        return false;
      }
      if (
        typeFilter !== "ALL" &&
        getFileKind(d.fileName, d.mimeType) !== typeFilter
      ) {
        return false;
      }
      const q = fileQuery.trim().toLowerCase();
      if (q) {
        const hit =
          d.title.toLowerCase().includes(q) ||
          d.fileName.toLowerCase().includes(q);
        if (!hit) return false;
      }
      return true;
    },
    [validatedOnly, typeFilter, fileQuery]
  );

  const filteredVisibleDocuments = useMemo(
    () => visibleDocuments.filter(matchesDocFilters),
    [visibleDocuments, matchesDocFilters]
  );

  const officialDocs = useMemo(
    () =>
      filteredVisibleDocuments.filter((d) => d.category === "OFFICIAL_COURSE"),
    [filteredVisibleDocuments]
  );

  const studentNotes = useMemo(
    () =>
      filteredVisibleDocuments.filter((d) => d.category === "STUDENT_NOTE"),
    [filteredVisibleDocuments]
  );

  function selectNode(nodeId: string) {
    setActiveDoc(null);
    setSelectedChapterId(nodeId);
    if (nodeId !== "ALL" && !nodeId.startsWith("THEME:")) {
      setUploadChapterId(nodeId);
      const toExpand: Record<string, boolean> = { [nodeId]: true };
      const seen = new Set<string>([nodeId]);
      let curr = chapterMap.get(nodeId);
      if (curr) {
        const tKey = (curr.theme || "").trim() || GENERAL_THEME_KEY;
        setExpandedThemes((prev) => ({ ...prev, [tKey]: true }));
        while (curr?.parentId && chapterMap.has(curr.parentId) && !seen.has(curr.parentId)) {
          seen.add(curr.parentId);
          toExpand[curr.parentId] = true;
          curr = chapterMap.get(curr.parentId);
        }
      }
      setExpandedChapters((prev) => ({ ...prev, ...toExpand }));
    } else if (nodeId.startsWith("THEME:")) {
      const tKey = nodeId.slice("THEME:".length);
      setExpandedThemes((prev) => ({ ...prev, [tKey]: true }));
      const grp = themeGroups.find((g) => g.key === tKey);
      if (grp?.nodes[0]) {
        setUploadChapterId(grp.nodes[0].chapter.id);
      }
    }
  }

  function handleExpandAllTree(expand: boolean) {
    const nextThemes: Record<string, boolean> = {};
    for (const g of themeGroups) {
      nextThemes[g.key] = expand;
    }
    const nextChapters: Record<string, boolean> = {};
    if (ue) {
      for (const ch of ue.chapters) {
        nextChapters[ch.id] = expand;
      }
    }
    setExpandedThemes(nextThemes);
    setExpandedChapters(nextChapters);
  }

  async function handleCreateChapter(e: React.FormEvent) {
    e.preventDefault();
    if (!newChapterTitle.trim() || creatingChapter) return;
    setCreatingChapter(true);
    try {
      const res = await fetch(`/api/ues/${ueId}/chapters`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: newChapterTitle.trim(),
          theme: newChapterTheme.trim(),
          parentId: newChapterParentId || null,
        }),
      });
      if (res.ok) {
        const data = (await res.json()) as { chapter?: { id: string; theme?: string } };
        setNewChapterTitle("");
        if (data.chapter?.id) {
          setUploadChapterId(data.chapter.id);
          const tKey = (data.chapter.theme || "").trim() || GENERAL_THEME_KEY;
          setExpandedThemes((prev) => ({ ...prev, [tKey]: true }));
          if (newChapterParentId) {
            setExpandedChapters((prev) => ({ ...prev, [newChapterParentId]: true }));
          }
        }
        setNewChapterParentId("");
        await fetchUE();
      }
    } finally {
      setCreatingChapter(false);
    }
  }

  function openEditChapter(ch: ChapterItem) {
    setEditingChapterId(ch.id);
    setEditChapterTitle(ch.title);
    setEditChapterTheme(ch.theme || "");
    setEditChapterParentId(ch.parentId || "");
  }

  async function handleSaveEditChapter(e: React.FormEvent) {
    e.preventDefault();
    if (!editingChapterId || !editChapterTitle.trim() || savingChapterEdit) return;
    setSavingChapterEdit(true);
    try {
      const res = await fetch(`/api/ues/${ueId}/chapters`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chapterId: editingChapterId,
          title: editChapterTitle.trim(),
          theme: editChapterTheme.trim(),
          parentId: editChapterParentId || null,
        }),
      });
      if (res.ok) {
        setEditingChapterId(null);
        await fetchUE();
      }
    } finally {
      setSavingChapterEdit(false);
    }
  }

  async function handleDeleteChapter(chapterId: string) {
    if (!confirm("Supprimer ce chapitre et tous ses documents associés ?")) {
      return;
    }
    const res = await fetch(
      `/api/ues/${ueId}/chapters?chapterId=${encodeURIComponent(chapterId)}`,
      { method: "DELETE" }
    );
    if (res.ok) {
      if (selectedChapterId === chapterId) setSelectedChapterId("ALL");
      if (editingChapterId === chapterId) setEditingChapterId(null);
      await fetchUE();
    }
  }

  async function handleToggleUpvote(docId: string) {
    const uid = session?.user?.id;
    setUe((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        chapters: prev.chapters.map((ch) => ({
          ...ch,
          documents: ch.documents.map((d) => {
            if (d.id !== docId) return d;
            const nextHas = !d.hasUpvoted;
            return {
              ...d,
              hasUpvoted: nextHas,
              upvoteCount: Math.max(0, d.upvoteCount + (nextHas ? 1 : -1)),
            };
          }),
        })),
      };
    });
    const res = await fetch(`/api/documents/${docId}/upvote`, {
      method: "POST",
    });
    if (!res.ok && uid) {
      await fetchUE();
    }
  }

  async function handleTogglePin(doc: DocItem) {
    const nextPinned = !doc.isPinned;
    setUe((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        chapters: prev.chapters.map((ch) => ({
          ...ch,
          documents: ch.documents.map((d) =>
            d.id === doc.id ? { ...d, isPinned: nextPinned } : d
          ),
        })),
      };
    });
    const res = await fetch(`/api/documents/${doc.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ isPinned: nextPinned }),
    });
    if (!res.ok) {
      await fetchUE();
    }
  }

  async function handleDeleteDoc(docId: string) {
    if (!confirm("Supprimer ce fichier ?")) return;
    const res = await fetch(`/api/documents/${docId}`, {
      method: "DELETE",
    });
    if (res.ok) {
      if (activeDoc?.id === docId) setActiveDoc(null);
      await fetchUE();
    }
  }

  async function handleOpenImageOcclusionFromDoc(doc: DocItem) {
    try {
      const res = await fetch(`/api/files/${doc.id}`);
      if (!res.ok) return;
      const blob = await res.blob();
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ""));
        reader.onerror = reject;
        reader.readAsDataURL(blob);
      });
      if (dataUrl) {
        setCapturedQuizSeed({
          id: `img-${Date.now()}`,
          imageDataUrl: dataUrl,
          title: `${ue?.code || "UE"} · ${doc.title}`,
        });
        setActiveTab("studio");
      }
    } catch {
      // Ignore
    }
  }

  async function handleCreateWhiteboard(e: React.FormEvent) {
    e.preventDefault();
    if (!wbTitle.trim() || creatingWb) return;
    setCreatingWb(true);
    try {
      const res = await fetch("/api/whiteboards", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: wbTitle.trim(),
          ueId,
          isPublic: wbPublic,
          autoIntegrate: canManage && wbPublic,
        }),
      });
      if (res.ok) {
        const data = (await res.json()) as { whiteboard: { id: string } };
        setWbTitle("");
        router.push(`/whiteboard/${data.whiteboard.id}`);
      }
    } finally {
      setCreatingWb(false);
    }
  }

  async function handleUpdateWhiteboard(
    wbId: string,
    patch: { isPublic?: boolean; isIntegrated?: boolean }
  ) {
    const res = await fetch(`/api/whiteboards/${wbId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    });
    if (res.ok) {
      await fetchUE();
    }
  }

  async function handleDeleteWhiteboard(wbId: string) {
    if (!confirm("Supprimer ce tableau blanc ?")) return;
    const res = await fetch(`/api/whiteboards/${wbId}`, { method: "DELETE" });
    if (res.ok) {
      await fetchUE();
    }
  }

  if (loading) {
    return (
      <div className="border border-border bg-card p-8 font-mono text-xs uppercase tracking-wider text-stone">
        CHARGEMENT DE L&apos;ESPACE UE...
      </div>
    );
  }

  if (error || !ue) {
    return (
      <div className="border border-border bg-card p-8">
        <p className="font-mono text-xs uppercase tracking-wider text-carmine">
          {error || "UE INTROUVABLE"}
        </p>
        <Link
          href="/"
          className="mt-4 inline-flex items-center gap-2 border border-border bg-paper px-3 py-2 font-mono text-xs uppercase tracking-wider text-ink"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
          <span>RETOUR AUX UE</span>
        </Link>
      </div>
    );
  }

  const primaryChannel = ue.channels[0];
  const integratedBoards = ue.whiteboards.filter((wb) => wb.isIntegrated);
  const proposedPublicBoards = ue.whiteboards.filter(
    (wb) => wb.isPublic && !wb.isIntegrated
  );
  const myPrivateBoards = ue.whiteboards.filter(
    (wb) => wb.creatorId === session?.user?.id && !wb.isPublic
  );
  const examBadge = formatExamBadge(ue.examType, ue.examDate);

  const renderKindIcon = (kind: FileKind, className = "h-4 w-4 shrink-0 text-ink") => {
    switch (kind) {
      case "PPTX":
        return <Presentation className={className} />;
      case "SPREADSHEET":
        return <Table2 className={className} />;
      case "VIDEO":
        return <Film className={className} />;
      case "AUDIO":
        return <Music className={className} />;
      case "IMAGE":
        return <ImageIcon className={className} />;
      case "LEGACY_OFFICE":
      case "OTHER":
        return <FileIcon className={className} />;
      default:
        return <FileText className={className} />;
    }
  };

  const renderDocumentRow = (doc: DocItem, showCategoryBadge = false) => {
    const isActive = activeDoc?.id === doc.id;
    const canDelete = canManage || doc.authorId === session?.user?.id;
    const isNote = doc.category === "STUDENT_NOTE";
    const kind = getFileKind(doc.fileName, doc.mimeType);
    const formatBadge = getFileBadgeLabel(doc.fileName, doc.mimeType);
    const unitLabel = formatPageOrUnitLabel(kind, doc.pageCount);
    const textExtractable = isTextExtractableFile(doc.fileName, doc.mimeType);
    const docArtifacts = artifactsByDocId.get(doc.id);
    const availableKinds = AI_KIND_ORDER.filter((k) => Boolean(docArtifacts?.[k.kind]));

    return (
      <div
        key={doc.id}
        className={`ara-hover-lift flex flex-wrap items-center justify-between gap-3 px-4 py-3 ${
          isActive || doc.isPinned ? "bg-pinned" : "bg-card"
        }`}
      >
        <div className="flex min-w-0 flex-1 items-start gap-3">
          {isNote ? (
            <button
              type="button"
              onClick={() => handleToggleUpvote(doc.id)}
              className={`flex w-11 shrink-0 flex-col items-center justify-center border py-1 font-mono text-xs transition-colors ${
                doc.hasUpvoted
                  ? "border-ink bg-ink text-card"
                  : "border-border bg-paper text-ink hover:border-ink"
              }`}
              title="Voter"
            >
              <ArrowUp className="h-3 w-3" />
              <span className="text-[11px] font-bold">{doc.upvoteCount}</span>
            </button>
          ) : (
            <div className="mt-0.5">{renderKindIcon(kind)}</div>
          )}

          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={() => openDocument(doc)}
                className="truncate text-left text-sm font-bold text-ink hover:underline"
              >
                {doc.title}
              </button>
              <span className="border border-border bg-paper px-1.5 py-0.5 font-mono text-[9px] font-semibold uppercase text-stone">
                {formatBadge}
              </span>
              {showCategoryBadge && isNote && (
                <span className="border border-border bg-paper px-1.5 py-0.5 font-mono text-[9px] uppercase text-stone">
                  Note
                </span>
              )}
              {doc.isPinned && (
                <span className="bg-badge-bg px-1.5 py-0.5 font-mono text-[9px] font-semibold uppercase text-badge-text">
                  Validé
                </span>
              )}
              {doc.processingStatus === "ERROR" ? (
                <span
                  title={doc.processingError || "Erreur"}
                  className="border border-carmine/50 bg-carmine/10 px-1.5 py-0.5 font-mono text-[9px] font-semibold uppercase text-carmine"
                >
                  Erreur
                </span>
              ) : (
                !isNote &&
                textExtractable &&
                doc.processingStatus !== "MEDIA" && (
                  <span
                    className={`px-1.5 py-0.5 font-mono text-[9px] uppercase ${
                      doc.isIndexed
                        ? "bg-badge-bg text-badge-text"
                        : "border border-border bg-paper text-stone"
                    }`}
                  >
                    {doc.isIndexed ? "IA ✓" : "En file"}
                  </span>
                )
              )}
            </div>
            <p className="mt-0.5 truncate font-mono text-[10px] uppercase tracking-wider text-stone">
              {isNote ? `${doc.author.name} · ` : ""}
              {unitLabel ? `${unitLabel} · ` : ""}
              {formatBytes(doc.fileSize)}
            </p>
            {availableKinds.length > 0 && (
              <div className="mt-1.5 flex flex-wrap items-center gap-1">
                {availableKinds.map((ak) => (
                  <button
                    key={ak.kind}
                    type="button"
                    onClick={() => openDocument(doc, { mode: ak.kind })}
                    className="inline-flex items-center gap-1 border border-forest/40 bg-forest/10 px-2 py-0.5 font-mono text-[9px] font-semibold uppercase tracking-wider text-forest transition-colors hover:bg-forest hover:text-card"
                    title={`Ouvrir ${ak.shortLabel} de ce cours`}
                  >
                    <Sparkles className="h-2.5 w-2.5" />
                    <span>{ak.shortLabel}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>

        <div className="flex items-center gap-1.5">
          {(textExtractable || kind === "IMAGE") && (
            <button
              type="button"
              onClick={() => {
                setStudioFocusDocId(doc.id);
                setStudioArtifactId(null);
                setActiveTab("studio");
              }}
              title="Générer / gérer les contenus IA de ce cours"
              className="inline-flex items-center gap-1 border border-border bg-paper px-2.5 py-1.5 font-mono text-[10px] uppercase tracking-wider text-ink hover:border-ink hover:bg-pinned"
            >
              <Sparkles className="h-3 w-3" />
              <span className="hidden sm:inline">
                {availableKinds.length > 0 ? "+ IA" : "Studio"}
              </span>
            </button>
          )}
          {kind === "IMAGE" && (
            <button
              type="button"
              onClick={() => handleOpenImageOcclusionFromDoc(doc)}
              title="Créer un quiz à légender"
              className="inline-flex items-center gap-1 border border-border bg-paper px-2.5 py-1.5 font-mono text-[10px] uppercase tracking-wider text-ink hover:border-ink hover:bg-pinned"
            >
              <ImagePlus className="h-3 w-3" />
              <span className="hidden sm:inline">Quiz</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => openDocument(doc)}
            className={
              isNote
                ? "border border-border bg-paper px-3 py-1.5 font-mono text-[11px] uppercase tracking-wider text-ink hover:border-ink hover:bg-card"
                : "border border-ink bg-ink px-3 py-1.5 font-mono text-[11px] uppercase tracking-wider text-card hover:bg-ink/90"
            }
          >
            {isActive ? "Ouvert" : "Ouvrir"}
          </button>

          {canManage && isNote && (
            <button
              type="button"
              onClick={() => handleTogglePin(doc)}
              title={doc.isPinned ? "Retirer validation" : "Valider"}
              className={`border p-1.5 ${
                doc.isPinned
                  ? "border-badge-text bg-badge-bg text-badge-text"
                  : "border-border bg-paper text-stone hover:text-ink"
              }`}
            >
              {doc.isPinned ? (
                <PinOff className="h-3.5 w-3.5" />
              ) : (
                <Pin className="h-3.5 w-3.5" />
              )}
            </button>
          )}

          {canDelete && (
            <button
              type="button"
              onClick={() => handleDeleteDoc(doc.id)}
              title="Supprimer"
              className="border border-border bg-paper p-1.5 text-stone hover:border-carmine hover:text-carmine"
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>
    );
  };

  const renderSidebarTreeNode = (node: ChapterTreeNode) => {
    const ch = node.chapter;
    const isSelected = selectedChapterId === ch.id;
    const isOpen = expandedChapters[ch.id] ?? false;
    const hasInner = node.children.length > 0 || ch.documents.length > 0;
    const excludedForEdit = chapterSubtreeMap.get(ch.id) || new Set([ch.id]);

    return (
      <div key={ch.id} className="border-t border-border/60">
        <div
          className={`group flex items-center justify-between gap-1.5 py-2 pr-2 transition-colors ${
            isSelected ? "bg-pinned" : "bg-card hover:bg-paper"
          }`}
          style={{ paddingLeft: `${10 + node.depth * 14}px` }}
        >
          <button
            type="button"
            onClick={() =>
              setExpandedChapters((prev) => ({
                ...prev,
                [ch.id]: !isOpen,
              }))
            }
            disabled={!hasInner}
            className="flex h-5 w-5 shrink-0 items-center justify-center text-stone hover:text-ink disabled:opacity-35"
            title={hasInner ? "Déplier / replier le chapitre" : "Chapitre vide"}
          >
            {hasInner ? (
              isOpen ? (
                <ChevronDown className="h-3.5 w-3.5" />
              ) : (
                <ChevronRight className="h-3.5 w-3.5" />
              )
            ) : node.depth > 0 ? (
              <CornerDownRight className="h-3 w-3" />
            ) : (
              <FileText className="h-3 w-3 opacity-40" />
            )}
          </button>

          <button
            type="button"
            onClick={() => selectNode(ch.id)}
            className="min-w-0 flex-1 text-left"
          >
            <span
              className={`block truncate text-xs ${
                isSelected ? "font-bold text-ink" : "font-medium text-ink"
              }`}
            >
              {ch.title}
            </span>
            <span className="font-mono text-[9px] uppercase tracking-wider text-stone">
              {node.totalDocsCount} fichier{node.totalDocsCount > 1 ? "s" : ""}
              {node.children.length > 0
                ? ` · ${node.children.length} sous-dossier${node.children.length > 1 ? "s" : ""}`
                : ""}
            </span>
          </button>

          {canManage && (
            <div className="flex shrink-0 items-center gap-1 opacity-75 transition-opacity group-hover:opacity-100">
              <button
                type="button"
                onClick={() => {
                  setNewChapterParentId(ch.id);
                  setNewChapterTheme(ch.theme || "");
                }}
                title="Ajouter un sous-chapitre ici"
                className="p-0.5 text-stone hover:text-ink"
              >
                <Plus className="h-3 w-3" />
              </button>
              <button
                type="button"
                onClick={() =>
                  editingChapterId === ch.id
                    ? setEditingChapterId(null)
                    : openEditChapter(ch)
                }
                title="Modifier thème / parent / titre"
                className="p-0.5 text-stone hover:text-ink"
              >
                <Pencil className="h-3 w-3" />
              </button>
              <button
                type="button"
                onClick={() => handleDeleteChapter(ch.id)}
                title="Supprimer ce chapitre"
                className="p-0.5 text-stone hover:text-carmine"
              >
                <Trash2 className="h-3 w-3" />
              </button>
            </div>
          )}
        </div>

        {canManage && editingChapterId === ch.id && (
          <form
            onSubmit={handleSaveEditChapter}
            className="ara-tree-collapse space-y-2 border-t border-border bg-paper p-2.5"
          >
            <p className="font-mono text-[9px] font-bold uppercase tracking-wider text-stone">
              MODIFIER L&apos;EMPLACEMENT
            </p>
            <input
              type="text"
              list="ue-themes-datalist"
              value={editChapterTheme}
              onChange={(e) => setEditChapterTheme(e.target.value)}
              placeholder="Thème (optionnel)..."
              className="w-full border border-border bg-card px-2 py-1 text-xs text-ink focus:border-ink focus:outline-none"
            />
            <select
              value={editChapterParentId}
              onChange={(e) => setEditChapterParentId(e.target.value)}
              className="w-full border border-border bg-card px-2 py-1 text-xs text-ink focus:border-ink focus:outline-none"
            >
              <option value="">— Chapitre racine (sans parent) —</option>
              {flatChapters
                .filter((item) => !excludedForEdit.has(item.chapter.id))
                .map((item) => (
                  <option key={item.chapter.id} value={item.chapter.id}>
                    {"↳ ".repeat(item.depth)}
                    {item.chapter.theme ? `[${item.chapter.theme}] ` : ""}
                    {item.chapter.title}
                  </option>
                ))}
            </select>
            <input
              type="text"
              required
              value={editChapterTitle}
              onChange={(e) => setEditChapterTitle(e.target.value)}
              placeholder="Titre du chapitre..."
              className="w-full border border-border bg-card px-2 py-1 text-xs text-ink focus:border-ink focus:outline-none"
            />
            <div className="flex justify-end gap-1.5">
              <button
                type="button"
                onClick={() => setEditingChapterId(null)}
                className="border border-border bg-card px-2 py-1 font-mono text-[9px] uppercase text-stone"
              >
                ANNULER
              </button>
              <button
                type="submit"
                disabled={savingChapterEdit || !editChapterTitle.trim()}
                className="border border-ink bg-ink px-2.5 py-1 font-mono text-[9px] uppercase text-card disabled:opacity-50"
              >
                {savingChapterEdit ? "..." : "ENREGISTRER"}
              </button>
            </div>
          </form>
        )}

        {isOpen && hasInner && (
          <div className="ara-tree-collapse">
            {ch.documents.map((doc) => {
              const isDocActive = activeDoc?.id === doc.id;
              const aiMap = artifactsByDocId.get(doc.id);
              const aiCount = aiMap ? Object.keys(aiMap).length : 0;
              return (
                <button
                  key={doc.id}
                  type="button"
                  onClick={() => openDocument(doc)}
                  className={`flex w-full items-center gap-1.5 border-t border-border/40 py-1.5 pr-3 text-left transition-colors ${
                    isDocActive
                      ? "bg-ink text-card"
                      : "bg-paper/60 text-ink hover:bg-pinned"
                  }`}
                  style={{ paddingLeft: `${26 + node.depth * 14}px` }}
                >
                  {renderKindIcon(
                    getFileKind(doc.fileName, doc.mimeType),
                    `h-3 w-3 shrink-0 ${
                      isDocActive ? "text-card" : "text-stone"
                    }`
                  )}
                  <span className="min-w-0 flex-1 truncate text-[11px]">
                    {doc.title}
                  </span>
                  {aiCount > 0 && (
                    <span
                      className={`shrink-0 font-mono text-[9px] font-bold ${
                        isDocActive ? "text-amber" : "text-forest"
                      }`}
                      title={`${aiCount} contenu(x) IA disponible(s)`}
                    >
                      ✦{aiCount}
                    </span>
                  )}
                  <span
                    className={`shrink-0 font-mono text-[9px] uppercase ${
                      isDocActive ? "text-card/80" : "text-stone"
                    }`}
                  >
                    {getFileBadgeLabel(doc.fileName, doc.mimeType)}
                  </span>
                </button>
              );
            })}
            {node.children.map((child) => renderSidebarTreeNode(child))}
          </div>
        )}
      </div>
    );
  };

  const renderCenterTreeNode = (node: ChapterTreeNode): React.ReactNode => {
    const ch = node.chapter;
    const isVisible = visibleChapterIds.has(ch.id);
    const docs = ch.documents.filter(matchesDocFilters);
    const visibleChildren = node.children.filter((c) =>
      visibleChapterIds.has(c.chapter.id)
    );

    if (!isVisible && visibleChildren.length === 0) {
      return null;
    }

    const isSearchingOrFiltering =
      fileQuery.trim().length > 0 || typeFilter !== "ALL" || validatedOnly;
    if (isSearchingOrFiltering && docs.length === 0 && visibleChildren.length === 0) {
      return null;
    }

    const isCollapsed = collapsedCenterNodes[ch.id] ?? false;

    return (
      <div
        key={ch.id}
        className={
          node.depth > 0 ? "mt-3 border-l-2 border-border pl-4" : "mt-3 first:mt-0"
        }
      >
        <div className="border border-border bg-card">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-paper px-3.5 py-2">
            <button
              type="button"
              onClick={() =>
                setCollapsedCenterNodes((prev) => ({
                  ...prev,
                  [ch.id]: !isCollapsed,
                }))
              }
              className="flex min-w-0 items-center gap-2 text-left"
            >
              {isCollapsed ? (
                <ChevronRight className="h-3.5 w-3.5 shrink-0 text-stone" />
              ) : (
                <ChevronDown className="h-3.5 w-3.5 shrink-0 text-stone" />
              )}
              {node.depth > 0 && (
                <CornerDownRight className="h-3.5 w-3.5 shrink-0 text-stone" />
              )}
              <FolderOpen className="h-3.5 w-3.5 shrink-0 text-ink" />
              <span className="truncate text-sm font-bold text-ink">{ch.title}</span>
              <span className="bg-badge-bg px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase text-badge-text">
                {docs.length}
              </span>
            </button>

            <button
              type="button"
              onClick={() => {
                setUploadChapterId(ch.id);
                setUploadCategory(canManage ? "OFFICIAL_COURSE" : "STUDENT_NOTE");
                setUploadOpen(true);
              }}
              className="inline-flex items-center gap-1 border border-border bg-card px-2.5 py-1 font-mono text-[10px] uppercase tracking-wider text-ink hover:border-ink hover:bg-pinned"
            >
              <Plus className="h-3 w-3" />
              <span>Ajouter</span>
            </button>
          </div>

          {!isCollapsed &&
            (docs.length > 0 ? (
              <div className="divide-y divide-border">
                {docs.map((doc) => renderDocumentRow(doc, true))}
              </div>
            ) : visibleChildren.length === 0 ? (
              <div className="px-4 py-2.5 font-mono text-[10px] uppercase text-stone">
                Dossier vide
              </div>
            ) : null)}
        </div>

        {!isCollapsed &&
          visibleChildren.map((child) => renderCenterTreeNode(child))}
      </div>
    );
  };

  return (
    <div className="space-y-4">
      {/* UE Top Masthead */}
      <div
        className="border border-border bg-card"
        style={{ borderTop: `3px solid ${ue.accentColor || "#D99B26"}` }}
      >
        <div className="flex flex-wrap items-center justify-between gap-4 p-4">
          <div className="flex items-start gap-3">
            <Link
              href="/"
              className="mt-0.5 flex h-8 w-8 items-center justify-center border border-border bg-paper text-ink hover:bg-pinned"
              title="Retour à la liste des UE"
            >
              <ArrowLeft className="h-4 w-4" />
            </Link>
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-mono text-xs font-semibold uppercase tracking-wider text-stone">
                  {ue.code} · {ue.semester} · {ue.classLevel || "VET2"}
                </span>
                <span className="border border-border bg-paper px-2 py-0.5 font-mono text-[10px] uppercase tracking-wider text-ink">
                  {examBadge.typeLabel} : {examBadge.dateLabel}
                  {examBadge.countdownLabel ? ` (${examBadge.countdownLabel})` : ""}
                </span>
                <span className="border border-border bg-paper px-2 py-0.5 font-mono text-[10px] uppercase tracking-wider text-stone">
                  COEFF : {ue.coeff ?? 4}
                </span>
                {ue.roles.map((r) => (
                  <span
                    key={r.id}
                    className="bg-badge-bg px-2 py-0.5 font-mono text-[10px] uppercase tracking-wider text-badge-text"
                  >
                    RESP: {r.user.name}
                  </span>
                ))}
                {canManage && (
                  <span className="border border-ink bg-ink px-2 py-0.5 font-mono text-[10px] uppercase tracking-wider text-card">
                    DROITS GESTIONNAIRE
                  </span>
                )}
              </div>
              <h1 className="mt-1 text-xl font-bold uppercase tracking-tight text-ink">
                {ue.title}
              </h1>
              {ue.description && (
                <p className="mt-1 text-sm text-stone">{ue.description}</p>
              )}
            </div>
          </div>

          {activeTab === "courses" && (
            <button
              type="button"
              onClick={() => {
                setUploadCategory(canManage ? "OFFICIAL_COURSE" : "STUDENT_NOTE");
                setUploadOpen((prev) => !prev);
              }}
              className="inline-flex items-center gap-1.5 border border-ink bg-ink px-3.5 py-2 font-mono text-xs uppercase tracking-wider text-card hover:bg-ink/90"
            >
              <Upload className="h-3.5 w-3.5" />
              <span>Importer</span>
            </button>
          )}
        </div>

        {/* Dedicated UE Navigation Tabs */}
        <div className="flex flex-wrap items-center gap-1 border-t border-border bg-paper px-4">
          <button
            type="button"
            onClick={() => setActiveTab("courses")}
            className={`inline-flex items-center gap-2 border-b-2 px-4 py-2.5 font-mono text-xs uppercase tracking-wider transition-colors ${
              activeTab === "courses"
                ? "border-ink bg-card font-semibold text-ink"
                : "border-transparent text-stone hover:text-ink"
            }`}
          >
            <BookOpen className="h-3.5 w-3.5" />
            <span>Cours ({allUeDocuments.length})</span>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab("discussion")}
            className={`inline-flex items-center gap-2 border-b-2 px-4 py-2.5 font-mono text-xs uppercase tracking-wider transition-colors ${
              activeTab === "discussion"
                ? "border-ink bg-card font-semibold text-ink"
                : "border-transparent text-stone hover:text-ink"
            }`}
          >
            <MessageSquare className="h-3.5 w-3.5" />
            <span>Discussion</span>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab("whiteboards")}
            className={`inline-flex items-center gap-2 border-b-2 px-4 py-2.5 font-mono text-xs uppercase tracking-wider transition-colors ${
              activeTab === "whiteboards"
                ? "border-ink bg-card font-semibold text-ink"
                : "border-transparent text-stone hover:text-ink"
            }`}
          >
            <PenTool className="h-3.5 w-3.5" />
            <span>Tableaux ({integratedBoards.length})</span>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab("studio")}
            className={`inline-flex items-center gap-2 border-b-2 px-4 py-2.5 font-mono text-xs uppercase tracking-wider transition-colors ${
              activeTab === "studio"
                ? "border-ink bg-card font-semibold text-ink"
                : "border-transparent text-stone hover:text-ink"
            }`}
          >
            <Sparkles className="h-3.5 w-3.5" />
            <span>Studio IA</span>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab("exam")}
            className={`inline-flex items-center gap-2 border-b-2 px-4 py-2.5 font-mono text-xs uppercase tracking-wider transition-colors ${
              activeTab === "exam"
                ? "border-ink bg-card font-semibold text-ink"
                : "border-transparent text-stone hover:text-ink"
            }`}
          >
            <Timer className="h-3.5 w-3.5" />
            <span>Examen blanc</span>
          </button>
        </div>
      </div>

      {/* TAB 1: COURS & FICHIERS */}
      {activeTab === "courses" && (
        <div className="ara-animate-in space-y-4">
          <datalist id="ue-themes-datalist">
            {existingThemes.map((t) => (
              <option key={t} value={t} />
            ))}
          </datalist>

          {uploadOpen && (
            <BulkResourceUploader
              ueId={ue.id}
              ueCode={ue.code}
              ueTitle={ue.title}
              chapterGroups={themeGroups.map((grp) => ({
                key: grp.key,
                label: grp.label,
                chapters: flatChapters
                  .filter((item) => item.themeLabel === grp.label)
                  .map((item) => ({
                    id: item.chapter.id,
                    title: item.chapter.title,
                    depth: item.depth,
                  })),
              }))}
              defaultChapterId={uploadChapterId || ue.chapters[0]?.id || ""}
              canManage={canManage}
              defaultCategory={uploadCategory}
              onClose={() => setUploadOpen(false)}
              onUploaded={async ({ uploadedCount, firstDoc }) => {
                if (firstDoc) {
                  setLastUploadedDoc({
                    docTitle:
                      uploadedCount > 1
                        ? `${uploadedCount} fichiers (dont ${firstDoc.title})`
                        : firstDoc.title,
                    docId: firstDoc.id,
                    scheduledNightly: firstDoc.scheduledNightly,
                    uploadedCount,
                  });
                }
                await fetchUE();
              }}
            />
          )}

          {lastUploadedDoc && (
            <div
              className="ara-animate-in flex flex-wrap items-center justify-between gap-3 border border-forest bg-forest/10 px-4 py-2.5"
              style={{ borderLeft: "3px solid #3B7A57" }}
            >
              <p className="font-mono text-xs font-bold uppercase tracking-wider text-forest">
                Importé : {lastUploadedDoc.docTitle}
              </p>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setStudioFocusDocId(lastUploadedDoc.docId);
                    setActiveTab("studio");
                  }}
                  className="inline-flex items-center gap-1.5 border border-ink bg-ink px-3 py-1 font-mono text-[10px] font-semibold uppercase tracking-wider text-card hover:bg-ink/90"
                >
                  <Sparkles className="h-3 w-3" />
                  <span>Studio IA →</span>
                </button>
                <button
                  type="button"
                  onClick={() => setLastUploadedDoc(null)}
                  className="border border-border bg-card p-1 text-stone hover:text-ink"
                  title="Fermer"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          )}

          <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
            {/* Left: Hierarchical Tree (collapsible when a document is open) */}
            {(!activeDoc || sidebarOpen) && (
            <aside className="space-y-4 lg:col-span-4 xl:col-span-3">
              <div className="border border-border bg-card">
                <div className="flex items-center justify-between gap-2 border-b border-border bg-paper px-3.5 py-2.5">
                  <span className="font-mono text-xs font-semibold uppercase tracking-wider text-ink">
                    ARBORESCENCE ({ue.chapters.length})
                  </span>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => handleExpandAllTree(true)}
                      title="Tout déplier"
                      className="border border-border bg-card p-1 text-stone hover:border-ink hover:text-ink"
                    >
                      <ChevronsUpDown className="h-3 w-3" />
                    </button>
                    <button
                      type="button"
                      onClick={() => handleExpandAllTree(false)}
                      title="Tout replier"
                      className="border border-border bg-card p-1 text-stone hover:border-ink hover:text-ink"
                    >
                      <ChevronsDownUp className="h-3 w-3" />
                    </button>
                  </div>
                </div>

                <div>
                  <button
                    type="button"
                    onClick={() => selectNode("ALL")}
                    className={`flex w-full items-center justify-between px-3.5 py-2.5 text-left font-mono text-xs uppercase tracking-wider transition-colors ${
                      selectedChapterId === "ALL"
                        ? "bg-pinned font-semibold text-ink"
                        : "bg-card text-stone hover:bg-paper hover:text-ink"
                    }`}
                  >
                    <span>TOUTE L&apos;ARBORESCENCE</span>
                    <span>{allUeDocuments.length}</span>
                  </button>

                  {themeGroups.map((grp) => {
                    const themeNodeId = `THEME:${grp.key}`;
                    const isThemeSelected = selectedChapterId === themeNodeId;
                    const isThemeOpen = expandedThemes[grp.key] ?? true;

                    return (
                      <div key={grp.key} className="border-t border-border">
                        <div
                          className={`group flex items-center justify-between gap-1.5 px-2.5 py-2 transition-colors ${
                            isThemeSelected
                              ? "bg-pinned"
                              : "bg-paper/75 hover:bg-paper"
                          }`}
                        >
                          <button
                            type="button"
                            onClick={() =>
                              setExpandedThemes((prev) => ({
                                ...prev,
                                [grp.key]: !isThemeOpen,
                              }))
                            }
                            className="flex h-5 w-5 shrink-0 items-center justify-center text-stone hover:text-ink"
                            title="Déplier / replier ce thème"
                          >
                            {isThemeOpen ? (
                              <ChevronDown className="h-3.5 w-3.5" />
                            ) : (
                              <ChevronRight className="h-3.5 w-3.5" />
                            )}
                          </button>

                          <button
                            type="button"
                            onClick={() => selectNode(themeNodeId)}
                            className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                          >
                            {isThemeOpen ? (
                              <FolderOpen className="h-3.5 w-3.5 shrink-0 text-ink" />
                            ) : (
                              <Folder className="h-3.5 w-3.5 shrink-0 text-stone" />
                            )}
                            <div className="min-w-0 flex-1">
                              <span className="block truncate font-mono text-[11px] font-bold uppercase tracking-wider text-ink">
                                {grp.label}
                              </span>
                              <span className="font-mono text-[9px] uppercase tracking-wider text-stone">
                                {grp.chapterCount} dos. · {grp.totalDocsCount} fich.
                              </span>
                            </div>
                          </button>

                          {canManage && (
                            <button
                              type="button"
                              onClick={() => {
                                setNewChapterTheme(
                                  grp.isDefaultGeneral ? "" : grp.label
                                );
                                setNewChapterParentId("");
                              }}
                              title={`Ajouter un chapitre dans ${grp.label}`}
                              className="p-1 text-stone opacity-75 hover:text-ink group-hover:opacity-100"
                            >
                              <Plus className="h-3 w-3" />
                            </button>
                          )}
                        </div>

                        {isThemeOpen && (
                          <div className="ara-tree-collapse">
                            {grp.nodes.map((node) => renderSidebarTreeNode(node))}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>

                {canManage && (
                  <form
                    onSubmit={handleCreateChapter}
                    className="space-y-2 border-t border-border bg-paper p-3"
                  >
                    <p className="font-mono text-[10px] font-bold uppercase tracking-wider text-stone">
                      AJOUTER UN THÈME / CHAPITRE
                    </p>
                    <input
                      type="text"
                      list="ue-themes-datalist"
                      value={newChapterTheme}
                      onChange={(e) => setNewChapterTheme(e.target.value)}
                      placeholder="Thème / Partie (ex : Ostéologie)..."
                      className="w-full border border-border bg-card px-2.5 py-1.5 text-xs text-ink placeholder:text-stone focus:border-ink focus:outline-none"
                    />
                    <select
                      value={newChapterParentId}
                      onChange={(e) => setNewChapterParentId(e.target.value)}
                      className="w-full border border-border bg-card px-2.5 py-1.5 text-xs text-ink focus:border-ink focus:outline-none"
                    >
                      <option value="">
                        — Niveau racine (Chapitre principal) —
                      </option>
                      {flatChapters.map((item) => (
                        <option key={item.chapter.id} value={item.chapter.id}>
                          Sous-chapitre de : {"↳ ".repeat(item.depth)}
                          {item.chapter.theme ? `[${item.chapter.theme}] ` : ""}
                          {item.chapter.title}
                        </option>
                      ))}
                    </select>
                    <div className="flex gap-1.5">
                      <input
                        type="text"
                        value={newChapterTitle}
                        onChange={(e) => setNewChapterTitle(e.target.value)}
                        placeholder="Titre du chapitre..."
                        className="min-w-0 flex-1 border border-border bg-card px-2.5 py-1.5 text-xs text-ink placeholder:text-stone focus:border-ink focus:outline-none"
                      />
                      <button
                        type="submit"
                        disabled={creatingChapter || !newChapterTitle.trim()}
                        title="Créer dans l'arborescence"
                        className="border border-ink bg-ink px-2.5 py-1.5 text-card disabled:opacity-50"
                      >
                        <FolderPlus className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </form>
                )}
              </div>
            </aside>
            )}

            {/* Main Area: Dedicated Course Workspace when activeDoc is open, else Directory Explorer */}
            <section
              className={`space-y-4 ${
                activeDoc && !sidebarOpen
                  ? "lg:col-span-12"
                  : "lg:col-span-8 xl:col-span-9"
              }`}
            >
              {activeDoc ? (
                (() => {
                  const activeAiMap = artifactsByDocId.get(activeDoc.id);
                  const availableForActive = AI_KIND_ORDER.filter((k) =>
                    Boolean(activeAiMap?.[k.kind])
                  );
                  const selectedInlineKind: StudioArtifactKind | null =
                    readerViewMode === "SUMMARY" ||
                    readerViewMode === "QUIZ" ||
                    readerViewMode === "FLASHCARDS" ||
                    readerViewMode === "SVG_DIAGRAM"
                      ? readerViewMode
                      : readerViewMode === "SPLIT"
                      ? activeAiMap?.[splitArtifactKind]
                        ? splitArtifactKind
                        : availableForActive[0]?.kind || null
                      : null;

                  const inlineArtifact = selectedInlineKind
                    ? activeAiMap?.[selectedInlineKind]
                    : undefined;
                  const inlineParsed = parseArtifactContentSafe(inlineArtifact);
                  const isDocExtractableOrImage =
                    isTextExtractableFile(activeDoc.fileName, activeDoc.mimeType) ||
                    getFileKind(activeDoc.fileName, activeDoc.mimeType) === "IMAGE";

                  const handleInlineArtifactClick = (kind: StudioArtifactKind) => {
                    if (activeAiMap?.[kind]) {
                      setSplitArtifactKind(kind);
                      setReaderViewMode(kind);
                    } else {
                      setStudioFocusDocId(activeDoc.id);
                      setStudioArtifactId(null);
                      setActiveTab("studio");
                    }
                  };

                  return (
                    <div ref={readerTopRef} className="ara-animate-in space-y-3">
                      {/* Course Workspace Top Bar: Back + Tree toggle + Direct AI tabs */}
                      <div className="flex flex-wrap items-center justify-between gap-2 border border-border bg-card px-3 py-2">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => setActiveDoc(null)}
                            className="inline-flex items-center gap-1.5 border border-ink bg-paper px-2.5 py-1.5 font-mono text-[10px] font-bold uppercase tracking-wider text-ink hover:bg-pinned"
                          >
                            <ArrowLeft className="h-3.5 w-3.5" />
                            <span>Tous les cours</span>
                          </button>

                          <button
                            type="button"
                            onClick={() => setSidebarOpen((p) => !p)}
                            title={
                              sidebarOpen
                                ? "Masquer l'arborescence (pleine largeur)"
                                : "Afficher l'arborescence"
                            }
                            className="inline-flex items-center gap-1 border border-border bg-paper px-2 py-1.5 font-mono text-[10px] uppercase text-stone hover:border-ink hover:text-ink"
                          >
                            {sidebarOpen ? (
                              <PanelLeftClose className="h-3.5 w-3.5" />
                            ) : (
                              <PanelLeftOpen className="h-3.5 w-3.5" />
                            )}
                            <span className="hidden sm:inline">Dossiers</span>
                          </button>
                        </div>

                        {/* Direct switch between Document / Fiche / Quiz / Flashcards / Schéma / Split */}
                        <div className="flex flex-wrap items-center gap-1">
                          <button
                            type="button"
                            onClick={() => setReaderViewMode("DOC")}
                            className={`inline-flex items-center gap-1 border px-2.5 py-1.5 font-mono text-[10px] uppercase tracking-wider ${
                              readerViewMode === "DOC"
                                ? "border-ink bg-ink font-semibold text-card"
                                : "border-border bg-paper text-ink hover:border-ink"
                            }`}
                          >
                            <FileText className="h-3 w-3" />
                            <span>Document</span>
                          </button>

                          {AI_KIND_ORDER.map((ak) => {
                            const exists = Boolean(activeAiMap?.[ak.kind]);
                            if (!exists && !isDocExtractableOrImage) return null;
                            const isSelected = readerViewMode === ak.kind;
                            const IconComp =
                              ak.kind === "SUMMARY"
                                ? BookOpen
                                : ak.kind === "QUIZ"
                                ? ListChecks
                                : ak.kind === "FLASHCARDS"
                                ? Layers
                                : FileCode2;
                            return (
                              <button
                                key={ak.kind}
                                type="button"
                                onClick={() => handleInlineArtifactClick(ak.kind)}
                                title={
                                  exists
                                    ? `Afficher ${ak.shortLabel}`
                                    : `Générer ${ak.shortLabel} dans Studio IA`
                                }
                                className={`inline-flex items-center gap-1 border px-2.5 py-1.5 font-mono text-[10px] uppercase tracking-wider transition-colors ${
                                  isSelected
                                    ? "border-ink bg-ink font-semibold text-card"
                                    : exists
                                    ? "border-forest/50 bg-forest/10 font-semibold text-forest hover:bg-forest hover:text-card"
                                    : "border-border bg-paper text-stone hover:border-ink hover:text-ink"
                                }`}
                              >
                                <IconComp className="h-3 w-3" />
                                <span>{ak.shortLabel}</span>
                                {!exists && <span className="text-[9px]">+</span>}
                              </button>
                            );
                          })}

                          {availableForActive.length > 0 && (
                            <button
                              type="button"
                              onClick={() =>
                                setReaderViewMode(
                                  readerViewMode === "SPLIT" ? "DOC" : "SPLIT"
                                )
                              }
                              title="Afficher le cours et l'IA côte à côte"
                              className={`hidden xl:inline-flex items-center gap-1 border px-2.5 py-1.5 font-mono text-[10px] uppercase tracking-wider ${
                                readerViewMode === "SPLIT"
                                  ? "border-ink bg-ink font-semibold text-card"
                                  : "border-border bg-paper text-ink hover:border-ink"
                              }`}
                            >
                              <Columns2 className="h-3 w-3" />
                              <span>Côte à côte</span>
                            </button>
                          )}

                          {isDocExtractableOrImage && (
                            <button
                              type="button"
                              onClick={() => {
                                setStudioFocusDocId(activeDoc.id);
                                setStudioArtifactId(inlineArtifact?.id || null);
                                setActiveTab("studio");
                              }}
                              title="Ouvrir dans Studio IA pour générer ou personnaliser"
                              className="inline-flex items-center gap-1 border border-border bg-paper px-2.5 py-1.5 font-mono text-[10px] uppercase tracking-wider text-ink hover:border-ink hover:bg-pinned"
                            >
                              <Sparkles className="h-3 w-3" />
                              <span>Studio</span>
                            </button>
                          )}
                        </div>
                      </div>

                      {/* Workspace Body */}
                      {readerViewMode === "SPLIT" && inlineArtifact && inlineParsed ? (
                        <div className="grid grid-cols-1 gap-3 xl:grid-cols-12">
                          <div className="xl:col-span-7">
                            <UniversalDocumentViewer
                              document={activeDoc}
                              ueId={ue.id}
                              initialPage={activePage}
                              siblingDocs={filteredVisibleDocuments}
                              onSelectDoc={(next) => {
                                const full = allUeDocuments.find(
                                  (d) => d.id === next.id
                                );
                                if (full) openDocument(full, { mode: "SPLIT" });
                              }}
                              onPageChange={handleReaderPageChange}
                              onCreateQuizFromCapture={(imageDataUrl, pageNumber) => {
                                setCapturedQuizSeed({
                                  id: `cap-${Date.now()}`,
                                  imageDataUrl,
                                  title: `${ue.code} · Schéma P.${pageNumber} (${activeDoc.title})`,
                                });
                                setActiveTab("studio");
                              }}
                              onClose={() => setActiveDoc(null)}
                            />
                          </div>

                          <div className="space-y-2 xl:col-span-5">
                            {availableForActive.length > 1 && (
                              <div className="flex flex-wrap gap-1 border border-border bg-paper p-1.5">
                                {availableForActive.map((ak) => (
                                  <button
                                    key={ak.kind}
                                    type="button"
                                    onClick={() => setSplitArtifactKind(ak.kind)}
                                    className={`border px-2 py-1 font-mono text-[10px] uppercase ${
                                      selectedInlineKind === ak.kind
                                        ? "border-ink bg-ink font-semibold text-card"
                                        : "border-border bg-card text-ink hover:bg-pinned"
                                    }`}
                                  >
                                    {ak.shortLabel}
                                  </button>
                                ))}
                              </div>
                            )}
                            <StudioArtifactViewer
                              key={inlineArtifact.id}
                              artifactId={inlineArtifact.id}
                              ueId={ue.id}
                              ueCode={ue.code}
                              documentId={inlineArtifact.documentId}
                              title={inlineArtifact.title}
                              content={inlineParsed}
                              compact
                              canEdit={Boolean(
                                canEditPublicArtifacts ||
                                  inlineArtifact.userId === session?.user?.id ||
                                  session?.user?.globalRole === "YEAR_ADMIN"
                              )}
                              onArtifactUpdated={() => void fetchUeArtifacts()}
                              onOpenSource={(src) => {
                                const found = allUeDocuments.find(
                                  (d) => d.id === src.documentId
                                );
                                if (found) {
                                  if (found.id === activeDoc.id) {
                                    setActivePage(src.pageNumber);
                                  } else {
                                    openDocument(found, {
                                      page: src.pageNumber,
                                      mode: "SPLIT",
                                    });
                                  }
                                }
                              }}
                            />
                          </div>
                        </div>
                      ) : readerViewMode !== "DOC" && inlineArtifact && inlineParsed ? (
                        <StudioArtifactViewer
                          key={inlineArtifact.id}
                          artifactId={inlineArtifact.id}
                          ueId={ue.id}
                          ueCode={ue.code}
                          documentId={inlineArtifact.documentId}
                          title={inlineArtifact.title}
                          content={inlineParsed}
                          canEdit={Boolean(
                            canEditPublicArtifacts ||
                              inlineArtifact.userId === session?.user?.id ||
                              session?.user?.globalRole === "YEAR_ADMIN"
                          )}
                          onArtifactUpdated={() => void fetchUeArtifacts()}
                          onOpenSource={(src) => {
                            const found = allUeDocuments.find(
                              (d) => d.id === src.documentId
                            );
                            if (found) {
                              openDocument(found, {
                                page: src.pageNumber,
                                mode: "DOC",
                              });
                            }
                          }}
                        />
                      ) : (
                        <UniversalDocumentViewer
                          document={activeDoc}
                          ueId={ue.id}
                          initialPage={activePage}
                          siblingDocs={filteredVisibleDocuments}
                          onSelectDoc={(next) => {
                            const full = allUeDocuments.find(
                              (d) => d.id === next.id
                            );
                            if (full) openDocument(full);
                          }}
                          onPageChange={handleReaderPageChange}
                          onCreateQuizFromCapture={(imageDataUrl, pageNumber) => {
                            setCapturedQuizSeed({
                              id: `cap-${Date.now()}`,
                              imageDataUrl,
                              title: `${ue.code} · Schéma P.${pageNumber} (${activeDoc.title})`,
                            });
                            setActiveTab("studio");
                          }}
                          onClose={() => setActiveDoc(null)}
                        />
                      )}
                    </div>
                  );
                })()
              ) : (
                <>
              {/* Breadcrumb, Instant Filter & View Switcher */}
              <div className="space-y-2 border border-border bg-card px-4 py-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <nav
                    aria-label="Fil d'Ariane"
                    className="flex flex-wrap items-center gap-1.5 font-mono text-[11px] uppercase tracking-wider"
                  >
                    {activeBreadcrumb.map((crumb, idx) => {
                      const isLast = idx === activeBreadcrumb.length - 1;
                      return (
                        <span key={`${crumb.target}-${idx}`} className="inline-flex items-center gap-1.5">
                          {idx > 0 && (
                            <ChevronRight className="h-3 w-3 text-stone" />
                          )}
                          <button
                            type="button"
                            onClick={() => selectNode(crumb.target)}
                            className={
                              isLast
                                ? "font-bold text-ink"
                                : "text-stone hover:text-ink hover:underline"
                            }
                          >
                            {crumb.label}
                          </button>
                        </span>
                      );
                    })}
                  </nav>

                  <div className="flex flex-wrap items-center gap-1.5">
                    <div className="relative">
                      <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3 w-3 -translate-y-1/2 text-stone" />
                      <input
                        type="text"
                        value={fileQuery}
                        onChange={(e) => setFileQuery(e.target.value)}
                        placeholder="Filtrer..."
                        className="w-36 border border-border bg-paper py-1 pl-7 pr-2 text-xs text-ink focus:border-ink focus:outline-none sm:w-44"
                      />
                    </div>

                    <button
                      type="button"
                      onClick={() => setValidatedOnly((prev) => !prev)}
                      className={`inline-flex items-center gap-1 border px-2 py-1 font-mono text-[10px] uppercase tracking-wider transition-colors ${
                        validatedOnly
                          ? "border-badge-text bg-badge-bg text-badge-text"
                          : "border-border bg-paper text-stone hover:text-ink"
                      }`}
                    >
                      <CheckCircle2 className="h-3 w-3" />
                      <span>Validées</span>
                    </button>

                    <div className="flex border border-border bg-paper">
                      <button
                        type="button"
                        onClick={() => setCourseViewMode("tree")}
                        className={`inline-flex items-center gap-1 px-2 py-1 font-mono text-[10px] uppercase tracking-wider transition-colors ${
                          courseViewMode === "tree"
                            ? "bg-ink font-semibold text-card"
                            : "text-stone hover:text-ink"
                        }`}
                      >
                        <FolderTree className="h-3 w-3" />
                        <span>Dossiers</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setCourseViewMode("category")}
                        className={`inline-flex items-center gap-1 px-2 py-1 font-mono text-[10px] uppercase tracking-wider transition-colors ${
                          courseViewMode === "category"
                            ? "bg-ink font-semibold text-card"
                            : "text-stone hover:text-ink"
                        }`}
                      >
                        <Layers className="h-3 w-3" />
                        <span>Liste</span>
                      </button>
                    </div>
                  </div>
                </div>

                {availableTypeFilters.length > 1 && (
                  <div className="flex flex-wrap items-center gap-1 border-t border-border/60 pt-2">
                    <button
                      type="button"
                      onClick={() => setTypeFilter("ALL")}
                      className={`border px-2 py-0.5 font-mono text-[10px] uppercase ${
                        typeFilter === "ALL"
                          ? "border-ink bg-ink text-card"
                          : "border-border bg-paper text-stone hover:text-ink"
                      }`}
                    >
                      Tout
                    </button>
                    {availableTypeFilters.map((f) => (
                      <button
                        key={f.kind}
                        type="button"
                        onClick={() => setTypeFilter(f.kind)}
                        className={`border px-2 py-0.5 font-mono text-[10px] uppercase ${
                          typeFilter === f.kind
                            ? "border-ink bg-ink text-card"
                            : "border-border bg-paper text-stone hover:text-ink"
                        }`}
                      >
                        {f.label}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              {courseViewMode === "tree" ? (
                <div className="ara-animate-in space-y-4">
                  {themeGroups.length === 0 ? (
                    <div className="border border-border bg-card p-8 text-center">
                      <p className="font-mono text-xs uppercase tracking-wider text-stone">
                        AUCUN THÈME OU CHAPITRE CRÉÉ DANS CETTE UE POUR
                        L&apos;INSTANT.
                      </p>
                    </div>
                  ) : (
                    themeGroups.map((grp) => {
                      const hasVisible = grp.nodes.some((n) => {
                        const sub =
                          chapterSubtreeMap.get(n.chapter.id) ||
                          new Set([n.chapter.id]);
                        return Array.from(sub).some((id) =>
                          visibleChapterIds.has(id)
                        );
                      });
                      if (!hasVisible) return null;

                      return (
                        <div
                          key={grp.key}
                          className="border border-border bg-paper/50 p-4"
                          style={{
                            borderTop: `3px solid ${ue.accentColor || "#D99B26"}`,
                          }}
                        >
                          <div className="mb-3 flex flex-wrap items-center justify-between gap-2 border-b border-border pb-2">
                            <div className="flex items-center gap-2">
                              <Folder className="h-4 w-4 text-ink" />
                              <h2 className="font-mono text-xs font-bold uppercase tracking-wider text-ink">
                                THÈME · {grp.label}
                              </h2>
                            </div>
                            <span className="font-mono text-[10px] uppercase tracking-wider text-stone">
                              {grp.chapterCount} dos. · {grp.totalDocsCount} fich.
                            </span>
                          </div>

                          <div className="space-y-3">
                            {grp.nodes.map((node) => renderCenterTreeNode(node))}
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              ) : (
                <div className="ara-animate-in space-y-4">
                  {/* Official Courses Section */}
                  <div className="border border-border bg-card">
                    <div className="flex items-center justify-between border-b border-border bg-paper px-4 py-2.5">
                      <span className="font-mono text-xs font-semibold uppercase tracking-wider text-ink">
                        Cours officiels ({officialDocs.length})
                      </span>
                    </div>

                    {officialDocs.length === 0 ? (
                      <div className="p-6 text-center">
                        <p className="font-mono text-xs uppercase tracking-wider text-stone">
                          Aucun cours officiel.
                        </p>
                      </div>
                    ) : (
                      <div className="divide-y divide-border">
                        {officialDocs.map((doc) => renderDocumentRow(doc, false))}
                      </div>
                    )}
                  </div>

                  {/* Student Notes Section */}
                  <div className="border border-border bg-card">
                    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-paper px-4 py-2.5">
                      <span className="font-mono text-xs font-semibold uppercase tracking-wider text-ink">
                        Notes étudiantes ({studentNotes.length})
                      </span>
                    </div>

                    {studentNotes.length === 0 ? (
                      <div className="p-6 text-center">
                        <p className="font-mono text-xs uppercase tracking-wider text-stone">
                          Aucune note étudiante.
                        </p>
                      </div>
                    ) : (
                      <div className="divide-y divide-border">
                        {studentNotes.map((doc) => renderDocumentRow(doc, false))}
                      </div>
                    )}
                  </div>
                </div>
              )}
                </>
              )}
            </section>
          </div>
        </div>
      )}

      {/* TAB 2: DISCUSSION DE L'UE */}
      {activeTab === "discussion" && primaryChannel && (
        <UEDiscussionPanel
          channelId={primaryChannel.id}
          channelName={primaryChannel.name}
          ueId={ue.id}
          ueCode={ue.code}
          documents={allUeDocuments}
          whiteboards={ue.whiteboards}
          onOpenDocument={(docId) => {
            const found = allUeDocuments.find((d) => d.id === docId);
            if (found) openDocument(found);
          }}
        />
      )}

      {/* TAB 3: TABLEAUX BLANCS DE L'UE */}
      {activeTab === "whiteboards" && (
        <div className="space-y-6">
          {/* Quick Whiteboard Creator */}
          <form
            onSubmit={handleCreateWhiteboard}
            className="flex flex-wrap items-end gap-3 border border-border bg-card p-4"
            style={{ borderTop: `3px solid ${ue.accentColor || "#3D6B99"}` }}
          >
            <div className="min-w-[220px] flex-1">
              <label className="mb-1 block font-mono text-[10px] uppercase tracking-wider text-stone">
                CRÉER UN TABLEAU BLANC POUR {ue.code}
              </label>
              <input
                type="text"
                required
                value={wbTitle}
                onChange={(e) => setWbTitle(e.target.value)}
                placeholder="Ex : Schéma synthèse chapitre 2"
                className="w-full border border-border bg-paper px-3 py-2 text-sm text-ink focus:border-ink focus:outline-none"
              />
            </div>

            <div className="w-64">
              <label className="mb-1 block font-mono text-[10px] uppercase tracking-wider text-stone">
                VISIBILITÉ INITIALE
              </label>
              <select
                value={wbPublic ? "PUBLIC" : "PRIVATE"}
                onChange={(e) => setWbPublic(e.target.value === "PUBLIC")}
                className="w-full border border-border bg-paper px-3 py-2 font-mono text-xs uppercase tracking-wider text-ink focus:border-ink focus:outline-none"
              >
                <option value="PRIVATE">PRIVÉ (MOI UNIQUEMENT)</option>
                <option value="PUBLIC">
                  {canManage
                    ? "PUBLIC & INTÉGRÉ À L'UE"
                    : "PUBLIC (PROPOSER À L'UE)"}
                </option>
              </select>
            </div>

            <button
              type="submit"
              disabled={creatingWb || !wbTitle.trim()}
              className="inline-flex items-center gap-1.5 border border-ink bg-ink px-4 py-2 font-mono text-xs uppercase tracking-wider text-card hover:bg-ink/90 disabled:opacity-50"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>{creatingWb ? "CRÉATION..." : "CRÉER & OUVRIR"}</span>
            </button>
          </form>

          {/* Sub-section A: Integrated Whiteboards */}
          <div className="border border-border bg-card">
            <div className="flex items-center justify-between border-b border-border bg-paper px-4 py-2.5">
              <span className="font-mono text-xs font-semibold uppercase tracking-wider text-ink">
                TABLEAUX INTÉGRÉS À L&apos;UE ({integratedBoards.length})
              </span>
              <span className="font-mono text-[10px] uppercase tracking-wider text-stone">
                VALIDÉS &amp; SÉLECTIONNÉS PAR LE RESPONSABLE D&apos;UE
              </span>
            </div>

            {integratedBoards.length === 0 ? (
              <div className="p-6 text-center font-mono text-xs uppercase tracking-wider text-stone">
                AUCUN TABLEAU BLANC INTÉGRÉ PAR LE RESPONSABLE D&apos;UE POUR
                L&apos;INSTANT.
              </div>
            ) : (
              <div className="divide-y divide-border">
                {integratedBoards.map((wb) => (
                  <div
                    key={wb.id}
                    className="flex flex-wrap items-center justify-between gap-3 bg-pinned p-4"
                  >
                    <div>
                      <div className="flex flex-wrap items-center gap-2">
                        <h3 className="text-sm font-bold text-ink">
                          {wb.title}
                        </h3>
                        <span className="bg-badge-bg px-2 py-0.5 font-mono text-[10px] font-semibold uppercase tracking-wider text-badge-text">
                          INTÉGRÉ PAR RESP. UE
                        </span>
                      </div>
                      <p className="mt-1 font-mono text-[11px] uppercase tracking-wider text-stone">
                        PAR {wb.creator.name} · MÀJ{" "}
                        {new Date(wb.updatedAt).toLocaleDateString("fr-FR")}
                      </p>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      <Link
                        href={`/whiteboard/${wb.id}`}
                        className="inline-flex items-center gap-1.5 border border-ink bg-ink px-3 py-1.5 font-mono text-[11px] uppercase tracking-wider text-card hover:bg-ink/90"
                      >
                        <span>OUVRIR</span>
                        <ArrowUpRight className="h-3 w-3" />
                      </Link>
                      {canManage && (
                        <button
                          type="button"
                          onClick={() =>
                            handleUpdateWhiteboard(wb.id, {
                              isIntegrated: false,
                            })
                          }
                          className="border border-border bg-card px-2.5 py-1.5 font-mono text-[10px] uppercase tracking-wider text-stone hover:border-carmine hover:text-carmine"
                        >
                          RETIRER DE L&apos;UE
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Sub-section B: Public Student Whiteboards proposed to UE */}
          <div className="border border-border bg-card">
            <div className="flex items-center justify-between border-b border-border bg-paper px-4 py-2.5">
              <span className="font-mono text-xs font-semibold uppercase tracking-wider text-ink">
                TABLEAUX PUBLICS DE L&apos;UE ({proposedPublicBoards.length})
              </span>
              <span className="font-mono text-[10px] uppercase tracking-wider text-stone">
                PARTAGÉS PAR LES ÉTUDIANTS · EN ATTENTE D&apos;INTÉGRATION
              </span>
            </div>

            {proposedPublicBoards.length === 0 ? (
              <div className="p-6 text-center font-mono text-xs uppercase tracking-wider text-stone">
                AUCUN TABLEAU PUBLIC PROPOSÉ POUR CETTE UE.
              </div>
            ) : (
              <div className="divide-y divide-border">
                {proposedPublicBoards.map((wb) => {
                  const isMine = wb.creatorId === session?.user?.id;
                  return (
                    <div
                      key={wb.id}
                      className="flex flex-wrap items-center justify-between gap-3 p-4"
                    >
                      <div>
                        <div className="flex flex-wrap items-center gap-2">
                          <h3 className="text-sm font-bold text-ink">
                            {wb.title}
                          </h3>
                          <span className="inline-flex items-center gap-1 border border-forest/40 bg-forest/10 px-2 py-0.5 font-mono text-[10px] uppercase tracking-wider text-forest">
                            <Globe className="h-3 w-3" />
                            PUBLIC
                          </span>
                        </div>
                        <p className="mt-1 font-mono text-[11px] uppercase tracking-wider text-stone">
                          PAR {wb.creator.name} · MÀJ{" "}
                          {new Date(wb.updatedAt).toLocaleDateString("fr-FR")}
                        </p>
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5">
                        {canManage && (
                          <button
                            type="button"
                            onClick={() =>
                              handleUpdateWhiteboard(wb.id, {
                                isIntegrated: true,
                              })
                            }
                            className="inline-flex items-center gap-1 border border-badge-text bg-badge-bg px-3 py-1.5 font-mono text-[11px] font-semibold uppercase tracking-wider text-badge-text hover:bg-badge-text hover:text-card"
                          >
                            <Check className="h-3.5 w-3.5" />
                            <span>INTÉGRER À L&apos;UE</span>
                          </button>
                        )}

                        <Link
                          href={`/whiteboard/${wb.id}`}
                          className="inline-flex items-center gap-1 border border-border bg-paper px-3 py-1.5 font-mono text-[11px] uppercase tracking-wider text-ink hover:border-ink"
                        >
                          <span>OUVRIR</span>
                          <ArrowUpRight className="h-3 w-3" />
                        </Link>

                        {isMine && (
                          <>
                            <button
                              type="button"
                              onClick={() =>
                                handleUpdateWhiteboard(wb.id, {
                                  isPublic: false,
                                })
                              }
                              className="border border-border bg-paper px-2.5 py-1.5 font-mono text-[10px] uppercase tracking-wider text-stone hover:text-ink"
                            >
                              PASSER PRIVÉ
                            </button>
                            <button
                              type="button"
                              onClick={() => handleDeleteWhiteboard(wb.id)}
                              className="border border-border bg-paper p-1.5 text-stone hover:border-carmine hover:text-carmine"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Sub-section C: My Private Whiteboards on this UE */}
          {myPrivateBoards.length > 0 && (
            <div className="border border-border bg-card">
              <div className="border-b border-border bg-paper px-4 py-2.5 font-mono text-xs font-semibold uppercase tracking-wider text-ink">
                MES TABLEAUX PRIVÉS SUR {ue.code} ({myPrivateBoards.length})
              </div>
              <div className="divide-y divide-border">
                {myPrivateBoards.map((wb) => (
                  <div
                    key={wb.id}
                    className="flex flex-wrap items-center justify-between gap-3 p-4"
                  >
                    <div>
                      <div className="flex flex-wrap items-center gap-2">
                        <h3 className="text-sm font-bold text-ink">
                          {wb.title}
                        </h3>
                        <span className="inline-flex items-center gap-1 border border-border bg-paper px-2 py-0.5 font-mono text-[10px] uppercase tracking-wider text-stone">
                          <Lock className="h-3 w-3" />
                          PRIVÉ
                        </span>
                      </div>
                      <p className="mt-1 font-mono text-[11px] uppercase tracking-wider text-stone">
                        VISIBLE UNIQUEMENT PAR VOUS
                      </p>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() =>
                          handleUpdateWhiteboard(wb.id, { isPublic: true })
                        }
                        className="inline-flex items-center gap-1 border border-border bg-paper px-2.5 py-1.5 font-mono text-[10px] uppercase tracking-wider text-ink hover:border-ink"
                      >
                        <Globe className="h-3 w-3" />
                        <span>RENDRE PUBLIC</span>
                      </button>
                      <Link
                        href={`/whiteboard/${wb.id}`}
                        className="inline-flex items-center gap-1 border border-ink bg-ink px-3 py-1.5 font-mono text-[11px] uppercase tracking-wider text-card"
                      >
                        <span>OUVRIR</span>
                        <ArrowUpRight className="h-3 w-3" />
                      </Link>
                      <button
                        type="button"
                        onClick={() => handleDeleteWhiteboard(wb.id)}
                        className="border border-border bg-paper p-1.5 text-stone hover:border-carmine hover:text-carmine"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {/* TAB 4: STUDIO NOTEBOOK */}
      {activeTab === "studio" && (
        <div className="space-y-8">
          <NotebookStudioPanel
            ueId={ue.id}
            ueCode={ue.code}
            documents={allUeDocuments}
            focusDocumentId={studioFocusDocId}
            initialArtifactId={studioArtifactId}
            onArtifactsChanged={() => void fetchUeArtifacts()}
            onOpenSource={(src) => {
              const found = allUeDocuments.find((d) => d.id === src.documentId);
              if (found) openDocument(found, { page: src.pageNumber, mode: "DOC" });
            }}
          />

          <div className="border-t border-border pt-6">
            <CommunityQuizSection
              fixedUeId={ue.id}
              canManageFixedUe={canManage}
              documents={allUeDocuments}
              initialCapture={capturedQuizSeed}
              onConsumeInitialCapture={() => setCapturedQuizSeed(null)}
            />
          </div>
        </div>
      )}

      {/* TAB 5: PARTIEL BLANC CHRONOMÉTRÉ */}
      {activeTab === "exam" && (
        <MockExamPanel
          ueId={ue.id}
          ueCode={ue.code}
          ueTitle={ue.title}
          hasDocuments={allUeDocuments.length > 0}
          onOpenDocumentPage={(docId, pageNum) => {
            const found = allUeDocuments.find((d) => d.id === docId);
            if (found) openDocument(found, { page: pageNum, mode: "DOC" });
          }}
        />
      )}
    </div>
  );
}

export default function UEPage() {
  return (
    <AppShell>
      <Suspense
        fallback={
          <div className="border border-border bg-card p-8 font-mono text-xs uppercase tracking-wider text-stone">
            CHARGEMENT DE L&apos;UE...
          </div>
        }
      >
        <UEWorkspaceContent />
      </Suspense>
    </AppShell>
  );
}
