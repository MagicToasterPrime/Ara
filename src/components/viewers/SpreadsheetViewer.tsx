"use client";

import { useEffect, useMemo, useState } from "react";
import JSZip from "jszip";
import { Loader2, Search } from "lucide-react";
import { getFileExtension } from "@/lib/file-types";

interface SheetData {
  name: string;
  rows: string[][];
}

interface SpreadsheetViewerProps {
  documentId: string;
  fileName: string;
}

function decodeXml(raw: string): string {
  return raw
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_m, dec) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    });
}

function colLettersToIndex(letters: string): number {
  let idx = 0;
  for (let i = 0; i < letters.length; i += 1) {
    idx = idx * 26 + (letters.charCodeAt(i) - 64);
  }
  return Math.max(0, idx - 1);
}

function parseCsvRows(text: string, delimiter: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1];

    if (inQuotes) {
      if (ch === '"' && next === '"') {
        cell += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(cell);
      cell = "";
    } else if (ch === "\n" || (ch === "\r" && next === "\n")) {
      if (ch === "\r") i += 1;
      row.push(cell);
      if (row.some((c) => c.trim().length > 0)) rows.push(row);
      row = [];
      cell = "";
      if (rows.length >= 1000) break;
    } else if (ch !== "\r") {
      cell += ch;
    }
  }
  if ((cell.length > 0 || row.length > 0) && rows.length < 1000) {
    row.push(cell);
    if (row.some((c) => c.trim().length > 0)) rows.push(row);
  }
  return rows;
}

