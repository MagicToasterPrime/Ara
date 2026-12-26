import http from "node:http";
import next from "next";
import { getToken } from "next-auth/jwt";
import { Server as SocketIOServer } from "socket.io";
import { prisma } from "./src/lib/prisma";
import { tickActiveAzureBatchRuns } from "./src/lib/azure-night-pipeline";
import { getParisHour } from "./src/lib/ollama";
import {
  getLocalDateKey,
  hasSharedDailyQuizForToday,
  runScheduled6AmDailyQuizGeneration,
} from "./src/lib/revisions";
import type { WhiteboardCollaborator } from "./src/lib/socket-types";
import { runNightlyOffPeakStudyGeneration } from "./src/lib/studio";
import {
  getSystemSettings,
  hydrateAdminGeminiKeys,
} from "./src/lib/system-settings";
import { getUserAccountMeta } from "./src/lib/user-schema";

if (!process.env.TZ) {
  process.env.TZ = "Europe/Paris";
}

const dev = process.env.NODE_ENV !== "production";
const hostname = process.env.HOSTNAME || "0.0.0.0";
const port = Number.parseInt(process.env.PORT || "3000", 10);

const globalForSocket = globalThis as typeof globalThis & {
  __araSocketIo?: SocketIOServer;
  __araNightlyWorkerStarted?: boolean;
  __araNightlyTickInFlight?: boolean;
  __araDailyQuizSchedulerStarted?: boolean;
  __araDailyQuizRunning?: boolean;
  __araLastForced6AmDateKey?: string;
  __araProcessHandlersAttached?: boolean;
};

if (!globalForSocket.__araProcessHandlersAttached) {
  globalForSocket.__araProcessHandlersAttached = true;
  process.on("unhandledRejection", (reason) => {
    console.error("[Ara] Unhandled promise rejection:", reason);
  });
  process.on("uncaughtException", (err) => {
    console.error("[Ara] Uncaught exception:", err);
  });
}

const app = next({ dev, hostname, port });
const handler = app.getRequestHandler();

// Presence tracking: whiteboardId -> Map<socketId, WhiteboardCollaborator>
const whiteboardPresence = new Map<string, Map<string, WhiteboardCollaborator>>();

function emitWhiteboardPresence(io: SocketIOServer, whiteboardId: string) {
  const members = whiteboardPresence.get(whiteboardId);
  const list = members ? Array.from(members.values()) : [];
  io.to(`whiteboard:${whiteboardId}`).emit("whiteboard-presence", list);
}

