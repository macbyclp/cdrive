import { NextResponse } from "next/server";
import { authenticateAgent } from "@/lib/agent-token";
import { errorResponse, limitOr429 } from "@/lib/api-helpers";
import { UploadError, abortSession } from "@/lib/upload-sessions";

export const dynamic = "force-dynamic";

/** Yüklemeyi iptal eder ve geçici dosyaları siler. */
export async function DELETE(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { user, tokenId } = await authenticateAgent(req);
    const limited = limitOr429("agent-upload-abort", tokenId, 120, 60_000);
    if (limited) return limited;
    const { id } = await params;
    await abortSession(user, id);
    return NextResponse.json({ ok: true });
  } catch (err) {
    if (err instanceof UploadError) return NextResponse.json({ error: err.message }, { status: err.status });
    return errorResponse(err);
  }
}
