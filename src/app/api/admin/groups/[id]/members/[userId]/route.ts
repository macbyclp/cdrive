import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireRole } from "@/lib/auth";
import { errorResponse } from "@/lib/api-helpers";

export async function DELETE(_req: Request, { params }: { params: Promise<{ id: string; userId: string }> }) {
  try {
    await requireRole("ADMIN");
    const { id, userId } = await params;
    const key = { groupId_userId: { groupId: id, userId } };
    const member = await prisma.groupMember.findUnique({ where: key, select: { userId: true } });
    if (!member) return NextResponse.json({ error: "Üye bulunamadı" }, { status: 404 });
    await prisma.groupMember.delete({ where: key });
    return NextResponse.json({ ok: true });
  } catch (err) {
    return errorResponse(err);
  }
}
