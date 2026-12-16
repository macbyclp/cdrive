import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { errorResponse } from "@/lib/api-helpers";
import { requireSignatureOwner, readSignatureFile } from "@/lib/signature-storage";

/** Oturum sahibinin kayıtlı saydam PNG imzasını döner (yalnızca sahibine özel; taklit oturumunda 403). */
export async function GET() {
  try {
    const user = await requireSignatureOwner();
    const sig = await prisma.userSignature.findUnique({ where: { userId: user.id } });
    if (!sig) {
      return NextResponse.json({ error: "Kayıtlı imza bulunamadı" }, { status: 404 });
    }

    let buf: Buffer;
    try {
      buf = await readSignatureFile(sig.storageKey);
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code === "ENOENT") {
        return NextResponse.json({ error: "İmza dosyası depolamada bulunamadı" }, { status: 404 });
      }
      throw e;
    }

    return new NextResponse(new Uint8Array(buf), {
      status: 200,
      headers: {
        "Content-Type": "image/png",
        "Content-Length": String(buf.byteLength),
        "Cache-Control": "private, no-store, max-age=0",
        "X-Content-Type-Options": "nosniff",
        "Content-Disposition": 'inline; filename="imzam.png"',
      },
    });
  } catch (err) {
    return errorResponse(err);
  }
}
