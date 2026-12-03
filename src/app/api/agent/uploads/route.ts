import { NextResponse } from "next/server";
import { z } from "zod";
import { authenticateAgent } from "@/lib/agent-token";
import { errorResponse, limitOr429 } from "@/lib/api-helpers";
import { UploadError, createSession } from "@/lib/upload-sessions";
import { MAX_AGENT_UPLOAD_BYTES } from "@/lib/agent-upload";

export const dynamic = "force-dynamic";

const schema = z.object({
  name: z.string().min(1).max(255),
  size: z.number().int().positive(),
  mimeType: z.string().max(200).optional(),
  folderId: z.string().nullable().optional(),
  extract: z.boolean().optional(),
});

/**
 * Yapay zekâ aracı için parçalı (büyük dosya) yüklemeyi başlatır; /api/uploads ile aynı motor, erişim anahtarıyla.
 * ZIP çıkarma (extract) ajanlar için desteklenmez. Parçalar PUT …/chunks/{n} ile gönderilir, sonra POST …/complete.
 */
export async function POST(req: Request) {
  try {
    const { user, tokenId } = await authenticateAgent(req);
    const limited = limitOr429("agent-upload-init", tokenId, 60, 60_000);
    if (limited) return limited;
    const body = schema.parse(await req.json());
    if (body.extract) return NextResponse.json({ error: "ZIP çıkarma yapay zekâ erişim anahtarıyla desteklenmez" }, { status: 400 });
    // Yöneticinin ajanlar için koyduğu dosya boyutu sınırı (AGENT_MAX_UPLOAD_MB) parçalı yolda da geçerlidir.
    if (body.size > MAX_AGENT_UPLOAD_BYTES) {
      return NextResponse.json(
        { error: `Yapay zekâ araçları en fazla ${Math.round(MAX_AGENT_UPLOAD_BYTES / 1024 / 1024)} MB dosya yükleyebilir (AGENT_MAX_UPLOAD_MB)` },
        { status: 413 }
      );
    }
    const s = await createSession(user, { ...body, extract: false });
    return NextResponse.json({ id: s.id, chunkSize: s.chunkSize, chunkCount: s.chunkCount }, { status: 201 });
  } catch (err) {
    if (err instanceof UploadError) return NextResponse.json({ error: err.message }, { status: err.status });
    return errorResponse(err);
  }
}
