import { NextResponse } from "next/server";
import { authenticateAgent } from "@/lib/agent-token";
import { clientIp, errorResponse, limitOr429 } from "@/lib/api-helpers";
import { AgentUploadError, AgentVersionConflict, MAX_AGENT_UPLOAD_BYTES, agentUploadVersion } from "@/lib/agent-upload";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

/**
 * Masaüstü eşitleme: var olan dosyaya yeni SÜRÜM yükler (multipart: file, expectedVersionId?).
 * expectedVersionId dosyanın güncel sürümünden farklıysa 409 {error, currentVersionId} döner ve hiçbir şey yazılmaz.
 */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { user, tokenId, agent } = await authenticateAgent(req);
    const limited = limitOr429("agent-upload", tokenId, 60, 60_000);
    if (limited) return limited;
    // Content-Length zorunlu (agent/upload ile aynı gerekçe): yoksa formData() gövdeyi sınırsız belleğe alırdı.
    const lenHeader = req.headers.get("content-length");
    const declared = lenHeader === null || lenHeader.trim() === "" ? NaN : Number(lenHeader);
    if (!Number.isFinite(declared) || declared < 0) return NextResponse.json({ error: "Content-Length başlığı gerekli" }, { status: 411 });
    if (declared > MAX_AGENT_UPLOAD_BYTES + 1_000_000) return NextResponse.json({ error: "Dosya çok büyük" }, { status: 413 });

    const { id } = await params;
    const form = await req.formData();
    const file = form.get("file");
    if (!(file instanceof File)) return NextResponse.json({ error: "file alanı gerekli (multipart)" }, { status: 400 });
    const expectedRaw = form.get("expectedVersionId");
    const result = await agentUploadVersion({
      user,
      agent,
      fileId: id,
      mimeType: file.type || "application/octet-stream",
      buffer: Buffer.from(await file.arrayBuffer()),
      expectedVersionId: typeof expectedRaw === "string" && expectedRaw ? expectedRaw : null,
      ip: clientIp(req),
    });
    return NextResponse.json(result, { status: 201 });
  } catch (err) {
    if (err instanceof AgentVersionConflict) return NextResponse.json({ error: err.message, currentVersionId: err.currentVersionId }, { status: 409 });
    if (err instanceof AgentUploadError) return NextResponse.json({ error: err.message }, { status: err.status });
    return errorResponse(err);
  }
}
