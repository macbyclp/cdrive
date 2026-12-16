import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireUser } from "@/lib/auth";
import { errorResponse } from "@/lib/api-helpers";

/** Kullanıcının yalnızca kendisine ait push aboneliğini kimliğine göre siler. */
export async function DELETE(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireUser();
    const { id } = await params;
    const res = await prisma.pushSubscription.deleteMany({ where: { id, userId: user.id } });
    if (res.count === 0) {
      return NextResponse.json({ error: "Abonelik bulunamadı" }, { status: 404 });
    }
    return NextResponse.json({ ok: true });
  } catch (err) {
    return errorResponse(err);
  }
}