export function SpreadsheetViewer({
  documentId,
  fileName,
}: SpreadsheetViewerProps) {
  const [sheets, setSheets] = useState<SheetData[]>([]);
  const [activeSheetIdx, setActiveSheetIdx] = useState(0);
  const [filter, setFilter] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;

    async function load() {
      setLoading(true);
      setError(null);
      try {
        const res = await fetch(`/api/files/${documentId}`, {
          cache: "force-cache",
        });
        if (!res.ok) throw new Error("Impossible de charger le tableur.");
        const ext = getFileExtension(fileName);

        if (ext === "csv" || ext === "tsv") {
          const text = await res.text();
          const delim =
            ext === "tsv"
              ? "\t"
              : (text.split("\n")[0] || "").includes(";") &&
                !(text.split("\n")[0] || "").includes(",")
              ? ";"
              : ",";
          if (active) {
            setSheets([{ name: fileName, rows: parseCsvRows(text, delim) }]);
          }
          return;
        }

        const ab = await res.arrayBuffer();
        const zip = await JSZip.loadAsync(ab);

        if (ext === "ods") {
          const contentFile = zip.file("content.xml");
          if (!contentFile) throw new Error("Fichier ODS invalide.");
          const xml = await contentFile.async("string");
          const tableChunks = xml.split(/<table:table\b/i).slice(1);
          const parsed: SheetData[] = [];
          for (let i = 0; i < tableChunks.length; i += 1) {
            const nameM = /\btable:name="([^"]+)"/i.exec(tableChunks[i]);
            const body = tableChunks[i].split(/<\/table:table>/i)[0] || "";
            const rows: string[][] = [];
            const rowRe = /<table:table-row\b[^>]*>([\s\S]*?)<\/table:table-row>/gi;
            let rm: RegExpExecArray | null;
            while ((rm = rowRe.exec(body)) !== null && rows.length < 1000) {
              const cells: string[] = [];
              const cellRe = /<table:table-cell\b([^>]*)>([\s\S]*?)<\/table:table-cell>/gi;
              let cm: RegExpExecArray | null;
              while ((cm = cellRe.exec(rm[1])) !== null) {
                const repM = /table:number-columns-repeated="(\d+)"/i.exec(cm[1]);
                const val = decodeXml(cm[2].replace(/<[^>]+>/g, " "))
                  .replace(/\s+/g, " ")
                  .trim();
                const repeat = repM ? Math.min(20, Number.parseInt(repM[1], 10)) : 1;
                for (let r = 0; r < repeat; r += 1) cells.push(val);
              }
              if (cells.some((c) => c.length > 0)) rows.push(cells);
            }
            parsed.push({
              name: nameM?.[1] ? decodeXml(nameM[1]) : `Feuille ${i + 1}`,
              rows,
            });
          }
          if (active) setSheets(parsed);
          return;
        }

        // XLSX
        const sharedStrings: string[] = [];
        const ssFile = zip.file("xl/sharedStrings.xml");
        if (ssFile) {
          const ssXml = await ssFile.async("string");
          const siRe = /<si\b[^>]*>([\s\S]*?)<\/si>/gi;
          let m: RegExpExecArray | null;
          while ((m = siRe.exec(ssXml)) !== null) {
            const parts: string[] = [];
            const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/gi;
            let tm: RegExpExecArray | null;
            while ((tm = tRe.exec(m[1])) !== null) {
              parts.push(decodeXml(tm[1]));
            }
            sharedStrings.push(parts.join(""));
          }
        }

        const sheetNames: string[] = [];
        const wbFile = zip.file("xl/workbook.xml");
        if (wbFile) {
          const wbXml = await wbFile.async("string");
          const sRe = /<sheet\b[^>]*name="([^"]+)"[^>]*\/?>/gi;
          let m: RegExpExecArray | null;
          while ((m = sRe.exec(wbXml)) !== null) {
            sheetNames.push(decodeXml(m[1]));
          }
        }

        const sheetPaths = Object.keys(zip.files)
          .filter((p) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(p))
          .sort((a, b) => {
            const na = Number.parseInt(/sheet(\d+)\.xml/i.exec(a)?.[1] || "0", 10);
            const nb = Number.parseInt(/sheet(\d+)\.xml/i.exec(b)?.[1] || "0", 10);
            return na - nb;
          });

        const parsed: SheetData[] = [];
        for (let i = 0; i < sheetPaths.length; i += 1) {
          const entry = zip.file(sheetPaths[i]);
          if (!entry) continue;
          const xml = await entry.async("string");
          const rows: string[][] = [];
          let maxCols = 0;

          const rowRe = /<row\b[^>]*>([\s\S]*?)<\/row>/gi;
          let rm: RegExpExecArray | null;
          while ((rm = rowRe.exec(xml)) !== null && rows.length < 1000) {
            const rowCells: string[] = [];
            const cellRe = /<c\b([^>]*)>([\s\S]*?)<\/c>/gi;
            let cm: RegExpExecArray | null;
            while ((cm = cellRe.exec(rm[1])) !== null) {
              const attrs = cm[1];
              const body = cm[2];
              const refM = /\br="([A-Z]+)\d+"/i.exec(attrs);
              const typeM = /\bt="([^"]+)"/i.exec(attrs);
              const cType = typeM?.[1] || "";

              let val = "";
              if (cType === "inlineStr") {
                const parts: string[] = [];
                const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/gi;
                let tm: RegExpExecArray | null;
                while ((tm = tRe.exec(body)) !== null) {
                  parts.push(decodeXml(tm[1]));
                }
                val = parts.join("");
              } else {
                const vM = /<v\b[^>]*>([\s\S]*?)<\/v>/i.exec(body);
                if (vM?.[1]) {
                  if (cType === "s") {
                    val = sharedStrings[Number.parseInt(vM[1], 10)] ?? "";
                  } else {
                    val = decodeXml(vM[1]);
                  }
                }
              }

              const colIdx = refM?.[1]
                ? colLettersToIndex(refM[1])
                : rowCells.length;
              rowCells[colIdx] = val;
              if (colIdx + 1 > maxCols) maxCols = colIdx + 1;
            }
            if (rowCells.some((c) => c !== undefined && c !== "")) {
              rows.push(rowCells);
            }
          }

          const normalizedRows = rows.map((r) => {
            const out: string[] = [];
            for (let c = 0; c < maxCols; c += 1) {
              out.push(r[c] ?? "");
            }
            return out;
          });

          parsed.push({
            name: sheetNames[i] || `Feuille ${i + 1}`,
            rows: normalizedRows,
          });
        }

        if (active) setSheets(parsed);
      } catch (err) {
        if (active) {
          setError(
            err instanceof Error ? err.message : "Lecture du tableur impossible."
          );
        }
      } finally {
        if (active) setLoading(false);
      }
    }

    void load();
    return () => {
      active = false;
    };
  }, [documentId, fileName]);

  const activeSheet = sheets[activeSheetIdx] || sheets[0];
  const filteredRows = useMemo(() => {
    if (!activeSheet) return [];
    const q = filter.trim().toLowerCase();
    if (!q) return activeSheet.rows;
    return activeSheet.rows.filter((row, idx) => {
      if (idx === 0) return true;
      return row.some((cell) => cell.toLowerCase().includes(q));
    });
  }, [activeSheet, filter]);

  if (loading) {
    return (
      <div className="flex h-64 items-center justify-center bg-paper font-mono text-xs uppercase tracking-wider text-stone">
        <Loader2 className="mr-2 h-4 w-4 animate-spin" />
        <span>Chargement du tableur...</span>
      </div>
    );
  }

  if (error || !activeSheet) {
    return (
      <div className="bg-paper p-6 text-center font-mono text-xs text-carmine">
        {error || "Aucune donnée."}
      </div>
    );
  }

  return (
    <div className="flex flex-col bg-paper">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-2">
        <div className="flex flex-wrap items-center gap-1">
          {sheets.map((s, idx) => (
            <button
              key={s.name + idx}
              type="button"
              onClick={() => setActiveSheetIdx(idx)}
              className={`border px-2.5 py-1 font-mono text-[10px] uppercase tracking-wider ${
                idx === activeSheetIdx
                  ? "border-ink bg-ink text-card"
                  : "border-border bg-card text-stone hover:text-ink"
              }`}
            >
              {s.name}
            </button>
          ))}
        </div>

        <div className="relative">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3 w-3 -translate-y-1/2 text-stone" />
          <input
            type="text"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="Filtrer les lignes..."
            className="w-48 border border-border bg-card py-1 pl-7 pr-2 text-xs text-ink focus:border-ink focus:outline-none"
          />
        </div>
      </div>

      <div className="max-h-[580px] overflow-auto bg-white">
        {filteredRows.length === 0 ? (
          <p className="p-6 text-center font-mono text-xs text-stone">
            Feuille vide.
          </p>
        ) : (
          <table className="w-full border-collapse text-xs">
            <tbody>
              {filteredRows.map((row, ri) => (
                <tr
                  key={ri}
                  className={
                    ri === 0
                      ? "sticky top-0 z-10 bg-paper font-semibold text-ink"
                      : "hover:bg-pinned/40"
                  }
                >
                  <td className="w-10 border border-border bg-paper px-2 py-1 text-center font-mono text-[10px] text-stone">
                    {ri + 1}
                  </td>
                  {row.map((cell, ci) => (
                    <td
                      key={ci}
                      className="max-w-[280px] truncate border border-border px-2.5 py-1.5 text-ink"
                      title={cell}
                    >
                      {cell}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