app.prepare().then(() => {
  const httpServer = http.createServer((req, res) => {
    res.removeHeader("X-Powered-By");
    if (req.method === "GET" && (req.url === "/api/healthz" || req.url?.startsWith("/api/healthz?"))) {
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.setHeader("Cache-Control", "no-store");
      res.end(
        JSON.stringify({
          ok: true,
          uptimeSeconds: Math.round(process.uptime()),
          rssMb: Math.round(process.memoryUsage().rss / (1024 * 1024)),
        })
      );
      return;
    }
    res.setHeader(
      "X-Robots-Tag",
      "noindex, nofollow, noarchive, nosnippet, noimageindex"
    );
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "SAMEORIGIN");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader(
      "Permissions-Policy",
      "camera=(), microphone=(), geolocation=(), interest-cohort=()"
    );
    res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
    handler(req, res);
  });

  // Allow long-running Ollama CPU generation (>= 20 min) & 300 MB bulk PDF uploads
  httpServer.requestTimeout = 1_500_000;
  httpServer.headersTimeout = 1_500_000;
  httpServer.timeout = 1_500_000;
  httpServer.keepAliveTimeout = 65_000;

  const io = new SocketIOServer(httpServer, {
    path: "/api/socketio",
    addTrailingSlash: false,
    cors: {
      origin: false,
    },
  });

  io.use(async (socket, nextMiddleware) => {
    const cookieHeader = socket.handshake.headers.cookie || "";
    const secret = process.env.AUTH_SECRET || process.env.NEXTAUTH_SECRET;
    if (!secret || !cookieHeader) {
      return nextMiddleware(new Error("Non authentifié"));
    }

    const cookieCandidates = [
      { name: "__Secure-authjs.session-token", secure: true },
      { name: "authjs.session-token", secure: false },
      { name: "__Secure-next-auth.session-token", secure: true },
      { name: "next-auth.session-token", secure: false },
    ];

    try {
      let token = null;
      for (const candidate of cookieCandidates) {
        if (!cookieHeader.includes(candidate.name)) continue;
        token = await getToken({
          req: { headers: socket.handshake.headers as Record<string, string> },
          secret,
          cookieName: candidate.name,
          salt: candidate.name,
          secureCookie: candidate.secure,
        });
        if (token?.sub) break;
      }

      if (!token?.sub) {
        return nextMiddleware(new Error("Session invalide"));
      }

      socket.data.userId = String(token.sub);
      socket.data.userName =
        typeof token.name === "string" && token.name.trim()
          ? token.name.trim()
          : "Étudiant";
      return nextMiddleware();
    } catch {
      return nextMiddleware(new Error("Session invalide"));
    }
  });

  globalForSocket.__araSocketIo = io;

  io.on("connection", (socket) => {
    socket.on("join-channel", (channelId: string) => {
      if (typeof channelId === "string" && channelId) {
        socket.join(`channel:${channelId}`);
      }
    });

    socket.on("leave-channel", (channelId: string) => {
      if (typeof channelId === "string" && channelId) {
        socket.leave(`channel:${channelId}`);
      }
    });

    socket.on(
      "send-message",
      async (payload: {
        channelId?: string;
        authorId?: string;
        content?: string;
        attachmentJson?: string | null;
      }) => {
        try {
          const channelId = payload.channelId?.trim();
          // Always derive sender identity from the verified session JWT, never from client payload
          const authorId =
            typeof socket.data.userId === "string" ? socket.data.userId : "";
          const content =
            typeof payload.content === "string"
              ? payload.content.trim().slice(0, 4000)
              : "";
          const attachmentJson =
            typeof payload.attachmentJson === "string" &&
            payload.attachmentJson.length <= 50_000
              ? payload.attachmentJson
              : null;

          if (!channelId || !authorId || (!content && !attachmentJson)) {
            return;
          }

          const [authorRecord, channelRecord] = await Promise.all([
            prisma.user.findUnique({
              where: { id: authorId },
              select: { id: true, globalRole: true },
            }),
            prisma.channel.findUnique({
              where: { id: channelId },
              select: { id: true },
            }),
          ]);
          if (!authorRecord || !channelRecord) {
            return;
          }
          const authorMeta = await getUserAccountMeta(authorId);
          if (!authorMeta.isApproved && authorRecord.globalRole !== "YEAR_ADMIN") {
            return;
          }

          const message = await prisma.message.create({
            data: {
              channelId,
              authorId,
              content,
              attachmentJson,
            },
            include: {
              author: {
                select: {
                  id: true,
                  name: true,
                  globalRole: true,
                },
              },
            },
          });

          io.to(`channel:${channelId}`).emit("new-message", {
            id: message.id,
            channelId: message.channelId,
            authorId: message.authorId,
            content: message.content,
            attachmentJson: message.attachmentJson,
            createdAt: message.createdAt.toISOString(),
            author: message.author,
          });
        } catch (err) {
          console.error("[Socket.io] send-message error:", err);
        }
      }
    );

    socket.on(
      "join-whiteboard",
      (payload: {
        whiteboardId?: string;
        userId?: string;
        userName?: string;
        color?: string;
      }) => {
        const whiteboardId = payload.whiteboardId?.trim();
        if (!whiteboardId) return;

        socket.join(`whiteboard:${whiteboardId}`);

        if (!whiteboardPresence.has(whiteboardId)) {
          whiteboardPresence.set(whiteboardId, new Map());
        }

        const roomMap = whiteboardPresence.get(whiteboardId)!;
        const verifiedUserId =
          typeof socket.data.userId === "string"
            ? socket.data.userId
            : socket.id;
        const verifiedUserName =
          typeof socket.data.userName === "string"
            ? socket.data.userName
            : payload.userName || "Étudiant";
        roomMap.set(socket.id, {
          socketId: socket.id,
          userId: verifiedUserId,
          userName: verifiedUserName,
          color: payload.color || "#3D6B99",
        });

        emitWhiteboardPresence(io, whiteboardId);
      }
    );

    socket.on("leave-whiteboard", (whiteboardId: string) => {
      if (!whiteboardId) return;
      socket.leave(`whiteboard:${whiteboardId}`);
      const roomMap = whiteboardPresence.get(whiteboardId);
      if (roomMap) {
        roomMap.delete(socket.id);
        if (roomMap.size === 0) {
          whiteboardPresence.delete(whiteboardId);
        } else {
          emitWhiteboardPresence(io, whiteboardId);
        }
      }
    });

    socket.on(
      "whiteboard-cursor",
      (payload: {
        whiteboardId?: string;
        userId?: string;
        userName?: string;
        color?: string;
        x?: number;
        y?: number;
      }) => {
        const whiteboardId = payload.whiteboardId?.trim();
        if (!whiteboardId) return;

        const verifiedUserId =
          typeof socket.data.userId === "string"
            ? socket.data.userId
            : socket.id;
        const verifiedUserName =
          typeof socket.data.userName === "string"
            ? socket.data.userName
            : payload.userName || "Étudiant";

        socket.to(`whiteboard:${whiteboardId}`).emit("whiteboard-remote-cursor", {
          socketId: socket.id,
          userId: verifiedUserId,
          userName: verifiedUserName,
          color: payload.color || "#3D6B99",
          x: Number(payload.x ?? 0),
          y: Number(payload.y ?? 0),
        });
      }
    );

    socket.on(
      "whiteboard-update",
      (payload: {
        whiteboardId?: string;
        userId?: string;
        snapshot?: string;
      }) => {
        const whiteboardId = payload.whiteboardId?.trim();
        if (!whiteboardId || typeof payload.snapshot !== "string") return;
        if (payload.snapshot.length > 5 * 1024 * 1024) return;
        const verifiedUserId =
          typeof socket.data.userId === "string"
            ? socket.data.userId
            : socket.id;

        socket.to(`whiteboard:${whiteboardId}`).emit("whiteboard-remote-update", {
          whiteboardId,
          userId: verifiedUserId,
          snapshot: payload.snapshot,
        });
      }
    );

    socket.on("disconnect", () => {
      whiteboardPresence.forEach((roomMap, whiteboardId) => {
        if (roomMap.has(socket.id)) {
          roomMap.delete(socket.id);
          if (roomMap.size === 0) {
            whiteboardPresence.delete(whiteboardId);
          } else {
            emitWhiteboardPresence(io, whiteboardId);
          }
        }
      });
    });
  });

  httpServer.listen(port, hostname, () => {
    console.log(`> Ara prêt sur http://localhost:${port}`);
    void hydrateAdminGeminiKeys().catch(() => null);

    if (!globalForSocket.__araNightlyWorkerStarted) {
      globalForSocket.__araNightlyWorkerStarted = true;

      const checkBackgroundGeneration = async () => {
        if (globalForSocket.__araNightlyTickInFlight) return;
        globalForSocket.__araNightlyTickInFlight = true;
        try {
          const settings = await getSystemSettings();
          const hour = getParisHour();
          const is24h = settings.continuousGeneration24h;
          if (is24h || (hour >= 0 && hour < 7)) {
            const res = await runNightlyOffPeakStudyGeneration({
              mode: is24h ? "CONTINUOUS_24H" : "NIGHTLY_AUTO",
            });
            if (
              !res.skipped &&
              (res.indexedCount > 0 || res.generatedCount > 0)
            ) {
              console.log(
                `[${is24h ? "Studio24h" : "NightlyStudio"}] ${
                  is24h ? "Mode continu 24h/24" : "Heures creuses (Europe/Paris)"
                } : ${res.indexedCount} PDF indexé(s), ${res.generatedCount} ressource(s) IA générée(s).`
              );
            }
          }
          if (process.env.ENABLE_NIGHT_GENERATION === "true") {
            const advanced = await tickActiveAzureBatchRuns();
            if (advanced > 0) {
              console.log(`[AzureNightBatch] ${advanced} lot(s) Batch progressé(s).`);
            }
          }
        } catch (err) {
          console.warn("[NightlyStudio] Background tick warning:", err);
        } finally {
          globalForSocket.__araNightlyTickInFlight = false;
        }
      };

      setTimeout(() => {
        void checkBackgroundGeneration();
      }, 20000);

      setInterval(() => {
        void checkBackgroundGeneration();
      }, 60 * 1000);
    }

    if (!globalForSocket.__araDailyQuizSchedulerStarted) {
      globalForSocket.__araDailyQuizSchedulerStarted = true;

      const ensureDailyQuizReady = async () => {
        if (globalForSocket.__araDailyQuizRunning) return;
        globalForSocket.__araDailyQuizRunning = true;
        try {
          const settings = await getSystemSettings();
          if (!settings.dailyQuizEnabled) {
            return;
          }

          const hour = getParisHour();
          const todayKey = getLocalDateKey();
          const hasToday = await hasSharedDailyQuizForToday();
          const forceAt6Am =
            hour === 6 && globalForSocket.__araLastForced6AmDateKey !== todayKey;

          if (forceAt6Am || !hasToday) {
            if (forceAt6Am) {
              globalForSocket.__araLastForced6AmDateKey = todayKey;
            }
            const res = await runScheduled6AmDailyQuizGeneration({
              force: forceAt6Am,
            });
            if (res) {
              console.log(
                `[DailyQuiz] Quiz journalier commun (${res.dateKey}, ${res.ueCode || "UE"}) prêt : ${res.questionCount} questions, ${res.preparedSessions} séance(s) préparée(s).`
              );
            }
          }
        } catch (err) {
          console.warn("[DailyQuiz] Scheduler warning:", err);
        } finally {
          globalForSocket.__araDailyQuizRunning = false;
        }
      };

      setTimeout(() => {
        void ensureDailyQuizReady();
      }, 15000);

      setInterval(() => {
        void ensureDailyQuizReady();
      }, 5 * 60 * 1000);
    }
  });
});
