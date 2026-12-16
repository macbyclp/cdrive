import { NextResponse } from "next/server";
import { authenticateAgent } from "@/lib/agent-token";
import { clientIp, errorResponse, limitOr429 } from "@/lib/api-helpers";
import { UploadError, completeSession, getSession } from "@/lib/upload-sessions";
import { notifyAgentUpload } from "@/lib/agent-upload";

export const dynamic = "force-dynamic";
export const maxDuration = 600;

/** Tüm parçalar yüklendikten sonra dosyayı kaydeder (denetim kaydında ajan etiketi) ve kullanıcıya AI_UPLOAD bildirimi gönderir. */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { user, agent, tokenId } = await authenticateAgent(req);
    const limited = limitOr429("agent-upload-complete", tokenId, 60, 60_000);
    if (limited) return limited;
    const { id } = await params;
    const session = await getSession(user, id);
    // Çerezli uçtan extract=true ile açılmış oturum ajan anahtarıyla tamamlanamaz.
    if (session.extract) return NextResponse.json({ error: "ZIP çıkarma yapay zekâ erişim anahtarıyla desteklenmez" }, { status: 400 });
    const result = await completeSession(user, id, agent, clientIp(req));
    if (result.kind !== "file") return NextResponse.json({ error: "Beklenmeyen yükleme türü" }, { status: 400 });
    await notifyAgentUpload({ userId: user.id, agent, name: result.name, versioned: result.versioned, folderId: session.folderId });
    return NextResponse.json({ id: result.id, name: result.name, size: result.size, versioned: result.versioned, folderId: session.folderId, versionId: result.versionId });
  } catch (err) {
    if (err instanceof UploadError) return NextResponse.json({ error: err.message }, { status: err.status });
    return errorResponse(err);
  }
}
