import { NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth";
import {
  getRevisionCalendarPayload,
  moveCalendarTask,
  regenerateRevisionCalendar,
  setExamDateForCalendar,
  toggleCalendarTask,
} from "@/lib/revision-calendar";

export const dynamic = "force-dynamic";

export async function GET() {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: "Non authentifié" }, { status: 401 });
  }

  try {
    const calendar = await getRevisionCalendarPayload(user.id);
    return NextResponse.json(calendar);
  } catch (err) {
    console.error("[Calendar GET] Error:", err);
    return NextResponse.json(
      { error: "Erreur lors du chargement du calendrier." },
      { status: 500 }
    );
  }
}

export async function POST(req: Request) {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: "Non authentifié" }, { status: 401 });
  }

  try {
    const body = (await req.json()) as {
      action?: "REGENERATE" | "TOGGLE_TASK" | "MOVE_TASK" | "SET_EXAM_DATE";
      dailyMinutes?: number;
      studyDays?: number[];
      taskId?: string;
      completed?: boolean;
      dateKey?: string;
      ueId?: string;
      examDate?: string | null;
    };

    if (body.action === "REGENERATE") {
      const calendar = await regenerateRevisionCalendar(user.id, {
        dailyMinutes: body.dailyMinutes,
        studyDays: body.studyDays,
      });
      return NextResponse.json(calendar);
    }

    if (body.action === "TOGGLE_TASK" && body.taskId) {
      const calendar = await toggleCalendarTask(
        user.id,
        body.taskId,
        Boolean(body.completed)
      );
      return NextResponse.json(calendar);
    }

    if (body.action === "MOVE_TASK" && body.taskId && body.dateKey) {
      const calendar = await moveCalendarTask(
        user.id,
        body.taskId,
        body.dateKey
      );
      return NextResponse.json(calendar);
    }

    if (body.action === "SET_EXAM_DATE" && body.ueId) {
      const calendar = await setExamDateForCalendar(
        user.id,
        user.globalRole === "YEAR_ADMIN",
        body.ueId,
        body.examDate ?? null
      );
      return NextResponse.json(calendar);
    }

    return NextResponse.json({ error: "Action invalide." }, { status: 400 });
  } catch (err) {
    console.error("[Calendar POST] Error:", err);
    return NextResponse.json(
      { error: "Erreur de mise à jour du calendrier." },
      { status: 500 }
    );
  }
}
