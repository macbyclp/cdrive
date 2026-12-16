import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { revokeApiTokensQuery } from "@/lib/agent-token";
import { deleteUserPushSubscriptionsQuery } from "@/lib/push";
import { requireRole, hashPassword } from "@/lib/auth";
import { logAudit } from "@/lib/audit";
import { errorResponse } from "@/lib/api-helpers";
import { byteSize } from "@/lib/validation";

const schema = z.object({
  name: z.string().min(2).optional(),
  role: z.enum(["ADMIN", "MANAGER", "MEMBER"]).optional(),
  active: z.boolean().optional(),
  departmentId: z.string().nullable().optional(),
  quotaBytes: byteSize.optional(),
  password: z.string().min(8).optional(),
  canCreateOrders: z.boolean().optional(),
  canManageOrders: z.boolean().optional(),
  canManageProduction: z.boolean().optional(),
  // Admin bir kullanıcının şifresini sıfırlarken true gönderir — kullanıcı bir sonraki
  // girişte /onboarding'e düşer ve kendi yeni şifresini belirler (admin-oluşturdu hesap
  // akışıyla aynı desen), admin'in gerçek şifreyi bilmesi/paylaşması gerekmez.
  mustChangePassword: z.boolean().optional(),
});

export async function PATCH(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const admin = await requireRole("ADMIN");
    const { id } = await params;
    const body = schema.parse(await req.json());

    if (id === admin.id && (body.active === false || (body.role && body.role !== "ADMIN"))) {
      return NextResponse.json({ error: "Kendi admin hesabınızı düşüremez/pasifleştiremezsiniz" }, { status: 400 });
    }

    const target = await prisma.user.findUnique({ where: { id }, select: { role: true, active: true } });
    if (!target) return NextResponse.json({ error: "Kullanıcı bulunamadı" }, { status: 404 });
    // Son aktif admini düşürmek/pasifleştirmek sistemi yönetimsiz bırakır (başka bir admin
    // olsa bile hedef admin ise, geriye en az bir AKTİF admin kalmalı).
    const removesAdmin = body.active === false || (body.role !== undefined && body.role !== "ADMIN");
    if (target.role === "ADMIN" && target.active && removesAdmin) {
      const others = await prisma.user.count({ where: { role: "ADMIN", active: true, id: { not: id } } });
      if (others === 0) {
        return NextResponse.json({ error: "Son aktif admin düşürülemez/pasifleştirilemez" }, { status: 400 });
      }
    }

    const data: Record<string, unknown> = { ...body };
    delete data.password;
    if (body.quotaBytes !== undefined) data.quotaBytes = BigInt(body.quotaBytes);
    if (body.password) data.passwordHash = await hashPassword(body.password);

    const user = await prisma.user.update({ where: { id }, data });
    // Admin şifre sıfırladıysa hedef kullanıcının tüm açık oturumları, API anahtarları ve push abonelikleri kapanır.
    if (body.password) {
      await prisma.session.updateMany({ where: { userId: id, revokedAt: null }, data: { revokedAt: new Date() } });
      await revokeApiTokensQuery(id);
      await deleteUserPushSubscriptionsQuery(id);
    } else if (body.active === false) {
      // Pasifleştirilen kullanıcının kayıtlı push abonelikleri de temizlenir.
      await deleteUserPushSubscriptionsQuery(id);
    }
    await logAudit({
      userId: admin.id,
      action: body.password ? "PASSWORD_CHANGE" : body.active === false ? "USER_DEACTIVATE" : "USER_UPDATE",
      targetType: "user",
      targetId: id,
      detail: body.password ? `${user.email} için şifre admin tarafından sıfırlandı` : undefined,
    });
    return NextResponse.json({ ...user, passwordHash: undefined, twoFactorSecret: undefined, usedBytes: user.usedBytes.toString(), quotaBytes: user.quotaBytes.toString() });
  } catch (err) {
    return errorResponse(err);
  }
}
