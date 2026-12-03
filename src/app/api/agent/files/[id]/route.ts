import { NextResponse } from "next/server";
import { authenticateAgent } from "@/lib/agent-token";
import { errorResponse, limitOr429 } from "@/lib/api-helpers";
import { prisma } from "@/lib/prisma";
import { canAccessFile } from "@/lib/access";

export const dynamic = "force-dynamic";

/** Dosya üst verisi (masaüstü eşitleme bağlantısı için): kimlik, ad, klasör, boyut, güncel sürüm. VIEW yetkisi gerekir; yoksa/çöpteyse 404. */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { user, tokenId } = await authenticateAgent(req);
    const limited = limitOr429("agent", tokenId, 120, 60_000);
    if (limited) return limited;
    const { id } = await params;
    const file = await prisma.file.findUnique({ where: { id } });
    if (!file || file.deletedAt || !(await canAccessFile(user, id, "VIEW"))) return NextResponse.json({ error: "Dosya bulunamadı" }, { status: 404 });
    return NextResponse.json({
      id: file.id,
      name: file.name,
      folderId: file.folderId,
      size: Number(file.size),
      updatedAt: file.updatedAt,
      currentVersionId: file.currentVersionId,
    });
  } catch (err) {
    return errorResponse(err);
  }
}
