import { NextResponse } from "next/server";
import { destroySession, getSession } from "@/lib/auth";
import { logAudit } from "@/lib/audit";
import { deleteUserPushSubscriptionByEndpoint } from "@/lib/push";

export async function POST(req?: Request) {
  const session = await getSession();
  if (session) {
    // İstemci mevcut tarayıcının push uç noktasını gönderdiyse (önceki oturumda açılmış olsa bile) yalnız bu kullanıcı için temizle.
    if (req) {
      const body = (await req.json().catch(() => null)) as { endpoint?: unknown } | null;
      if (body && typeof body.endpoint === "string" && body.endpoint.trim()) {
        await deleteUserPushSubscriptionByEndpoint(session.userId, body.endpoint).catch(() => {});
      }
    }
    await logAudit({ userId: session.userId, action: "LOGOUT" });
  }
  await destroySession();
  return NextResponse.json({ ok: true });
}
