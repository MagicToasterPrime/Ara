import fs from "node:fs";
import fsp from "node:fs/promises";
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getCurrentUser } from "@/lib/auth";
import { inferMimeType } from "@/lib/file-types";
import { resolveDocumentFilePath } from "@/lib/storage";

const SECURITY_CSP =
  "default-src 'none'; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'unsafe-inline'";

function nodeStreamToWebStream(
  nodeStream: fs.ReadStream
): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      nodeStream.on("data", (chunk: Buffer | string) => {
        if (closed) return;
        const bytes =
          typeof chunk === "string"
            ? Buffer.from(chunk)
            : new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
        try {
          controller.enqueue(bytes);
        } catch {
          closed = true;
          nodeStream.destroy();
        }
      });
      nodeStream.on("end", () => {
        if (!closed) {
          closed = true;
          try {
            controller.close();
          } catch {
            // Already closed
          }
        }
      });
      nodeStream.on("error", (err) => {
        if (!closed) {
          closed = true;
          try {
            controller.error(err);
          } catch {
            // Already errored
          }
        }
      });
    },
    cancel() {
      nodeStream.destroy();
    },
  });
}

export async function GET(
  req: Request,
  { params }: { params: { documentId: string } }
) {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: "Non authentifié" }, { status: 401 });
  }

  const doc = await prisma.document.findUnique({
    where: { id: params.documentId },
  });

  if (!doc) {
    return NextResponse.json(
      { error: "Document introuvable." },
      { status: 404 }
    );
  }

  try {
    const filePath = resolveDocumentFilePath(doc.localPath);
    const stat = await fsp.stat(filePath);
    const totalSize = stat.size;

    const etag = `W/"${doc.id}-${totalSize}-${Math.floor(stat.mtimeMs)}"`;
    const ifNoneMatch = req.headers.get("if-none-match");
    if (ifNoneMatch && ifNoneMatch === etag) {
      return new NextResponse(null, {
        status: 304,
        headers: {
          ETag: etag,
          "Cache-Control": "private, max-age=3600, stale-while-revalidate=86400",
        },
      });
    }

    const url = new URL(req.url);
    const forceDownload = url.searchParams.get("download") === "1";
    const contentType = inferMimeType(doc.fileName, doc.mimeType);
    const encodedName = encodeURIComponent(doc.fileName);
    const disposition = forceDownload ? "attachment" : "inline";

    const baseHeaders: Record<string, string> = {
      "Content-Type": contentType,
      "Accept-Ranges": "bytes",
      "Content-Disposition": `${disposition}; filename*=UTF-8''${encodedName}`,
      "Cache-Control": "private, max-age=3600, stale-while-revalidate=86400",
      ETag: etag,
      "Content-Security-Policy": SECURITY_CSP,
      "X-Robots-Tag":
        "noindex, nofollow, noarchive, nosnippet, noimageindex",
    };

    const rangeHeader = req.headers.get("range");
    if (rangeHeader) {
      const match = /bytes=(\d+)-(\d*)/.exec(rangeHeader);
      if (match) {
        const start = Number.parseInt(match[1], 10);
        const end = match[2]
          ? Math.min(Number.parseInt(match[2], 10), totalSize - 1)
          : totalSize - 1;

        if (start >= totalSize || start > end || totalSize === 0) {
          return new NextResponse(null, {
            status: 416,
            headers: {
              "Content-Range": `bytes */${totalSize}`,
            },
          });
        }

        const chunkSize = end - start + 1;
        const nodeStream = fs.createReadStream(filePath, {
          start,
          end,
          highWaterMark: 256 * 1024,
        });

        return new NextResponse(nodeStreamToWebStream(nodeStream), {
          status: 206,
          headers: {
            ...baseHeaders,
            "Content-Length": String(chunkSize),
            "Content-Range": `bytes ${start}-${end}/${totalSize}`,
          },
        });
      }
    }

    const nodeStream = fs.createReadStream(filePath, {
      highWaterMark: 256 * 1024,
    });

    return new NextResponse(nodeStreamToWebStream(nodeStream), {
      status: 200,
      headers: {
        ...baseHeaders,
        "Content-Length": String(totalSize),
      },
    });
  } catch (error) {
    console.error("[Files GET] Error:", error);
    return NextResponse.json(
      { error: "Fichier introuvable sur le disque." },
      { status: 404 }
    );
  }
}
