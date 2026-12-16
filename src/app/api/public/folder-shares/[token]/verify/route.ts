import { NextResponse } from "next/server";
import { z } from "zod";
import { verifyPassword } from "@/lib/auth";
import { rateLimit } from "@/lib/rate-limit";
import { clientIp } from "@/lib/api-helpers";
import {
  isFolderSharePasswordRateLimited,
  makeFolderShareSetCookie,
  publicFolderShareErrorResponse,
  recordFolderSharePasswordFailure,
  validateFolderShareLive,
} from "@/lib/folder-share";

const schema = z.object({ password: z.string() });

/**
 * Parolalı klasör paylaşım bağlantısının kilidini açar.
 * Doğru parolada imzalı, kısa ömürlü HttpOnly çerez verir — parola URL'de asla taşınmaz.
 */
export async function POST(req: Request, { params }: { params: Promise<{ token: string }> }) {
  try {
    const { token } = await params;
    const ipKey = clientIp(req) ?? "unknown";

    if (
      !rateLimit(`fs-verify:${token}:${ipKey}`, 30, 60_000) ||
      isFolderSharePasswordRateLimited(token, ipKey)
    ) {
      return NextResponse.json({ error: "Çok fazla deneme. Lütfen biraz bekleyin." }, { status: 429 });
    }

    const raw = await req.json().catch(() => null);
    const parsed = schema.safeParse(raw);
    if (!parsed.success) {
      return NextResponse.json({ error: "Geçersiz istek" }, { status: 400 });
    }

    const gate = await validateFolderShareLive(token);
    if (!gate.ok) {
      return NextResponse.json({ error: gate.error }, { status: gate.status });
    }

    if (!gate.link.passwordHash) {
      return NextResponse.json({ ok: true }, { headers: { "Cache-Control": "no-store" } });
    }

    if (!parsed.data.password || !(await verifyPassword(parsed.data.password, gate.link.passwordHash))) {
      recordFolderSharePasswordFailure(token, ipKey);
      return NextResponse.json({ error: "Şifre hatalı" }, { status: 401 });
    }

    return NextResponse.json(
      { ok: true },
      {
        headers: {
          "Cache-Control": "no-store",
          "Set-Cookie": makeFolderShareSetCookie(gate.link.id, gate.link.passwordHash),
        },
      }
    );
  } catch (err) {
    return publicFolderShareErrorResponse(err, "Doğrulama yapılamadı");
  }
}
